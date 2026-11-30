const THINGSPEAK_MQTT_URL = 'mqtts://mqtt3.thingspeak.com:8883';
const MIN_WRITE_INTERVAL_MS = 16_000;
const MQTT_ENV_KEYS = [
  'THINGSPEAK_MQTT_CHANNEL_ID',
  'THINGSPEAK_MQTT_CLIENT_ID',
  'THINGSPEAK_MQTT_USERNAME',
  'THINGSPEAK_MQTT_PASSWORD',
];

function buildPayload(reading) {
  const fields = new URLSearchParams({
    field1: String(reading.temperature_c),
    field2: String(reading.humidity_percent),
  });
  if (reading.luminosity_lux !== undefined && reading.luminosity_lux !== null) {
    fields.append('field3', String(reading.luminosity_lux));
  }
  return fields.toString();
}

export function createThingSpeakForwarder({
  mqttConnect,
  fetchImpl = fetch,
  now = () => Date.now(),
  minWriteIntervalMs = MIN_WRITE_INTERVAL_MS,
  logger = console,
} = {}) {
  let mqttClient = null;
  let mqttConnected = false;
  let queuedReading = null;
  let mqttChannelId = '';
  let lastWriteAt = Number.NEGATIVE_INFINITY;

  function writeMqttQueue() {
    if (!mqttConnected || !queuedReading || now() - lastWriteAt < minWriteIntervalMs) return;

    const reading = queuedReading;
    queuedReading = null;
    lastWriteAt = now();
    const topic = `channels/${mqttChannelId}/publish`;

    mqttClient.publish(topic, buildPayload(reading), { qos: 0, retain: false }, error => {
      if (error) {
        queuedReading = queuedReading || reading;
        logger.error(JSON.stringify({ event: 'thingspeak_mqtt_publish_failed' }));
        return;
      }
      // QoS 0 não confirma a gravação no feed; registra apenas que o cliente enviou ao broker.
      logger.info(JSON.stringify({ event: 'thingspeak_mqtt_publish_sent', channel_id: mqttChannelId }));
    });
  }

  function configureMqtt(env) {
    if (!mqttConnect) {
      logger.error(JSON.stringify({ event: 'thingspeak_mqtt_client_unavailable' }));
      return false;
    }

    if (!mqttClient) {
      const channelId = String(env.THINGSPEAK_MQTT_CHANNEL_ID || '');
      if (!/^\d+$/.test(channelId)) {
        logger.error(JSON.stringify({ event: 'thingspeak_mqtt_invalid_channel_id' }));
        return false;
      }
      mqttChannelId = channelId;

      try {
        mqttClient = mqttConnect(THINGSPEAK_MQTT_URL, {
          clientId: env.THINGSPEAK_MQTT_CLIENT_ID,
          username: env.THINGSPEAK_MQTT_USERNAME,
          password: env.THINGSPEAK_MQTT_PASSWORD,
          protocolVersion: 4,
          clean: true,
          keepalive: 60,
          reconnectPeriod: 5000,
          connectTimeout: 10_000,
        });
        mqttClient.on('connect', () => {
          mqttConnected = true;
          logger.info(JSON.stringify({ event: 'thingspeak_mqtt_connected' }));
          writeMqttQueue();
        });
        mqttClient.on('reconnect', () => {
          mqttConnected = false;
          logger.info(JSON.stringify({ event: 'thingspeak_mqtt_reconnecting' }));
        });
        mqttClient.on('close', () => { mqttConnected = false; });
        mqttClient.on('error', () => {
          mqttConnected = false;
          logger.error(JSON.stringify({ event: 'thingspeak_mqtt_connection_failed' }));
        });
      } catch {
        mqttClient = null;
        logger.error(JSON.stringify({ event: 'thingspeak_mqtt_connection_failed' }));
        return false;
      }
    }

    return true;
  }

  return function forwardToThingSpeak(reading, env = process.env) {
    const configuredMqttKeys = MQTT_ENV_KEYS.filter(key => Boolean(env[key])).length;
    if (configuredMqttKeys > 0 && configuredMqttKeys < MQTT_ENV_KEYS.length) {
      logger.error(JSON.stringify({ event: 'thingspeak_mqtt_configuration_incomplete' }));
      return;
    }

    if (configuredMqttKeys === MQTT_ENV_KEYS.length) {
      if (!configureMqtt(env)) return;
      queuedReading = reading;
      writeMqttQueue();
      return;
    }

    const writeKey = env.THINGSPEAK_WRITE_API_KEY;
    if (!writeKey || now() - lastWriteAt < minWriteIntervalMs) return;

    lastWriteAt = now();
    const fields = new URLSearchParams({
      api_key: writeKey,
      field1: String(reading.temperature_c),
      field2: String(reading.humidity_percent),
    });
    if (reading.luminosity_lux !== undefined && reading.luminosity_lux !== null) {
      fields.append('field3', String(reading.luminosity_lux));
    }

    void fetchImpl('https://api.thingspeak.com/update', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: fields,
    }).then(async response => {
      const responseBody = (await response.text()).trim();
      const entryId = Number(responseBody);
      if (!response.ok || !Number.isInteger(entryId) || entryId <= 0) {
        logger.error(JSON.stringify({ event: 'thingspeak_write_failed', http_status: response.status }));
        return;
      }
      logger.info(JSON.stringify({ event: 'thingspeak_write_ok', http_status: response.status, entry_id: entryId }));
    }).catch(() => {
      logger.error(JSON.stringify({ event: 'thingspeak_write_failed', http_status: 0 }));
    });
  };
}
