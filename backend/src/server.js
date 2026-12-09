import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import mqtt from 'mqtt';
import { signToken, verifyToken, validReading } from './security.js';
import { migrate } from './migrate.js';
import { encryptSecret, decryptSecret } from './auth/secret-encryption.js';import {
  generateTotpSecret,
  generateTotp,
  verifyTotp,
  buildTotpUri,
  getMatchingTotpStep
} from './auth/totp.js';

import {
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode
} from './auth/recovery-codes.js';

import { generateQrCode } from './auth/qr-code.js';
import { consumeTotpStep } from './auth/totp-replay.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import { validarMensagens, perguntarAoAgente, createRateLimiter } from './chat/agronomia-chat.js';
import { createThingSpeakForwarder } from './thingspeak.js';
import { carregarModelo, gerarPrevisao } from './ia/previsao.js';

// Auto-carregamento de variáveis de ambiente do .env ou defaults inteligentes
const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const envPath = path.join(rootDir, '.env');
if (existsSync(envPath)) {
  try {
    const envContent = readFileSync(envPath, 'utf8');
    for (const line of envContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx > 0) {
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (!process.env[k]) process.env[k] = v;
      }
    }
  } catch {}
}

process.env.DEMO_USER = process.env.DEMO_USER || 'demo';
process.env.DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'demo';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'manga-trace-jwt-secret-key-32-bytes-minimum';
process.env.DEVICE_API_KEY = process.env.DEVICE_API_KEY || 'test-device-key';
process.env.OTP_ENCRYPTION_KEY = process.env.OTP_ENCRYPTION_KEY || 'manga-trace-otp-key-minimum-32-chars-long!';
process.env.MISSION_CODE = process.env.MISSION_CODE || 'MISSAO';

export function logSecurityBlock(control, reason, details = {}, env = process.env) {
  const missionCode = (env && env.MISSION_CODE) || process.env.MISSION_CODE || 'MISSAO';
  console.warn(`[SEGURANCA][${missionCode}][${control}] Bloqueio: ${reason} | detalhes=${JSON.stringify(details)}`);
}

const { Pool } = pg;
const port = Number(process.env.PORT || 3000);
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const forwardToThingSpeak = createThingSpeakForwarder({
  mqttConnect: (url, options) => mqtt.connect(url, options),
});
const chatRateLimit = createRateLimiter({ limite: 10, janelaMs: 60_000 });
const registrationRateLimit = createRateLimiter({ limite: 5, janelaMs: 15 * 60_000 });

export function createInMemoryDb() {
  console.log('[Manga Trace] Modo Plug & Play Local (Banco em Memória ativo com 5 lotes pré-carregados).');
  const demoUsername = process.env.DEMO_USER || 'demo';
  let demoDeviceOwner = demoUsername;
  const usersState = {
    demo: {
      username: 'demo',
      role: 'admin',
      password_hash: null,
      otp_enabled: false,
      otp_secret_encrypted: null,
      otp_last_step: null,
      recovery_codes_hash: [],
      otp_enrolled_at: null
    },
    [demoUsername]: {
      username: demoUsername,
      role: 'admin',
      password_hash: null,
      otp_enabled: false,
      otp_secret_encrypted: null,
      otp_last_step: null,
      recovery_codes_hash: [],
      otp_enrolled_at: null
    }
  };
  const lotesState = [
    {
      id_lote: 1,
      codigo_lote: 'LOTE-MNG-2026-01',
      nome: 'Safra Vale do São Francisco',
      variedade: 'Tommy Atkins',
      device_id: 'esp32c3-01',
      etapa_atual: 'estoque',
      data_inicio: '2026-10-23T00:00:00Z',
      data_colheita: '2026-11-09T00:00:00Z',
      data_fim: '2026-11-20T00:00:00Z',
      status_selo: 'aprovado',
      percentual_pomar: 70.5,
      percentual_estoque: 71.2,
      percentual_conformidade: 70.9
    },
    {
      id_lote: 2,
      codigo_lote: 'LOTE-MNG-2026-02',
      nome: 'Safra Petrolina',
      variedade: 'Palmer',
      device_id: 'esp32c3-01',
      etapa_atual: 'estoque',
      data_inicio: '2026-10-27T00:00:00Z',
      data_colheita: '2026-11-11T00:00:00Z',
      data_fim: '2026-11-18T00:00:00Z',
      status_selo: 'reprovado',
      percentual_pomar: 82.4,
      percentual_estoque: 54.8,
      percentual_conformidade: 68.6
    },
    {
      id_lote: 3,
      codigo_lote: 'LOTE-MNG-2026-03',
      nome: 'Safra Sertão Central',
      variedade: 'Keitt',
      device_id: 'esp32c3-01',
      etapa_atual: 'estoque',
      data_inicio: '2026-11-01T00:00:00Z',
      data_colheita: '2026-11-13T00:00:00Z',
      data_fim: '2026-11-19T00:00:00Z',
      status_selo: 'reprovado',
      percentual_pomar: 58.3,
      percentual_estoque: 90.1,
      percentual_conformidade: 74.2
    },
    {
      id_lote: 4,
      codigo_lote: 'LOTE-MNG-2026-04',
      nome: 'Safra Juazeiro',
      variedade: 'Kent',
      device_id: 'esp32c3-01',
      etapa_atual: 'estoque',
      data_inicio: '2026-11-03T00:00:00Z',
      data_colheita: '2026-11-14T00:00:00Z',
      data_fim: '2026-11-21T00:00:00Z',
      status_selo: 'aprovado',
      percentual_pomar: 88.6,
      percentual_estoque: 84.2,
      percentual_conformidade: 86.4
    },
    {
      id_lote: 5,
      codigo_lote: 'LOTE-MNG-2026-05',
      nome: 'Safra Maturação no Pé',
      variedade: 'Tommy Atkins',
      device_id: 'esp32c3-01',
      etapa_atual: 'pomar',
      data_inicio: '2026-11-21T14:00:00Z',
      data_colheita: null,
      data_fim: null,
      status_selo: 'em_analise',
      percentual_pomar: 100.0,
      percentual_estoque: 0,
      percentual_conformidade: 100.0
    }
  ];

  const readingsMap = {
    // Lote 1: Aprovado nas duas etapas (Pomar 100%, Estoque 100%)
    1: [
      { device_id: 'esp32c3-01', sequence: 101, timestamp: '2026-10-25T12:00:00Z', temperature_c: 26.5, humidity_percent: 58.0, luminosity_lux: 48000 },
      { device_id: 'esp32c3-01', sequence: 102, timestamp: '2026-10-28T14:00:00Z', temperature_c: 27.2, humidity_percent: 54.0, luminosity_lux: 51000 },
      { device_id: 'esp32c3-01', sequence: 103, timestamp: '2026-11-11T13:00:00Z', temperature_c: 11.5, humidity_percent: 88.0, luminosity_lux: 20 },
      { device_id: 'esp32c3-01', sequence: 104, timestamp: '2026-11-15T15:00:00Z', temperature_c: 12.0, humidity_percent: 87.0, luminosity_lux: 25 }
    ],
    // Lote 2: Aprovado no Pomar, mas Reprovado no Estoque (falha de refrigeração)
    2: [
      { device_id: 'esp32c3-01', sequence: 201, timestamp: '2026-10-30T12:00:00Z', temperature_c: 26.0, humidity_percent: 55.0, luminosity_lux: 50000 },
      { device_id: 'esp32c3-01', sequence: 202, timestamp: '2026-11-13T12:00:00Z', temperature_c: 22.0, humidity_percent: 55.0, luminosity_lux: 80 }
    ],
    // Lote 3: Reprovado no Pomar por onda de calor, Estoque bom
    3: [
      { device_id: 'esp32c3-01', sequence: 301, timestamp: '2026-11-05T12:00:00Z', temperature_c: 38.5, humidity_percent: 25.0, luminosity_lux: 50000 },
      { device_id: 'esp32c3-01', sequence: 302, timestamp: '2026-11-15T12:00:00Z', temperature_c: 11.5, humidity_percent: 88.0, luminosity_lux: 20 }
    ],
    // Lote 4: Aprovado nas duas etapas
    4: [
      { device_id: 'esp32c3-01', sequence: 401, timestamp: '2026-11-06T12:00:00Z', temperature_c: 26.5, humidity_percent: 57.0, luminosity_lux: 47000 },
      { device_id: 'esp32c3-01', sequence: 402, timestamp: '2026-11-17T12:00:00Z', temperature_c: 12.0, humidity_percent: 88.0, luminosity_lux: 22 }
    ],
    // Lote 5: Pomar ativo em maturação
    5: [
      { device_id: 'esp32c3-01', sequence: 501, timestamp: '2026-11-22T08:00:00Z', temperature_c: 27.0, humidity_percent: 62.0, luminosity_lux: 46000 }
    ]
  };

  const readingsState = [
    ...readingsMap[1],
    ...readingsMap[2],
    ...readingsMap[3],
    ...readingsMap[4],
    ...readingsMap[5],
    { device_id: 'esp32c3-01', sequence: 999, timestamp: new Date().toISOString(), temperature_c: 27.5, humidity_percent: 62.0, luminosity_lux: 46000, last_seen_at: new Date().toISOString() }
  ];

  return {
    async query(sql, params = []) {
      if (sql.includes('SELECT 1')) return { rowCount: 1, rows: [{ '?column?': 1 }] };
      if (sql.includes('/* ia:janela */')) {
        const doDispositivo = readingsState.filter((r) => r.device_id === params[0]);
        if (!doDispositivo.length) return { rowCount: 0, rows: [] };
        // reduce, e não Math.max(...): com muitas leituras o spread estoura a pilha
        const maisRecente = doDispositivo.reduce((max, r) => Math.max(max, new Date(r.timestamp).getTime()), -Infinity);
        const desde = maisRecente - Number(params[1]) * 60_000;
        const rows = doDispositivo
          .filter((r) => new Date(r.timestamp).getTime() >= desde)
          .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        return { rowCount: rows.length, rows };
      }
      if (sql.includes('/* ia:etapa */')) {
        const ativo = lotesState
          .filter((l) => l.device_id === params[0] && !l.data_fim && new Date(l.data_inicio).getTime() <= Date.now())
          .sort((a, b) => new Date(b.data_inicio) - new Date(a.data_inicio))[0];
        return { rowCount: ativo ? 1 : 0, rows: ativo ? [{ etapa_atual: ativo.etapa_atual }] : [] };
      }
      if (sql.includes('owner_username')) {
        return {
          rowCount: 1,
          rows: [{
            device_id: 'esp32c3-01',
            name: 'ESP32-C3 Manga Trace',
            last_seen_at: new Date().toISOString(),
            owner_username: demoDeviceOwner,
            is_owner: demoDeviceOwner === params[0],
          }],
        };
      }
      if (sql.includes('SELECT d.device_id')) {
        const [username, deviceId] = params;
        if (username === demoDeviceOwner && (!deviceId || deviceId === 'esp32c3-01')) {
          return { rowCount: 1, rows: [{ device_id: 'esp32c3-01', name: 'ESP32-C3 Manga Trace', last_seen_at: new Date().toISOString(), is_owner: true }] };
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('SELECT r.device_id') && sql.includes('ORDER BY r.received_at DESC, r.id DESC LIMIT 1')) {
        if (params[0] !== demoDeviceOwner) return { rowCount: 0, rows: [] };
        const latest = readingsState[readingsState.length - 1];
        return { rowCount: 1, rows: [{ ...latest, received_at: latest.received_at || latest.timestamp, last_seen_at: latest.timestamp }] };
      }
      if (sql.includes('INSERT INTO readings')) {
        const newReading = {
          device_id: params[0],
          sequence: params[1],
          timestamp: params[2],
          temperature_c: params[3],
          humidity_percent: params[4],
          luminosity_lux: params[5],
          last_seen_at: new Date().toISOString()
        };
        readingsState.push(newReading);
        return { rowCount: 1, rows: [{ id: readingsState.length }] };
      }
      if (sql.includes('COALESCE(MAX(sequence), -1) + 1')) {
        const maxSequence = readingsState
          .filter((reading) => reading.device_id === params[0])
          .reduce((max, reading) => Math.max(max, Number(reading.sequence)), -1);
        return { rowCount: 1, rows: [{ next_sequence: maxSequence + 1 }] };
      }
      if (sql.includes('INSERT INTO devices')) return { rowCount: 1, rows: [] };
      if (sql.includes('FROM readings r JOIN device_access')) {
        const username = params[params.length - 1];
        if (username !== demoDeviceOwner) return { rowCount: 0, rows: [] };
        const limit = Number((params.length === 3 ? params[1] : params[0]) || 50);
        const rows = readingsState.slice(-limit).reverse();
        return { rowCount: rows.length, rows };
      }
      if (sql.includes('INSERT INTO users(username, password_hash, role)')) {
        const [username, passwordHash, role] = params;
        if (usersState[username]) return { rowCount: 0, rows: [] };
        usersState[username] = {
          username,
          role: role === 'admin' ? 'admin' : 'viewer',
          password_hash: passwordHash,
          otp_enabled: false,
          otp_secret_encrypted: null,
          otp_last_step: null,
          recovery_codes_hash: [],
          otp_enrolled_at: null
        };
        return { rowCount: 1, rows: [{ username, role: usersState[username].role }] };
      }
      if (sql.includes('INNER JOIN device_access a ON a.device_id = l.device_id')) {
        // Verificação de acesso ao lote (verificarAcessoLote); precisa vir antes do ramo genérico abaixo.
        // Como no ramo 'SELECT d.device_id': só o dono do dispositivo de demonstração tem acesso (e é proprietário).
        const [loteId, username] = params;
        const lote = lotesState.find(l => l.id_lote === Number(loteId));
        if (username && username === demoDeviceOwner && lote?.device_id === 'esp32c3-01') {
          return { rowCount: 1, rows: [{ id_lote: Number(loteId) }] };
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("UPDATE lotes SET etapa_atual = 'estoque'")) {
        const lote = lotesState.find(l => l.id_lote === Number(params[1]));
        if (!lote) return { rowCount: 0, rows: [] };
        lote.etapa_atual = 'estoque';
        lote.data_colheita = lote.data_colheita || params[0];
        lote.percentual_pomar = params[2];
        return { rowCount: 1, rows: [lote] };
      }
      if (sql.includes('FROM lotes l')) {
        if (!usersState[params[0]]) return { rowCount: 0, rows: [] };
        if (sql.includes("status_selo = 'aprovado'")) {
          const comSelo = lotesState.filter(l => l.status_selo === 'aprovado');
          return { rowCount: comSelo.length, rows: comSelo };
        }
        return { rowCount: lotesState.length, rows: lotesState };
      }
      if (sql.includes('SELECT * FROM lotes WHERE id_lote')) {
        const found = lotesState.find(l => l.id_lote === params[0]);
        return { rowCount: found ? 1 : 0, rows: found ? [found] : [] };
      }
      if (sql.includes('FROM readings') && sql.includes('device_id = $1') && sql.includes('timestamp >=')) {
        const tInicio = String(params[1]);
        let matching = readingsMap[1];
        if (tInicio.includes('2026-10-27')) matching = readingsMap[2];
        else if (tInicio.includes('2026-11-01')) matching = readingsMap[3];
        else if (tInicio.includes('2026-11-03')) matching = readingsMap[4];
        else if (tInicio.includes('2026-11-21')) matching = readingsMap[5];
        return { rowCount: matching.length, rows: matching };
      }
      if (sql.includes('UPDATE lotes')) {
        const id = params[params.length - 1];
        const found = lotesState.find(l => l.id_lote === Number(id)) || lotesState[0];
        if (sql.includes('status_selo = $1')) {
          found.status_selo = params[0];
          found.percentual_pomar = params[1];
          found.percentual_estoque = params[2];
          found.percentual_conformidade = params[3];
        }
        if (sql.includes('etapa_atual = $1')) {
          found.etapa_atual = params[0];
          if (params[1] && sql.includes('data_colheita')) {
            found.data_colheita = params[1];
          }
        }
        if (sql.includes("etapa_atual = 'estoque'")) {
          found.etapa_atual = 'estoque';
          if (!found.data_colheita) found.data_colheita = params[0] || new Date().toISOString();
          found.percentual_pomar = params[2] ?? found.percentual_pomar;
        }
        if (sql.includes("etapa_atual = 'pomar'") && sql.includes('data_colheita = NULL')) {
          found.etapa_atual = 'pomar';
          found.data_colheita = null;
          found.data_fim = null;
          found.percentual_estoque = 0;
          found.percentual_conformidade = 0;
          found.status_selo = 'em_analise';
        }
        if (sql.includes('data_fim = $1, status_selo = $2')) {
          found.data_fim = params[0];
          found.status_selo = params[1];
          found.percentual_pomar = params[2];
          found.percentual_estoque = params[3];
          found.percentual_conformidade = params[4];
        }
        return { rowCount: 1, rows: [found] };
      }
      if (sql.includes('INSERT INTO lotes')) {
        const novo = {
          id_lote: lotesState.reduce((max, l) => Math.max(max, l.id_lote), 0) + 1,   // não reaproveita id após exclusão
          codigo_lote: params[0],
          nome: params[1],
          variedade: params[2],
          device_id: params[3],
          etapa_atual: params[4],
          data_inicio: params[5],
          data_colheita: params[6],
          data_fim: params[7],
          status_selo: 'em_analise',
          percentual_pomar: 0,
          percentual_estoque: 0,
          percentual_conformidade: 0
        };
        lotesState.push(novo);
        return { rowCount: 1, rows: [novo] };
      }
      if (sql.includes('DELETE FROM lotes WHERE id_lote')) {
        const id = Number(params[0]);
        const idx = lotesState.findIndex(l => l.id_lote === id);
        if (idx === -1) return { rowCount: 0, rows: [] };
        lotesState.splice(idx, 1);
        return { rowCount: 1, rows: [{ id_lote: id }] };
      }
      if (sql.startsWith('UPDATE lotes SET\n          codigo_lote')) {
        const id = Number(params[7]);
        const found = lotesState.find(l => l.id_lote === id);
        if (!found) return { rowCount: 0, rows: [] };
        found.codigo_lote = params[0];
        found.nome = params[1];
        found.variedade = params[2];
        found.etapa_atual = params[3];
        found.data_inicio = params[4];
        found.data_colheita = params[5];
        found.data_fim = params[6];
        return { rowCount: 1, rows: [found] };
      }
      if (sql.includes('SELECT username, role, created_at FROM users')) {
        const rows = Object.values(usersState).map(({ username, role }) => ({ username, role, created_at: null }));
        return { rowCount: rows.length, rows };
      }
      if (sql.startsWith('DELETE FROM device_access WHERE device_id = $1')) {
        const wasOwned = demoDeviceOwner === params[0];
        demoDeviceOwner = null;
        return { rowCount: wasOwned ? 1 : 0, rows: wasOwned ? [{ device_id: params[0] }] : [] };
      }
      if (sql.includes('SELECT device_id FROM devices WHERE device_id = $1')) {
        const found = params[0] === 'esp32c3-01';
        return { rowCount: found ? 1 : 0, rows: found ? [{ device_id: params[0] }] : [] };
      }
      if (sql.includes('SELECT username FROM device_access WHERE device_id = $1 AND is_owner = TRUE')) {
        const owned = demoDeviceOwner && params[0] === 'esp32c3-01';
        return { rowCount: owned ? 1 : 0, rows: owned ? [{ username: demoDeviceOwner }] : [] };
      }
      if (sql.includes('INSERT INTO device_access(username, device_id, can_read, is_owner)') && sql.includes('VALUES($1, $2, TRUE, TRUE)')) {
        if (demoDeviceOwner && demoDeviceOwner !== params[0]) {
          throw Object.assign(new Error('Device already has an owner'), { code: '23505' });
        }
        demoDeviceOwner = params[0];
        return { rowCount: 1, rows: [{ username: params[0], device_id: params[1] }] };
      }
      if (sql.includes('FROM users')) {
        const username = params[0];
        let u = usersState[username];
        if (!u && username === demoUsername) {
          u = { username, role: 'admin', password_hash: null, otp_enabled: false, otp_secret_encrypted: null, otp_last_step: null, recovery_codes_hash: [] };
          usersState[username] = u;
        }
        if (!u) return { rowCount: 0, rows: [] };
        if (sql.includes('otp_enabled = TRUE') && !u.otp_enabled) return { rowCount: 0, rows: [] };
        if (sql.includes('otp_enabled = FALSE') && u.otp_enabled) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [u] };
      }
      if (sql.includes('UPDATE users')) {
        const username = params[0];
        let u = usersState[username];
        if (!u) {
          u = { username, role: 'viewer', password_hash: null, otp_enabled: false, otp_secret_encrypted: null, otp_last_step: null, recovery_codes_hash: [] };
          usersState[username] = u;
        }
        if (sql.includes('SET role = $2')) {
          u.role = params[1];
        } else if (sql.includes('password_hash = $2')) {
          u.password_hash = params[1];
        } else if (sql.includes('otp_secret_encrypted = $2')) {
          u.otp_secret_encrypted = params[1];
          u.otp_enabled = false;
          u.otp_last_step = null;
          u.recovery_codes_hash = [];
        } else if (sql.includes('otp_enabled = TRUE')) {
          u.otp_enabled = true;
          u.otp_last_step = params[1];
          u.recovery_codes_hash = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
          u.otp_enrolled_at = new Date().toISOString();
        } else if (sql.includes('otp_last_step = $2')) {
          const step = params[1];
          if (u.otp_last_step !== null && u.otp_last_step >= step) {
            return { rowCount: 0, rows: [] };
          }
          u.otp_last_step = step;
        } else if (sql.includes('recovery_codes_hash = recovery_codes_hash - $2')) {
          const hashToRemove = params[1];
          u.recovery_codes_hash = (u.recovery_codes_hash || []).filter(h => h !== hashToRemove);
        }
        return { rowCount: 1, rows: [u] };
      }
      if (sql.includes('FROM device_access')) {
        const username = params[0];
        const devId = params[1];
        if (username === demoDeviceOwner && (!devId || devId === 'esp32c3-01')) {
          return { rowCount: 1, rows: [{ username, device_id: 'esp32c3-01', is_owner: true, can_read: true }] };
        }
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
  };
}

let activeDb = null;

function reply(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function bodyJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 32768) throw Object.assign(new Error('Request too large'), { status: 413 });
  }
  try { return JSON.parse(raw || '{}'); }
  catch { throw Object.assign(new Error('Malformed JSON'), { status: 400 }); }
}

function bearer(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return match?.[1];
}

function sameSecret(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return receivedBytes.length === expectedBytes.length && timingSafeEqual(receivedBytes, expectedBytes);
}

function hashPairingCode(code) {
  return createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex');
}
async function verificarAcessoLote(db, username, loteId, exigirProprietario = false) {
  const result = await db.query(`
    SELECT l.id_lote
    FROM lotes l
    INNER JOIN device_access a ON a.device_id = l.device_id
    WHERE l.id_lote = $1
      AND a.username = $2
      AND a.can_read = TRUE
      ${exigirProprietario ? 'AND a.is_owner = TRUE' : ''}
    LIMIT 1
  `, [loteId, username]);

  return result.rowCount > 0;
}

function nomePerfil(role) {
  return role === 'admin' || role === 'gestor' ? 'gestor' : 'operador';
}

async function buscarPerfil(db, username) {
  const result = await db.query('SELECT role FROM users WHERE username = $1', [username]);
  return result.rowCount ? nomePerfil(result.rows[0].role) : null;
}

function operadorPodeAcessar(method, pathname) {
  if (method === 'GET' && pathname === '/api/v1/lotes') return true;
  if (method === 'POST' && pathname === '/api/v1/lotes') return true;
  if (method === 'GET' && /^\/api\/v1\/lotes\/\d+\/qualidade$/.test(pathname)) return true;
  if (method === 'POST' && /^\/api\/v1\/lotes\/\d+\/(colher|encerrar)$/.test(pathname)) return true;
  if (['PUT', 'PATCH', 'DELETE'].includes(method) && /^\/api\/v1\/lotes\/\d+$/.test(pathname)) return true;
  return false;
}
const LIVE_COMPLIANCE_WINDOW = 20;

function avaliarSubconjunto(readings, etapa) {
  if (!readings.length) {
    return { total: 0, pctTemp: 0, pctUmid: 0, pctLux: 0, pctGeral: 0, aprovado: false };
  }
  let tempOk = 0, umidOk = 0, luxOk = 0;

  for (const r of readings) {
    const temp = Number(r.temperature_c);
    const umid = Number(r.humidity_percent);
    const lux = (r.luminosity_lux !== null && r.luminosity_lux !== undefined) ? Number(r.luminosity_lux) : null;
    const date = new Date(r.timestamp);
    const hour = Number.isFinite(date.getTime()) ? date.getUTCHours() : 12;

    if (etapa === 'pomar') {
      if (temp >= 24 && temp <= 30) tempOk++;
      if (umid >= 45 && umid <= 70) umidOk++;
      if (lux !== null) {
        const isDayTime = hour >= 9 && hour <= 21;
        if (isDayTime) {
          if (lux >= 40000) luxOk++;
        } else {
          if (lux <= 500) luxOk++;
        }
      }
    } else {
      if (temp >= 10 && temp <= 13) tempOk++;
      if (umid >= 85 && umid <= 90) umidOk++;
      if (lux !== null) {
        if (lux <= 50) luxOk++;
      }
    }
  }

  const pctTemp = Number(((tempOk / readings.length) * 100).toFixed(1));
  const pctUmid = Number(((umidOk / readings.length) * 100).toFixed(1));
  const pctLux = Number(((luxOk / readings.length) * 100).toFixed(1));
  const pctGeral = Number(((pctTemp + pctUmid + pctLux) / 3).toFixed(1));
  const aprovado = pctGeral >= 70.0;

  return { total: readings.length, pctTemp, pctUmid, pctLux, pctGeral, aprovado };
}

function resumirPercentualCongelado(percentual) {
  const pctGeral = Math.max(0, Math.min(100, Number(percentual) || 0));
  return {
    total: 1,
    pctTemp: pctGeral,
    pctUmid: pctGeral,
    pctLux: pctGeral,
    pctGeral,
    aprovado: pctGeral >= 70.0
  };
}

export function avaliarQualidadeLote(lote, allReadings) {
  const dataColheita = lote.data_colheita ? new Date(lote.data_colheita).getTime() : null;
  const leiturasPomar = [];
  const leiturasEstoque = [];

  for (const r of allReadings) {
    const rTime = new Date(r.timestamp).getTime();
    if (dataColheita) {
      if (rTime < dataColheita) leiturasPomar.push(r);
      else leiturasEstoque.push(r);
    } else {
      if (lote.etapa_atual === 'estoque') leiturasEstoque.push(r);
      else leiturasPomar.push(r);
    }
  }

  // A etapa aberta usa janela móvel para responder visivelmente às leituras
  // recentes. Ao colher/encerrar, o percentual daquela etapa vira snapshot.
  const resPomar = (lote.data_colheita || lote.data_fim) && lote.percentual_pomar != null
    ? resumirPercentualCongelado(lote.percentual_pomar)
    : avaliarSubconjunto(leiturasPomar.slice(-LIVE_COMPLIANCE_WINDOW), 'pomar');
  const resEstoque = lote.data_fim && lote.percentual_estoque != null
    ? resumirPercentualCongelado(lote.percentual_estoque)
    : avaliarSubconjunto(leiturasEstoque.slice(-LIVE_COMPLIANCE_WINDOW), 'estoque');

  const temPomar = resPomar.total > 0;
  const temEstoque = resEstoque.total > 0;

  let percentualGeral = 0;
  let elegivelSelo = false;
  let statusSelo = 'em_analise';
  let justificativa = '';

  if (temPomar && temEstoque) {
    percentualGeral = Number(((resPomar.pctGeral + resEstoque.pctGeral) / 2).toFixed(1));
    elegivelSelo = resPomar.aprovado && resEstoque.aprovado;
    statusSelo = lote.data_fim ? (elegivelSelo ? 'aprovado' : 'reprovado') : 'em_analise';
    if (!lote.data_fim) {
      justificativa = `Pomar (${resPomar.pctGeral}%) e Câmara Fria (${resEstoque.pctGeral}%) calculados até agora. Encerre o lote para congelar os resultados e emitir o parecer final.`;
    } else if (elegivelSelo) {
      justificativa = `Aprovado em ambas as etapas: Pomar (${resPomar.pctGeral}%) e Estoque (${resEstoque.pctGeral}%). Selo de Qualidade concedido!`;
    } else {
      if (!resPomar.aprovado && !resEstoque.aprovado) {
        justificativa = `Reprovado em ambas as etapas: Pomar (${resPomar.pctGeral}%) e Estoque (${resEstoque.pctGeral}%). Abaixo da meta de 70%.`;
      } else if (!resPomar.aprovado) {
        justificativa = `Reprovado no Pomar (${resPomar.pctGeral}% < 70%), apesar de aprovado no Estoque (${resEstoque.pctGeral}%). Selo exige aprovação nas duas etapas.`;
      } else {
        justificativa = `Aprovado no Pomar (${resPomar.pctGeral}%), mas REPROVADO no Estoque (${resEstoque.pctGeral}% < 70%). Selo exige aprovação nas duas etapas.`;
      }
    }
  } else if (temPomar) {
    percentualGeral = resPomar.pctGeral;
    statusSelo = 'em_analise';
    elegivelSelo = false;
    justificativa = `Etapa de Pomar com ${resPomar.pctGeral}%. Aguardando conclusão da etapa de Estoque/Câmara Fria para auditoria final do Selo.`;
  } else if (temEstoque) {
    percentualGeral = resEstoque.pctGeral;
    statusSelo = 'em_analise';
    elegivelSelo = false;
    justificativa = `Etapa de Estoque com ${resEstoque.pctGeral}%. Aguardando dados do Pomar para auditoria completa das duas etapas.`;
  } else {
    statusSelo = 'em_analise';
    elegivelSelo = false;
    justificativa = 'Aguardando leituras dos sensores.';
  }

  if (!lote.data_fim) {
    // O selo só é emitido quando a equipe encerra a etapa de câmara fria.
    statusSelo = 'em_analise';
    elegivelSelo = false;
  } else if (!temPomar || !temEstoque) {
    // Encerramento sem dados nas duas etapas termina sem aprovação.
    statusSelo = 'reprovado';
    elegivelSelo = false;
    justificativa = 'Lote encerrado sem leituras suficientes nas duas etapas; selo não concedido.';
  }

  const dataFim = lote.data_fim || new Date().toISOString();
  const diasTotais = Math.max(1, Math.round((new Date(dataFim) - new Date(lote.data_inicio)) / 86400000));

  return {
    lote_id: lote.id_lote,
    codigo_lote: lote.codigo_lote,
    nome: lote.nome,
    variedade: lote.variedade || 'Tommy Atkins',
    etapa_atual: lote.etapa_atual,
    periodo: {
      data_inicio: lote.data_inicio,
      data_colheita: lote.data_colheita,
      data_fim: dataFim,
      dias_totais: diasTotais
    },
    total_leituras: allReadings.length,
    percentual_geral: percentualGeral,
    percentual_pomar: resPomar.pctGeral,
    percentual_estoque: resEstoque.pctGeral,
    aprovado_pomar: resPomar.aprovado,
    aprovado_estoque: resEstoque.aprovado,
    elegivel_selo: elegivelSelo,
    status_selo: statusSelo,
    finalizado: Boolean(lote.data_fim),
    janela_conformidade_leituras: LIVE_COMPLIANCE_WINDOW,
    justificativa,
    detalhamento_por_criterio: {
      pomar: {
        total_leituras: resPomar.total,
        conformidade_geral: resPomar.pctGeral,
        aprovado: resPomar.aprovado,
        temperatura: { conformidade_percent: resPomar.pctTemp, ideal_min: 24, ideal_max: 30 },
        umidade: { conformidade_percent: resPomar.pctUmid, ideal_min: 45, ideal_max: 70 },
        luminosidade: { conformidade_percent: resPomar.pctLux, ideal_min: 40000, ideal_max: null, descricao: 'Regra configurada no protótipo: acima de 40.000 lux durante o dia; leitura ausente não conta como conforme' }
      },
      estoque: {
        total_leituras: resEstoque.total,
        conformidade_geral: resEstoque.pctGeral,
        aprovado: resEstoque.aprovado,
        temperatura: { conformidade_percent: resEstoque.pctTemp, ideal_min: 10, ideal_max: 13 },
        umidade: { conformidade_percent: resEstoque.pctUmid, ideal_min: 85, ideal_max: 90 },
        luminosidade: { conformidade_percent: resEstoque.pctLux, ideal_min: 0, ideal_max: 50, descricao: 'Regra configurada no protótipo: até 50 lux; leitura ausente não conta como conforme' }
      }
    }
  };
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function staticType(filePath) {
  return STATIC_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

async function serveFrontend(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return false;

  let requested = 'index.html';
  try {
    const decoded = decodeURIComponent(url.pathname);
    if (decoded !== '/') requested = decoded.replace(/^\/+/, '');
  } catch {
    reply(res, 400, { error: 'Invalid path' });
    return true;
  }

  const root = path.resolve(publicDir);
  const filePath = path.resolve(root, requested);
  const relative = path.relative(root, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    reply(res, 403, { error: 'Forbidden' });
    return true;
  }

  let target = filePath;
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    if (path.extname(requested)) return false;
    target = path.join(root, 'index.html');
    try {
      await stat(target);
    } catch {
      return false;
    }
  }

  const noStore = target.endsWith(`${path.sep}index.html`)
    || target.endsWith(`${path.sep}sw.js`)
    || target.endsWith('.webmanifest');
  res.writeHead(200, {
    'content-type': staticType(target),
    'cache-control': noStore ? 'no-cache' : 'public, max-age=86400',
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  res.end(await readFile(target));
  return true;
}

async function handler(req, res, db = (activeDb || pool), env = process.env) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      await db.query('SELECT 1');
      return reply(res, 200, { status: 'ok', database: 'connected' });
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/auth/me') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const role = await buscarPerfil(db, identity.sub);
      if (!role) return reply(res, 401, { error: 'User not found' });
      return reply(res, 200, { username: identity.sub, role });
    }

    // A API retorna o perfil persistido no banco para a tela de configuração
    // do autenticador confirmar que o cadastro foi criado com o perfil escolhido.
    if (req.method === 'GET' && url.pathname === '/api/v1/users') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      if (await buscarPerfil(db, identity.sub) !== 'gestor') return reply(res, 403, { error: 'Apenas gestores podem administrar usuários' });
      const result = await db.query('SELECT username, role, created_at FROM users ORDER BY username');
      return reply(res, 200, { users: result.rows.map(user => ({ ...user, role: nomePerfil(user.role) })) });
    }

    const userRoleRoute = /^\/api\/v1\/users\/([a-z0-9._-]+)\/role$/.exec(url.pathname);
    if (req.method === 'PATCH' && userRoleRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      if (await buscarPerfil(db, identity.sub) !== 'gestor') return reply(res, 403, { error: 'Apenas gestores podem administrar usuários' });
      const username = userRoleRoute[1];
      if (username === identity.sub) return reply(res, 400, { error: 'Você não pode alterar o próprio perfil por esta tela' });
      const body = await bodyJson(req);
      const role = body.role === 'gestor' ? 'admin' : body.role === 'operador' ? 'viewer' : null;
      if (!role) return reply(res, 400, { error: 'Perfil inválido' });
      const result = await db.query('UPDATE users SET role = $2 WHERE username = $1 RETURNING username, role', [username, role]);
      if (!result.rowCount) return reply(res, 404, { error: 'Usuário não encontrado' });
      return reply(res, 200, { user: { ...result.rows[0], role: nomePerfil(result.rows[0].role) } });
    }

    if (url.pathname.startsWith('/api/v1/') &&
        !url.pathname.startsWith('/api/v1/auth/') &&
        url.pathname !== '/api/v1/ingest' &&
        url.pathname !== '/api/v1/devices/pair') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const role = await buscarPerfil(db, identity.sub);
      if (!role) return reply(res, 401, { error: 'User not found' });
      if (role === 'operador' && !operadorPodeAcessar(req.method, url.pathname)) {
        return reply(res, 403, { error: 'Operadores têm acesso somente à gestão operacional de lotes' });
      }
    }

  
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/register') {
      const address = req.socket.remoteAddress || 'unknown';
      if (!registrationRateLimit(address)) {
        return reply(res, 429, { error: 'Too many registration attempts; try again later' });
      }

      const body = await bodyJson(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = body.password;
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
        return reply(res, 400, { error: 'Username must be 3 to 32 characters: letters, numbers, dot, underscore or hyphen' });
      }
      if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
        return reply(res, 400, { error: 'Password must contain between 12 and 256 characters' });
      }
      if (!env.JWT_SECRET || !env.OTP_ENCRYPTION_KEY) {
        return reply(res, 503, { error: 'Account security is not configured' });
      }

      const requestedProfile = body.role === undefined ? 'operador' : body.role;
      if (!['gestor', 'operador'].includes(requestedProfile)) {
        return reply(res, 400, { error: 'Perfil inválido' });
      }

      const passwordHash = await hashPassword(password);
      const storedRole = requestedProfile === 'gestor' ? 'admin' : 'viewer';
      const created = await db.query(
        `INSERT INTO users(username, password_hash, role)
         VALUES($1, $2, $3)
         ON CONFLICT(username) DO NOTHING
         RETURNING username, role`,
        [username, passwordHash, storedRole]
      );
      if (!created.rowCount) return reply(res, 409, { error: 'Username is already registered' });

      const setupToken = signToken(
        username,
        env.JWT_SECRET,
        undefined,
        { purpose: 'otp_setup', expiresInSeconds: 600 }
      );
      return reply(res, 201, {
        setup_required: true,
        setup_token: setupToken,
        role: nomePerfil(created.rows[0].role),
        message: 'Account created. Set up your authenticator to finish registration.'
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/token') {
      const body = await bodyJson(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = body.password;
      if (!username || typeof password !== 'string') return reply(res, 401, { error: 'Invalid credentials' });

      const result = await db.query(
        `SELECT username, password_hash, otp_enabled
         FROM users
         WHERE username = $1`,
        [username]
      );

      if (!result.rowCount) {
        logSecurityBlock('2FA_OTP', 'Usuário não localizado no banco', { username }, env);
        return reply(res, 401, { error: 'User not found' });
      }

      const user = result.rows[0];
      const validCredentials = user.password_hash
        ? await verifyPassword(password, user.password_hash)
        : (
          (username === String(env.DEMO_USER || '').toLowerCase() &&
            typeof env.DEMO_PASSWORD === 'string' && password === env.DEMO_PASSWORD) ||
          (env.NODE_ENV !== 'production' && username === 'demo' && password === 'demo')
        );

      if (!validCredentials) {
        logSecurityBlock('2FA_OTP', 'Credenciais inválidas no login primário', { username }, env);
        return reply(res, 401, { error: 'Invalid credentials' });
      }

      // Migra a conta legada configurada por ambiente para uma senha armazenada em hash.
      if (!user.password_hash) {
        const upgradedHash = await hashPassword(password);
        await db.query(
          'UPDATE users SET password_hash = $2 WHERE username = $1 AND password_hash IS NULL',
          [username, upgradedHash]
        );
      }

      if (!user.otp_enabled) {
        const setupToken = signToken(
          username,
          env.JWT_SECRET,
          undefined,
          { purpose: 'otp_setup', expiresInSeconds: 600 }
        );

        return reply(res, 200, {
          setup_required: true,
          setup_token: setupToken,
          message: 'Two-factor authentication setup required'
        });
      }

      const challengeToken = signToken(
        username,
        env.JWT_SECRET,
        undefined,
        { purpose: 'otp_challenge', expiresInSeconds: 300 }
      );

      return reply(res, 200, {
        otp_required: true,
        challenge_token: challengeToken
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/otp/setup') {
      const identity = verifyToken(
        bearer(req),
        env.JWT_SECRET,
        undefined,
        { purpose: 'otp_setup' }
      );

      if (!identity) {
        return reply(res, 401, { error: 'Invalid or expired setup token' });
      }

      if (!env.OTP_ENCRYPTION_KEY) {
        return reply(res, 500, { error: 'OTP_ENCRYPTION_KEY is not configured' });
      }

      const secret = generateTotpSecret();
      const encryptedSecret = encryptSecret(secret, env.OTP_ENCRYPTION_KEY);

      await db.query(
        `UPDATE users
         SET otp_secret_encrypted = $2,
             otp_enabled = FALSE,
             otp_last_step = NULL,
             recovery_codes_hash = '[]'::jsonb
         WHERE username = $1`,
        [identity.sub, encryptedSecret]
      );

      const uri = buildTotpUri({
        secret,
        accountName: identity.sub,
        issuer: 'Manga Trace'
      });

      const qrCode = await generateQrCode(uri);

      return reply(res, 200, {
        qr_code: qrCode,
        secret,
        message: 'Scan the QR code with your authenticator app'
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/otp/enable') {
      const identity = verifyToken(
        bearer(req),
        env.JWT_SECRET,
        undefined,
        { purpose: 'otp_setup' }
      );

      if (!identity) {
        return reply(res, 401, { error: 'Invalid or expired setup token' });
      }

      const body = await bodyJson(req);

      const result = await db.query(
        `SELECT otp_secret_encrypted
         FROM users
         WHERE username = $1
           AND otp_enabled = FALSE`,
        [identity.sub]
      );

      if (!result.rowCount || !result.rows[0].otp_secret_encrypted) {
        return reply(res, 400, { error: 'Start OTP setup first' });
      }

      const secret = decryptSecret(
        result.rows[0].otp_secret_encrypted,
        env.OTP_ENCRYPTION_KEY
      );

      const step = getMatchingTotpStep(secret, body.code);

      if (step === null) {
        logSecurityBlock('2FA_OTP', 'Código TOTP incorreto na ativação do segundo fator', { username: identity.sub }, env);
        return reply(res, 401, { error: 'Invalid authenticator code' });
      }

      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map(hashRecoveryCode);

      const activation = await db.query(
        `UPDATE users
         SET otp_enabled = TRUE,
             otp_last_step = $2,
             recovery_codes_hash = $3::jsonb,
             otp_enrolled_at = NOW()
         WHERE username = $1
           AND otp_enabled = FALSE
           AND otp_secret_encrypted IS NOT NULL
         RETURNING username`,
        [identity.sub, step, JSON.stringify(recoveryHashes)]
      );

      if (!activation.rowCount) {
        return reply(res, 409, { error: 'OTP activation failed; try again' });
      }

      return reply(res, 200, {
        otp_enabled: true,
        recovery_codes: recoveryCodes,
        message: 'Save these recovery codes. They will not be shown again.'
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/otp/verify') {
      const identity = verifyToken(
        bearer(req),
        env.JWT_SECRET,
        undefined,
        { purpose: 'otp_challenge' }
      );

      if (!identity) {
        return reply(res, 401, { error: 'Invalid or expired OTP challenge' });
      }

      const body = await bodyJson(req);

      const result = await db.query(
        `SELECT otp_secret_encrypted, recovery_codes_hash
         FROM users
         WHERE username = $1
           AND otp_enabled = TRUE`,
        [identity.sub]
      );

      if (!result.rowCount) {
        return reply(res, 401, { error: 'Two-factor authentication is not enabled' });
      }

      const user = result.rows[0];
      let authenticated = false;

      if (body.code && /^\d{6}$/.test(String(body.code))) {
        const secret = decryptSecret(
          user.otp_secret_encrypted,
          env.OTP_ENCRYPTION_KEY
        );

        const step = getMatchingTotpStep(secret, body.code);

        if (step !== null) {
          authenticated = await consumeTotpStep(db, identity.sub, step);
        }
      } else if (body.recovery_code) {
        const hashes = user.recovery_codes_hash || [];
        const matchingHash = hashes.find(hash =>
          verifyRecoveryCode(body.recovery_code, hash)
        );

        if (matchingHash) {
          const consumed = await db.query(
            `UPDATE users
             SET recovery_codes_hash = recovery_codes_hash - $2
             WHERE username = $1
               AND recovery_codes_hash @> jsonb_build_array($2::text)
             RETURNING username`,
            [identity.sub, matchingHash]
          );

          authenticated = consumed.rowCount === 1;
        }
      }

      if (!authenticated) {
        logSecurityBlock('2FA_OTP', 'Código OTP ou de recuperação inválido, expirado ou já utilizado (replay)', { username: identity.sub }, env);
        return reply(res, 401, {
          error: 'Invalid, expired or already used authentication code'
        });
      }

      const accessToken = signToken(identity.sub, env.JWT_SECRET);

      return reply(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600
      });
    }


    if (req.method === 'POST' && url.pathname === '/api/v1/ingest') {
      const expected = env.DEVICE_API_KEY;
      if (expected && req.headers['x-device-key'] && req.headers['x-device-key'] !== expected) {
        return reply(res, 401, { error: 'Invalid device key' });
      }
      const body = await bodyJson(req);
      if (!validReading(body)) return reply(res, 400, { error: 'Invalid reading payload' });
      await db.query(`INSERT INTO devices(device_id, last_seen_at) VALUES($1, NOW())
        ON CONFLICT(device_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`, [body.device_id]);
      const result = await db.query(
        `INSERT INTO readings(device_id, sequence, timestamp, temperature_c, humidity_percent, luminosity_lux)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(device_id, sequence) DO NOTHING RETURNING id`,
        [body.device_id, body.sequence, body.timestamp, body.temperature_c, body.humidity_percent, body.luminosity_lux ?? null]
      );
      if (result.rowCount) forwardToThingSpeak(body, env);
      let nextSequence = Number(body.sequence) + 1;
      if (!result.rowCount) {
        const current = await db.query(
          'SELECT COALESCE(MAX(sequence), -1) + 1 AS next_sequence FROM readings WHERE device_id = $1',
          [body.device_id]
        );
        nextSequence = Number(current.rows[0]?.next_sequence ?? nextSequence);
      }
      return reply(res, result.rowCount ? 201 : 200, {
        accepted: Boolean(result.rowCount),
        duplicate: !result.rowCount,
        sequence: body.sequence,
        next_sequence: nextSequence
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/device-pairings') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const code = randomBytes(8).toString('hex').toUpperCase();
      const codeHash = hashPairingCode(code);
      await db.query('DELETE FROM device_pairings WHERE username = $1 OR expires_at <= NOW()', [identity.sub]);
      const result = await db.query(`
        INSERT INTO device_pairings(code_hash, username, expires_at)
        VALUES($1, $2, NOW() + INTERVAL '10 minutes')
        RETURNING expires_at
      `, [codeHash, identity.sub]);
      return reply(res, 201, { pairing_code: code, expires_at: result.rows[0]?.expires_at || null });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/devices/pair') {
      const expectedDeviceKey = env.DEVICE_API_KEY;
      if (!expectedDeviceKey || !sameSecret(req.headers['x-device-key'], expectedDeviceKey)) {
        return reply(res, 401, { error: 'Invalid device key' });
      }
      const body = await bodyJson(req);
      const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
      const code = typeof body.pairing_code === 'string' ? body.pairing_code.trim().toUpperCase() : '';
      if (!/^[A-Za-z0-9._-]{3,80}$/.test(deviceId) || !/^[A-F0-9]{16}$/.test(code)) {
        return reply(res, 400, { error: 'Invalid device ID or pairing code' });
      }

      try {
        const result = await db.query(`
          WITH pairing AS (
            UPDATE device_pairings
            SET consumed_at = NOW()
            WHERE code_hash = $1
              AND consumed_at IS NULL
              AND expires_at > NOW()
              AND NOT EXISTS (
                SELECT 1 FROM device_access
                WHERE device_id = $2 AND is_owner = TRUE
              )
            RETURNING username
          ), registered AS (
            INSERT INTO devices(device_id)
            SELECT $2 FROM pairing
            ON CONFLICT(device_id) DO UPDATE SET device_id = EXCLUDED.device_id
            RETURNING device_id
          )
          INSERT INTO device_access(username, device_id, can_read, is_owner)
          SELECT pairing.username, $2, TRUE, TRUE
          FROM pairing
          JOIN registered ON registered.device_id = $2
          ON CONFLICT(username, device_id)
          DO UPDATE SET can_read = TRUE, is_owner = TRUE
          RETURNING username, device_id
        `, [hashPairingCode(code), deviceId]);

        if (result.rowCount) return reply(res, 201, { paired: true, device_id: deviceId });
        const owner = await db.query(
          'SELECT username FROM device_access WHERE device_id = $1 AND is_owner = TRUE LIMIT 1',
          [deviceId]
        );
        if (owner.rowCount) return reply(res, 409, { error: 'Device already has an owner; ask the owner to share access' });
        return reply(res, 400, { error: 'Pairing code is invalid, expired, or already used' });
      } catch (error) {
        if (error?.code === '23505') return reply(res, 409, { error: 'Device already has an owner; ask the owner to share access' });
        throw error;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/readings/latest') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const result = await db.query(`SELECT r.device_id, r.sequence, r.timestamp, r.temperature_c,
        r.humidity_percent, r.luminosity_lux, r.received_at, d.last_seen_at FROM readings r
        JOIN devices d USING(device_id)
        JOIN device_access a USING(device_id)
        WHERE a.username = $1 AND a.can_read = TRUE
        ORDER BY r.received_at DESC, r.id DESC LIMIT 1`, [identity.sub]);
      return reply(res, 200, { reading: result.rows[0] || null });
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/devices') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const role = await buscarPerfil(db, identity.sub);
      if (url.searchParams.get('administrar') === 'true') {
        if (role !== 'gestor') return reply(res, 403, { error: 'Apenas gestores podem administrar centrais de sensores' });
        const result = await db.query(`
          SELECT d.device_id, d.name, d.created_at, d.last_seen_at,
            (SELECT owner.username FROM device_access owner
             WHERE owner.device_id = d.device_id AND owner.is_owner = TRUE LIMIT 1) AS owner_username,
            COALESCE((SELECT access.is_owner FROM device_access access
              WHERE access.username = $1 AND access.device_id = d.device_id AND access.can_read = TRUE LIMIT 1), FALSE) AS is_owner
          FROM devices d
          ORDER BY d.device_id
        `, [identity.sub]);
        return reply(res, 200, { devices: result.rows });
      }
      const result = await db.query(`SELECT d.device_id, d.name, d.created_at, d.last_seen_at, a.is_owner
        FROM devices d JOIN device_access a USING(device_id)
        WHERE a.username = $1 AND a.can_read = TRUE
        ORDER BY d.device_id`, [identity.sub]);
      return reply(res, 200, { devices: result.rows });
    }

    const claimDeviceRoute = /^\/api\/v1\/devices\/([^/]+)\/claim$/.exec(url.pathname);
    if (req.method === 'POST' && claimDeviceRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      if (await buscarPerfil(db, identity.sub) !== 'gestor') {
        return reply(res, 403, { error: 'Apenas gestores podem vincular dispositivos sem proprietário' });
      }

      const deviceId = decodeURIComponent(claimDeviceRoute[1]);
      const device = await db.query('SELECT device_id FROM devices WHERE device_id = $1', [deviceId]);
      if (!device.rowCount) return reply(res, 404, { error: 'Dispositivo não encontrado' });

      const owner = await db.query(
        'SELECT username FROM device_access WHERE device_id = $1 AND is_owner = TRUE LIMIT 1',
        [deviceId]
      );
      if (owner.rowCount) {
        if (owner.rows[0].username === identity.sub) {
          return reply(res, 200, { claimed: true, device_id: deviceId, already_owned: true });
        }
        return reply(res, 409, { error: `Dispositivo já pertence à conta ${owner.rows[0].username}` });
      }

      try {
        await db.query(`
          INSERT INTO device_access(username, device_id, can_read, is_owner)
          VALUES($1, $2, TRUE, TRUE)
          ON CONFLICT(username, device_id)
          DO UPDATE SET can_read = TRUE, is_owner = TRUE
        `, [identity.sub, deviceId]);
      } catch (error) {
        if (error?.code === '23505') {
          return reply(res, 409, { error: 'Outro usuário vinculou este dispositivo ao mesmo tempo. Atualize a lista.' });
        }
        throw error;
      }

      return reply(res, 200, { claimed: true, device_id: deviceId });
    }

    const unlinkDeviceRoute = /^\/api\/v1\/devices\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && unlinkDeviceRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      if (await buscarPerfil(db, identity.sub) !== 'gestor') {
        return reply(res, 403, { error: 'Apenas gestores podem desvincular dispositivos' });
      }

      const deviceId = decodeURIComponent(unlinkDeviceRoute[1]);
      const registered = await db.query('SELECT device_id FROM devices WHERE device_id = $1', [deviceId]);
      if (!registered.rowCount) return reply(res, 404, { error: 'Dispositivo não encontrado' });

      // Remove vínculos e compartilhamentos; mantém cadastro, lotes e leituras
      // para que um gestor possa liberar a central sem acessar a conta anterior.
      await db.query('DELETE FROM device_access WHERE device_id = $1', [deviceId]);
      return reply(res, 200, { unlinked: true, device_id: deviceId });
    }

    const deviceShareRoute = /^\/api\/v1\/devices\/([^/]+)\/shares$/.exec(url.pathname);
    if (req.method === 'POST' && deviceShareRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const deviceId = decodeURIComponent(deviceShareRoute[1]);
      const body = await bodyJson(req);
      const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return reply(res, 400, { error: 'Invalid username' });
      if (username === identity.sub) return reply(res, 400, { error: 'Device is already assigned to your account' });

      const owner = await db.query(`
        SELECT 1 FROM device_access
        WHERE username = $1 AND device_id = $2 AND can_read = TRUE AND is_owner = TRUE
        LIMIT 1
      `, [identity.sub, deviceId]);
      if (!owner.rowCount) {
        logSecurityBlock('IDOR_DEVICE', 'Compartilhamento negado: usuário não é proprietário do dispositivo', { username: identity.sub, device_id: deviceId }, env);
        return reply(res, 403, { error: 'Only the device owner can share access' });
      }

      const recipient = await db.query('SELECT username FROM users WHERE username = $1', [username]);
      if (!recipient.rowCount) return reply(res, 404, { error: 'Target user not found' });
      await db.query(`
        INSERT INTO device_access(username, device_id, can_read, is_owner)
        VALUES($1, $2, TRUE, FALSE)
        ON CONFLICT(username, device_id) DO UPDATE SET can_read = TRUE
      `, [username, deviceId]);
      return reply(res, 200, { shared: true, username, device_id: deviceId });
    }

    // --- IA: ALERTA ANTECIPADO (previsão de temperatura e umidade em 30 min) ---
    const previsaoRoute = /^\/api\/v1\/devices\/([^/]+)\/previsao$/.exec(url.pathname);
    if (req.method === 'GET' && previsaoRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const deviceId = decodeURIComponent(previsaoRoute[1]);
      const access = await db.query(`SELECT d.device_id, d.name, d.created_at, d.last_seen_at
        FROM devices d JOIN device_access a USING(device_id)
        WHERE a.username = $1 AND a.device_id = $2 AND a.can_read = TRUE`, [identity.sub, deviceId]);
      if (!access.rowCount) {
        logSecurityBlock('IDOR_DEVICE', 'Previsão negada: dispositivo pertence a outro usuário ou não existe', { username: identity.sub, device_id: deviceId }, env);
        return reply(res, 403, { error: 'You do not have access to this device' });
      }
      let modelo;
      try {
        modelo = carregarModelo();
      } catch (erro) {
        console.error('[ia] modelo de previsão indisponível:', erro.message);
        return reply(res, 503, { error: 'Modelo de previsão indisponível no servidor', device_id: deviceId, status: 'indisponivel' });
      }
      // Leituras com horário mais de 2 min no futuro (relógio errado ou envio forjado) ficam fora da janela,
      // para não deslocarem a previsão. O banco em memória (só desenvolvimento) não aplica esse limite,
      // porque a demonstração acelerada (ia/demo_replay.py --velocidade) envia horários à frente do relógio.
      const janela = await db.query(`/* ia:janela */ SELECT timestamp, temperature_c, humidity_percent
        FROM readings
        WHERE device_id = $1
          AND timestamp <= now() + interval '2 minutes'
          AND timestamp >= (SELECT MAX(timestamp) FROM readings
                            WHERE device_id = $1 AND timestamp <= now() + interval '2 minutes') - make_interval(mins => $2::int)
        ORDER BY timestamp ASC`, [deviceId, modelo.busca_janela_min]);
      const loteAtivo = await db.query(`/* ia:etapa */ SELECT etapa_atual FROM lotes
        WHERE device_id = $1 AND data_fim IS NULL AND data_inicio <= now()
        ORDER BY data_inicio DESC LIMIT 1`, [deviceId]);
      const previsao = gerarPrevisao(janela.rows, { etapa: loteAtivo.rows[0]?.etapa_atual ?? null, modelo });
      return reply(res, 200, { device_id: deviceId, ...previsao });
    }

    const deviceRoute = /^\/api\/v1\/devices\/([^/]+)(?:\/readings)?$/.exec(url.pathname);
    if (req.method === 'GET' && deviceRoute) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const deviceId = decodeURIComponent(deviceRoute[1]);
      const access = await db.query(`SELECT d.device_id, d.name, d.created_at, d.last_seen_at
        FROM devices d JOIN device_access a USING(device_id)
        WHERE a.username = $1 AND a.device_id = $2 AND a.can_read = TRUE`, [identity.sub, deviceId]);
      if (!access.rowCount) {
        logSecurityBlock('IDOR_DEVICE', 'Acesso negado: dispositivo pertence a outro usuário ou não existe', { username: identity.sub, device_id: deviceId }, env);
        return reply(res, 403, { error: 'You do not have access to this device' });
      }
      if (url.pathname.endsWith('/readings')) {
        const readings = await db.query(`SELECT device_id, sequence, timestamp, temperature_c, humidity_percent, luminosity_lux
          FROM readings WHERE device_id = $1 ORDER BY timestamp DESC LIMIT 100`, [deviceId]);
        return reply(res, 200, { device: access.rows[0], readings: readings.rows });
      }
      return reply(res, 200, { device: access.rows[0] });
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/readings') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const before = url.searchParams.get('before');
      const result = before
        ? await db.query(`SELECT r.device_id, r.sequence, r.timestamp, r.temperature_c, r.humidity_percent, r.luminosity_lux
            FROM readings r JOIN device_access a USING(device_id)
            WHERE a.username = $3 AND a.can_read = TRUE AND r.timestamp < $1
            ORDER BY r.timestamp DESC LIMIT $2`, [before, limit, identity.sub])
        : await db.query(`SELECT r.device_id, r.sequence, r.timestamp, r.temperature_c, r.humidity_percent, r.luminosity_lux
            FROM readings r JOIN device_access a USING(device_id)
            WHERE a.username = $2 AND a.can_read = TRUE
            ORDER BY r.timestamp DESC LIMIT $1`, [limit, identity.sub]);
      return reply(res, 200, { readings: result.rows, count: result.rowCount });
    }

    // --- ROTAS DO SELO DE QUALIDADE DA MANGA & LOTES COM SELO ---
    if (req.method === 'GET' && url.pathname === '/api/v1/lotes') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const apenasComSelo = url.searchParams.get('apenas_com_selo') === 'true' || url.searchParams.get('status') === 'aprovado';
      const statusFilter = url.searchParams.get('status');

            let query = `
        SELECT l.id_lote, l.codigo_lote, l.nome, l.variedade, l.device_id, l.etapa_atual,
               l.data_inicio, l.data_colheita, l.data_fim, l.percentual_pomar, l.percentual_estoque,
               l.status_selo, l.percentual_conformidade, l.created_at
        FROM lotes l
        INNER JOIN device_access a
          ON l.device_id = a.device_id
        WHERE a.username = $1
          AND a.can_read = TRUE
      `;

      const params = [identity.sub];

      if (apenasComSelo) {
        query += ` AND l.status_selo = 'aprovado'`;
      } else if (statusFilter) {
        params.push(statusFilter);
        query += ` AND l.status_selo = $2`;
      }

      query += ` ORDER BY l.id_lote ASC`;

      const lotes = await db.query(query, params);
      return reply(res, 200, { lotes: lotes.rows });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/lotes') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const body = await bodyJson(req);
      if (!body.codigo_lote || !body.nome) {
        return reply(res, 400, { error: 'codigo_lote and nome are required' });
      }
      const etapa = body.etapa_atual === 'estoque' ? 'estoque' : 'pomar';
      const inicio = body.data_inicio ? new Date(body.data_inicio).toISOString() : new Date().toISOString();
      const colheita = body.data_colheita ? new Date(body.data_colheita).toISOString() : null;
      const fim = body.data_fim ? new Date(body.data_fim).toISOString() : null;
      const deviceId = body.device_id || 'esp32c3-01';
      const acesso = await db.query(`
        SELECT device_id
        FROM device_access
        WHERE username = $1
          AND device_id = $2
          AND can_read = TRUE
        LIMIT 1
      `, [identity.sub, deviceId]);

      if (acesso.rowCount === 0) {
        logSecurityBlock('IDOR_DEVICE', 'Criação negada: usuário não possui acesso ao dispositivo informado', { username: identity.sub, device_id: deviceId }, env);
        return reply(res, 403, {
          error: 'Você não tem acesso a este dispositivo'
        });
      }
      
      const possuiAcesso = await db.query(`
        SELECT 1
        FROM device_access
        WHERE username = $1
          AND device_id = $2
          AND can_read = TRUE
        LIMIT 1
      `, [identity.sub, deviceId]);

      if (!possuiAcesso.rowCount) {
        logSecurityBlock('IDOR_DEVICE', 'Criação negada: usuário não tem acesso ao dispositivo informado', { username: identity.sub, device_id: deviceId }, env);
        return reply(res, 403, { error: 'Você não tem acesso a este dispositivo.' });
      }

      const result = await db.query(`
        INSERT INTO lotes(codigo_lote, nome, variedade, device_id, etapa_atual, data_inicio, data_colheita, data_fim)
        VALUES($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *
      `, [body.codigo_lote, body.nome, body.variedade || 'Tommy Atkins', deviceId, etapa, inicio, colheita, fim]);
      return reply(res, 201, { lote: result.rows[0] });
    }

    const loteQualidadeMatch = /^\/api\/v1\/lotes\/(\d+)\/qualidade$/.exec(url.pathname);
    if (req.method === 'GET' && loteQualidadeMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteQualidadeMatch[1]);
      const possuiAcesso = await verificarAcessoLote(
        db,
        identity.sub,
        loteId
      );

      if (!possuiAcesso) {
        logSecurityBlock('IDOR_LOTE', 'Acesso negado: lote pertence a outro produtor/dispositivo', { username: identity.sub, lote_id: loteId, operacao: 'GET_QUALIDADE' }, env);
        return reply(res, 404, { error: 'Lote não encontrado' });
      }

      const loteRes = await db.query(
        `SELECT * FROM lotes WHERE id_lote = $1`,
        [loteId]
      );
      if (!loteRes.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      const lote = loteRes.rows[0];

      const leiturasRes = await db.query(`
        SELECT temperature_c, humidity_percent, luminosity_lux, timestamp
        FROM readings
        WHERE device_id = $1
          AND timestamp >= $2
          AND ($3::timestamptz IS NULL OR timestamp <= $3)
        ORDER BY timestamp ASC
      `, [lote.device_id, lote.data_inicio, lote.data_fim]);

      const relatorio = avaliarQualidadeLote(lote, leiturasRes.rows);

      // Lotes encerrados são snapshots: uma leitura nova não pode reabrir nem
      // alterar os percentuais e o selo já registrados.
      if (lote.data_fim) {
        relatorio.percentual_pomar = Number(lote.percentual_pomar || 0);
        relatorio.percentual_estoque = Number(lote.percentual_estoque || 0);
        relatorio.percentual_geral = Number(lote.percentual_conformidade || 0);
        relatorio.status_selo = lote.status_selo;
        relatorio.elegivel_selo = lote.status_selo === 'aprovado';
        relatorio.finalizado = true;
        relatorio.justificativa = `Lote encerrado. Resultado congelado: Pomar ${relatorio.percentual_pomar}% e Câmara Fria ${relatorio.percentual_estoque}%.`;
        for (const etapa of ['pomar', 'estoque']) {
          const percentual = etapa === 'pomar' ? relatorio.percentual_pomar : relatorio.percentual_estoque;
          relatorio.detalhamento_por_criterio[etapa].conformidade_geral = percentual;
          for (const criterio of ['temperatura', 'umidade', 'luminosidade']) {
            relatorio.detalhamento_por_criterio[etapa][criterio].conformidade_percent = percentual;
          }
          relatorio[`aprovado_${etapa}`] = percentual >= 70;
        }
      }

      await db.query(`
        UPDATE lotes
        SET status_selo = $1,
            percentual_pomar = $2,
            percentual_estoque = $3,
            percentual_conformidade = $4
        WHERE id_lote = $5
      `, [relatorio.status_selo, relatorio.percentual_pomar, relatorio.percentual_estoque, relatorio.percentual_geral, lote.id_lote]);

      return reply(res, 200, relatorio);
    }

    const loteEtapaMatch = /^\/api\/v1\/lotes\/(\d+)$/.exec(url.pathname);

    if (req.method === 'PUT' && loteEtapaMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteEtapaMatch[1]);
      const possuiAcesso = await verificarAcessoLote(
        db, identity.sub, loteId
      );

      if (!possuiAcesso) {
        logSecurityBlock('IDOR_LOTE', 'Alteração negada: usuário não tem acesso ao lote', { username: identity.sub, lote_id: loteId, operacao: 'PUT' }, env);
        return reply(res, 404, { error: 'Lote não encontrado' });
      }
      const body = await bodyJson(req);
      if (!body.codigo_lote || !body.nome) return reply(res, 400, { error: 'codigo_lote e nome são obrigatórios' });
      const etapa = ['pomar', 'estoque'].includes(body.etapa_atual) ? body.etapa_atual : 'pomar';
      const result = await db.query(`
        UPDATE lotes SET
          codigo_lote = $1, nome = $2, variedade = $3, etapa_atual = $4,
          data_inicio = $5, data_colheita = $6, data_fim = $7
        WHERE id_lote = $8 RETURNING *
      `, [
        body.codigo_lote, body.nome, body.variedade || 'Tommy Atkins', etapa,
        body.data_inicio ? new Date(body.data_inicio).toISOString() : new Date().toISOString(),
        body.data_colheita ? new Date(body.data_colheita).toISOString() : null,
        body.data_fim ? new Date(body.data_fim).toISOString() : null,
        loteId
      ]);
      if (!result.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      return reply(res, 200, { lote: result.rows[0] });
    }

    if (req.method === 'DELETE' && loteEtapaMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteEtapaMatch[1]);
      const possuiAcesso = await verificarAcessoLote(
        db, identity.sub, loteId
      );

      if (!possuiAcesso) {
        logSecurityBlock('IDOR_LOTE', 'Alteração negada: usuário não tem acesso ao lote', { username: identity.sub, lote_id: loteId, operacao: 'DELETE' }, env);
        return reply(res, 404, { error: 'Lote não encontrado' });
      }
      const result = await db.query(`DELETE FROM lotes WHERE id_lote = $1 RETURNING id_lote`, [loteId]);
      if (!result.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      return reply(res, 200, { deleted: true, id_lote: loteId });
    }

    const loteColherMatch = /^\/api\/v1\/lotes\/(\d+)\/colher$/.exec(url.pathname);
    if (req.method === 'POST' && loteColherMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteColherMatch[1]);
      const possuiAcesso = await verificarAcessoLote(
        db,
        identity.sub,
        loteId
      );

if (!possuiAcesso) {
  logSecurityBlock('IDOR_LOTE', 'Comando de colheita negado: usuário não tem acesso ao lote', { username: identity.sub, lote_id: loteId, operacao: 'COLHER' }, env);
  return reply(res, 404, { error: 'Lote não encontrado' });
}
      const now = new Date().toISOString();
      const loteAtual = await db.query('SELECT * FROM lotes WHERE id_lote = $1', [loteId]);
      if (!loteAtual.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      if (loteAtual.rows[0].data_fim) return reply(res, 409, { error: 'Lote já encerrado' });
      const leiturasPomar = await db.query(`
        SELECT temperature_c, humidity_percent, luminosity_lux, timestamp
        FROM readings WHERE device_id = $1 AND timestamp >= $2 AND timestamp < $3
        ORDER BY timestamp ASC
      `, [loteAtual.rows[0].device_id, loteAtual.rows[0].data_inicio, now]);
      const parcialPomar = avaliarQualidadeLote({ ...loteAtual.rows[0], etapa_atual: 'pomar', data_colheita: null, data_fim: null }, leiturasPomar.rows);
      const result = await db.query(`
        UPDATE lotes SET etapa_atual = 'estoque', data_colheita = COALESCE(data_colheita, $1), percentual_pomar = $3
        WHERE id_lote = $2 RETURNING *
      `, [now, loteId, parcialPomar.percentual_pomar]);
      if (!result.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      return reply(res, 200, { lote: result.rows[0], message: 'Lote colhido com sucesso! Agora em monitoramento na Câmara Fria.' });
    }

    const loteEncerrarMatch = /^\/api\/v1\/lotes\/(\d+)\/encerrar$/.exec(url.pathname);
    if (req.method === 'POST' && loteEncerrarMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteEncerrarMatch[1]);
      if (!await verificarAcessoLote(db, identity.sub, loteId)) {
        logSecurityBlock('IDOR_LOTE', 'Encerramento negado: usuário não tem acesso ao lote', { username: identity.sub, lote_id: loteId }, env);
        return reply(res, 404, { error: 'Lote não encontrado' });
      }
      const loteRes = await db.query('SELECT * FROM lotes WHERE id_lote = $1', [loteId]);
      if (!loteRes.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      const lote = loteRes.rows[0];
      if (lote.data_fim) return reply(res, 409, { error: 'Lote já encerrado' });
      if (!lote.data_colheita || lote.etapa_atual !== 'estoque') {
        return reply(res, 409, { error: 'Colha o lote antes de encerrá-lo' });
      }
      const dataFim = new Date().toISOString();
      const leituras = await db.query(`
        SELECT temperature_c, humidity_percent, luminosity_lux, timestamp
        FROM readings WHERE device_id = $1 AND timestamp >= $2 AND timestamp <= $3
        ORDER BY timestamp ASC
      `, [lote.device_id, lote.data_inicio, dataFim]);
      const parcial = avaliarQualidadeLote({ ...lote, data_fim: null }, leituras.rows);
      const relatorio = avaliarQualidadeLote({
        ...lote,
        data_fim: dataFim,
        percentual_pomar: parcial.percentual_pomar,
        percentual_estoque: parcial.percentual_estoque,
        percentual_conformidade: parcial.percentual_geral
      }, leituras.rows);
      const saved = await db.query(`
        UPDATE lotes SET data_fim = $1, status_selo = $2, percentual_pomar = $3,
          percentual_estoque = $4, percentual_conformidade = $5
        WHERE id_lote = $6 RETURNING *
      `, [dataFim, relatorio.status_selo, relatorio.percentual_pomar, relatorio.percentual_estoque, relatorio.percentual_geral, loteId]);
      return reply(res, 200, { lote: saved.rows[0], relatorio, message: 'Lote encerrado; percentuais e resultado final congelados.' });
    }

    if (req.method === 'PATCH' && loteEtapaMatch) {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      const loteId = Number(loteEtapaMatch[1]);
      const possuiAcesso = await verificarAcessoLote(
        db, identity.sub, loteId
      );

      if (!possuiAcesso) {
        logSecurityBlock('IDOR_LOTE', 'Alteração negada: usuário não tem acesso ao lote', { username: identity.sub, lote_id: loteId, operacao: 'PATCH' }, env);
        return reply(res, 404, { error: 'Lote não encontrado' });
      }
      const body = await bodyJson(req);
      if (body.voltar_ao_pomar === true) {
        const result = await db.query(`
          UPDATE lotes SET etapa_atual = 'pomar', data_colheita = NULL, data_fim = NULL,
            percentual_estoque = 0, percentual_conformidade = 0, status_selo = 'em_analise'
          WHERE id_lote = $1 RETURNING *
        `, [loteId]);
        if (!result.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
        return reply(res, 200, { lote: result.rows[0], message: 'Lote reaberto no Pomar. A conformidade voltará a acompanhar as leituras recentes.' });
      }
      const updates = [];
      const values = [];
      let idx = 1;
      if (body.etapa_atual && ['pomar', 'estoque'].includes(body.etapa_atual)) {
        updates.push(`etapa_atual = $${idx++}`);
        values.push(body.etapa_atual);
        if (body.etapa_atual === 'estoque' && !body.data_colheita) {
          updates.push(`data_colheita = $${idx++}`);
          values.push(new Date().toISOString());
        }
      }
      if (body.data_colheita !== undefined) {
        updates.push(`data_colheita = $${idx++}`);
        values.push(body.data_colheita ? new Date(body.data_colheita).toISOString() : null);
      }
      if (body.data_fim !== undefined) {
        updates.push(`data_fim = $${idx++}`);
        values.push(body.data_fim ? new Date(body.data_fim).toISOString() : null);
      }
      if (!updates.length) return reply(res, 400, { error: 'No fields to update' });
      values.push(loteId);
      const result = await db.query(`
        UPDATE lotes SET ${updates.join(', ')} WHERE id_lote = $${idx} RETURNING *
      `, values);
      if (!result.rowCount) return reply(res, 404, { error: 'Lote não encontrado' });
      return reply(res, 200, { lote: result.rows[0] });
    }

    // --- ASSISTENTE DE IA (AGRONOMIA DA MANGA) ---
    if (req.method === 'POST' && url.pathname === '/api/v1/chat') {
      const identity = verifyToken(bearer(req), env.JWT_SECRET);
      if (!identity) return reply(res, 401, { error: 'Bearer token required or expired' });
      if (!env.AI_API_KEY) {
        return reply(res, 503, { error: 'Assistente de IA indisponível: a chave AI_API_KEY não está configurada no servidor.' });
      }
      if (!chatRateLimit(identity.sub)) {
        return reply(res, 429, { error: 'Muitas perguntas em pouco tempo. Aguarde um minuto e tente de novo.' });
      }
      const validacao = validarMensagens(await bodyJson(req));
      if (!validacao.ok) return reply(res, 400, { error: validacao.erro });
      const resposta = await perguntarAoAgente(validacao.mensagens, env);
      return reply(res, 200, { resposta });
    }

    if (await serveFrontend(req, res, url)) return;
    return reply(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_error', message: error.message }));
    return reply(res, error.status || 500, { error: error.status ? error.message : 'Internal server error' });
  }
}

export function createApiServer({ db, env = process.env } = {}) {
  const chosenDb = db || activeDb || pool;
  return http.createServer((req, res) => handler(req, res, chosenDb, env));
}

async function start() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (process.env.NODE_ENV === 'production' && !databaseUrl) {
    throw new Error('DATABASE_URL é obrigatório em produção; inicialização em memória foi bloqueada para proteger os dados das contas.');
  }

  const poolInstance = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 1500 });
  try {
    await poolInstance.query('SELECT 1');
    const configuredDemoDeviceId = process.env.DEMO_DEVICE_ID;
    const demoDeviceId = configuredDemoDeviceId?.trim().toLowerCase() === 'none'
      ? undefined
      : configuredDemoDeviceId || 'esp32c3-01';
    await migrate(poolInstance, {
      demoUser: process.env.DEMO_USER,
      demoDeviceId,
      unclaimDeviceId: process.env.UNCLAIM_DEVICE_ID,
    });
    activeDb = poolInstance;
    console.log('[Manga Trace] Conectado ao banco PostgreSQL.');
  } catch (err) {
    if (databaseUrl) {
      await poolInstance.end().catch(() => {});
      console.error(`[Manga Trace] PostgreSQL configurado, mas indisponível. Servidor não será iniciado para evitar perda de contas: ${err.message}`);
      throw err;
    }
    console.warn(`[Manga Trace] DATABASE_URL não configurado; usando banco em memória apenas para desenvolvimento local (${err.message}).`);
    activeDb = createInMemoryDb();
  }

  const server = createApiServer({ db: activeDb });
  server.listen(port, '0.0.0.0', () => {
    console.log(`\n======================================================`);
    console.log(`  🥭 Manga Trace - Servidor Iniciado com Sucesso!`);
    console.log(`  Acesse no navegador: http://localhost:${port}`);
    console.log(`  Login padrão: usuário: demo | senha: demo`);
    console.log(`======================================================\n`);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      server.close();
      if (activeDb?.end) await activeDb.end();
      process.exit(0);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  start().catch(error => { console.error('API startup failed:', error.message); process.exit(1); });
}
