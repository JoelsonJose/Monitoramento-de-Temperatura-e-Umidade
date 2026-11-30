import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createThingSpeakForwarder } from './thingspeak.js';

const reading = {
  temperature_c: 30.4,
  humidity_percent: 67,
  luminosity_lux: 42000,
};

const mqttEnvironment = {
  THINGSPEAK_MQTT_CHANNEL_ID: '123456',
  THINGSPEAK_MQTT_CLIENT_ID: 'mqtt-client-test',
  THINGSPEAK_MQTT_USERNAME: 'mqtt-user-test',
  THINGSPEAK_MQTT_PASSWORD: 'mqtt-password-test',
  THINGSPEAK_WRITE_API_KEY: 'legacy-write-key-must-not-be-used',
};

function fakeMqtt() {
  const client = new EventEmitter();
  client.messages = [];
  client.publish = (topic, payload, options, callback) => {
    client.messages.push({ topic, payload, options });
    callback(null);
    return true;
  };
  return client;
}

test('uses ThingSpeak MQTT when a complete MQTT device is configured', () => {
  const client = fakeMqtt();
  const logs = [];
  let connection;
  const forward = createThingSpeakForwarder({
    mqttConnect: (url, options) => {
      connection = { url, options };
      return client;
    },
    logger: { info: message => logs.push(message), error: message => logs.push(message) },
  });

  forward(reading, mqttEnvironment);
  assert.equal(connection.url, 'mqtts://mqtt3.thingspeak.com:8883');
  assert.equal(connection.options.protocolVersion, 4);
  assert.equal(client.messages.length, 0, 'waits for the broker connection');

  client.emit('connect');
  assert.deepEqual(client.messages, [{
    topic: 'channels/123456/publish',
    payload: 'field1=30.4&field2=67&field3=42000',
    options: { qos: 0, retain: false },
  }]);
  assert.ok(!logs.join('\n').includes(mqttEnvironment.THINGSPEAK_MQTT_PASSWORD));
});

test('keeps only the newest pending reading and observes the free channel interval', () => {
  const client = fakeMqtt();
  let currentTime = 0;
  const forward = createThingSpeakForwarder({
    mqttConnect: () => client,
    now: () => currentTime,
    logger: { info() {}, error() {} },
  });

  forward(reading, mqttEnvironment);
  client.emit('connect');
  forward({ ...reading, temperature_c: 31 }, mqttEnvironment);
  currentTime = 15_999;
  forward({ ...reading, temperature_c: 32 }, mqttEnvironment);
  assert.equal(client.messages.length, 1);

  currentTime = 16_000;
  forward({ ...reading, temperature_c: 33 }, mqttEnvironment);
  assert.equal(client.messages.length, 2);
  assert.match(client.messages[1].payload, /field1=33/);
});

test('uses the existing HTTPS REST write when MQTT credentials are absent', async () => {
  const requests = [];
  const forward = createThingSpeakForwarder({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200, text: async () => '42' };
    },
    logger: { info() {}, error() {} },
  });

  forward(reading, { THINGSPEAK_WRITE_API_KEY: 'legacy-write-key' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.thingspeak.com/update');
  assert.match(requests[0].options.body.toString(), /field1=30.4/);
});

test('does not silently fall back to HTTP when MQTT configuration is partial', () => {
  let httpCalls = 0;
  let mqttCalls = 0;
  const errors = [];
  const forward = createThingSpeakForwarder({
    mqttConnect: () => { mqttCalls += 1; return fakeMqtt(); },
    fetchImpl: async () => { httpCalls += 1; return { ok: true, status: 200, text: async () => '1' }; },
    logger: { info() {}, error: message => errors.push(message) },
  });

  forward(reading, {
    THINGSPEAK_MQTT_CHANNEL_ID: '123456',
    THINGSPEAK_WRITE_API_KEY: 'legacy-write-key',
  });
  assert.equal(mqttCalls, 0);
  assert.equal(httpCalls, 0);
  assert.ok(errors.some(message => message.includes('thingspeak_mqtt_configuration_incomplete')));
});
