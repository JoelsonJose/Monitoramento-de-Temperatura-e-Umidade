import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from './server.js';
import { signToken } from './security.js';

function pairingDb(initialOwners = []) {
  const pairings = new Map();
  const devices = new Set();
  const users = new Set(['alice', 'bob']);
  const access = new Map();
  for (const owner of initialOwners) {
    users.add(owner.username);
    devices.add(owner.device_id);
    access.set(`${owner.username}|${owner.device_id}`, {
      username: owner.username, device_id: owner.device_id, can_read: true, is_owner: true,
    });
  }
  return {
    async query(sql, params = []) {
      if (sql.includes('SELECT role FROM users')) return { rowCount: users.has(params[0]) ? 1 : 0, rows: users.has(params[0]) ? [{ role: 'admin' }] : [] };
      if (sql.includes('DELETE FROM device_pairings')) {
        for (const [hash, pairing] of pairings) {
          if (pairing.username === params[0] || pairing.expiresAt <= Date.now()) pairings.delete(hash);
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO device_pairings')) {
        pairings.set(params[0], { username: params[1], expiresAt: Date.now() + 600_000, consumed: false });
        return { rowCount: 1, rows: [{ expires_at: new Date(Date.now() + 600_000).toISOString() }] };
      }
      if (sql.includes('WITH pairing AS')) {
        const pairing = pairings.get(params[0]);
        const hasOwner = [...access.values()].some(item => item.device_id === params[1] && item.is_owner);
        if (!pairing || pairing.consumed || pairing.expiresAt <= Date.now() || hasOwner) return { rowCount: 0, rows: [] };
        pairing.consumed = true;
        devices.add(params[1]);
        const row = { username: pairing.username, device_id: params[1], can_read: true, is_owner: true };
        access.set(`${pairing.username}|${params[1]}`, row);
        return { rowCount: 1, rows: [row] };
      }
      if (sql.includes('SELECT username FROM device_access WHERE device_id')) {
        const owner = [...access.values()].find(item => item.device_id === params[0] && item.is_owner);
        return { rowCount: owner ? 1 : 0, rows: owner ? [{ username: owner.username }] : [] };
      }
      if (sql.includes('SELECT d.device_id') && sql.includes('FROM devices d JOIN device_access')) {
        const rows = [...access.values()].filter(item => item.username === params[0] && item.can_read)
          .map(item => ({ device_id: item.device_id, name: 'ESP32-C3 Manga Trace', last_seen_at: null, is_owner: item.is_owner }));
        return { rowCount: rows.length, rows };
      }
      if (sql.includes('SELECT 1 FROM device_access')) {
        const owner = access.get(`${params[0]}|${params[1]}`);
        return { rowCount: owner?.is_owner ? 1 : 0, rows: owner?.is_owner ? [{ '?column?': 1 }] : [] };
      }
      if (sql.trim() === 'SELECT 1') return { rowCount: 1, rows: [{ '?column?': 1 }] };
      if (sql.includes('SELECT username FROM users')) {
        return users.has(params[0]) ? { rowCount: 1, rows: [{ username: params[0] }] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO device_access')) {
        const [username, deviceId] = params;
        const key = `${username}|${deviceId}`;
        const previous = access.get(key);
        access.set(key, { username, device_id: deviceId, can_read: true, is_owner: previous?.is_owner || false });
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    }
  };
}

async function setup(t, initialOwners = []) {
  const db = pairingDb(initialOwners);
  const env = {
    JWT_SECRET: 'test-secret-at-least-32-characters-long',
    DEVICE_API_KEY: 'device-secret-for-tests',
  };
  const server = createApiServer({ db, env });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, env };
}

const auth = (username, env) => ({ authorization: `Bearer ${signToken(username, env.JWT_SECRET)}` });

test('owner can pair an unclaimed ESP via a one-time code and share it read-only', async t => {
  const { base, env } = await setup(t);
  const pairingResponse = await fetch(`${base}/api/v1/device-pairings`, {
    method: 'POST', headers: auth('alice', env),
  });
  assert.equal(pairingResponse.status, 201);
  const { pairing_code: pairingCode } = await pairingResponse.json();
  assert.match(pairingCode, /^[A-F0-9]{16}$/);

  const missingKey = await fetch(`${base}/api/v1/devices/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: 'esp32c3-02', pairing_code: pairingCode }),
  });
  assert.equal(missingKey.status, 401);

  const paired = await fetch(`${base}/api/v1/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-key': env.DEVICE_API_KEY },
    body: JSON.stringify({ device_id: 'esp32c3-02', pairing_code: pairingCode }),
  });
  assert.equal(paired.status, 201);

  const duplicate = await fetch(`${base}/api/v1/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-key': env.DEVICE_API_KEY },
    body: JSON.stringify({ device_id: 'esp32c3-02', pairing_code: pairingCode }),
  });
  assert.equal(duplicate.status, 409);

  const share = await fetch(`${base}/api/v1/devices/esp32c3-02/shares`, {
    method: 'POST', headers: { ...auth('alice', env), 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob' }),
  });
  assert.equal(share.status, 200);

  const bobDevices = await fetch(`${base}/api/v1/devices`, { headers: auth('bob', env) });
  const bobBody = await bobDevices.json();
  assert.equal(bobBody.devices.length, 1);
  assert.equal(bobBody.devices[0].device_id, 'esp32c3-02');
  assert.equal(bobBody.devices[0].is_owner, false);

  const unauthorizedShare = await fetch(`${base}/api/v1/devices/esp32c3-02/shares`, {
    method: 'POST', headers: { ...auth('bob', env), 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice' }),
  });
  assert.equal(unauthorizedShare.status, 403);
});

test('a pairing code cannot claim a device that already has an owner', async t => {
  const { base, env } = await setup(t, [{ username: 'alice', device_id: 'esp32c3-01' }]);
  const pairing = await fetch(`${base}/api/v1/device-pairings`, {
    method: 'POST', headers: auth('bob', env),
  });
  const { pairing_code: pairingCode } = await pairing.json();
  const claim = await fetch(`${base}/api/v1/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-key': env.DEVICE_API_KEY },
    body: JSON.stringify({ device_id: 'esp32c3-01', pairing_code: pairingCode }),
  });
  assert.equal(claim.status, 409);

  const share = await fetch(`${base}/api/v1/devices/esp32c3-01/shares`, {
    method: 'POST', headers: { ...auth('alice', env), 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob' }),
  });
  assert.equal(share.status, 200);
});
