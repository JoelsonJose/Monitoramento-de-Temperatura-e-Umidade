import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  carregarModelo,
  prepararSerie,
  calcularFeatures,
  preverAlvo,
  preencherLacunas,
  gerarPrevisao,
  validarModelo,
} from './previsao.js';
import { createApiServer, createInMemoryDb } from '../server.js';
import { signToken } from '../security.js';

const modelo = carregarModelo();
const vetores = JSON.parse(readFileSync(new URL('./vetores_referencia.json', import.meta.url), 'utf8'));

function leiturasDaJanela(janela) {
  const { timestamp, temperature_c: t, humidity_percent: u } = janela.leituras;
  return timestamp.map((ts, i) => ({ timestamp: ts, temperature_c: t[i], humidity_percent: u[i] }));
}

test('IA: o modelo exportado usa as mesmas features do treino', () => {
  assert.deepEqual(modelo.features, vetores.features);
  assert.equal(modelo.horizonte_min, 30);
  for (const alvo of ['temperatura', 'umidade']) {
    assert.ok(modelo.alvos[alvo].intervalo_90.pomar.length === 2);
    assert.ok(modelo.alvos[alvo].intervalo_90.estoque.length === 2);
  }
});

test('IA: inferência em Node reproduz as previsões do Python (vetores de referência)', () => {
  assert.ok(vetores.casos_modelo.length >= 100);
  for (const caso of vetores.casos_modelo) {
    assert.ok(Math.abs(preverAlvo(modelo.alvos.temperatura, caso.x) - caso.temperatura) < 1e-9);
    assert.ok(Math.abs(preverAlvo(modelo.alvos.umidade, caso.x) - caso.umidade) < 1e-9);
  }
});

test('IA: preparação + features em Node reproduzem o Python a partir das leituras brutas', () => {
  assert.ok(vetores.janelas.length >= 2);
  for (const janela of vetores.janelas) {
    const serie = prepararSerie(leiturasDaJanela(janela), modelo);
    const resultado = calcularFeatures(serie, janela.etapa, modelo);
    assert.equal(resultado.erro, undefined, `${janela.nome}: ${resultado.erro}`);
    assert.equal(resultado.minutoReferencia, janela.minuto_referencia, janela.nome);
    resultado.x.forEach((valor, i) => {
      assert.ok(Math.abs(valor - janela.features[i]) < 1e-9, `${janela.nome}: feature ${modelo.features[i]} ${valor} != ${janela.features[i]}`);
    });
    assert.ok(Math.abs(preverAlvo(modelo.alvos.temperatura, resultado.x) - janela.temperatura) < 1e-9, janela.nome);
    assert.ok(Math.abs(preverAlvo(modelo.alvos.umidade, resultado.x) - janela.umidade) < 1e-9, janela.nome);
  }
});

test('IA: lacunas de até 5 min são interpoladas; maiores ficam vazias', () => {
  assert.deepEqual(preencherLacunas([1, NaN, NaN, 4], 5), [1, 2, 3, 4]);
  const longa = preencherLacunas([1, NaN, NaN, NaN, NaN, NaN, NaN, 8], 5);
  assert.ok(longa.slice(1, 7).every(Number.isNaN));
  assert.ok(Number.isNaN(preencherLacunas([NaN, 2], 5)[0]), 'não extrapola no início');
});

test('IA: resposta completa traz previsão, intervalo, situação e mensagem', () => {
  const janela = vetores.janelas[0];
  const leituras = leiturasDaJanela(janela);
  const agora = new Date(leituras.at(-1).timestamp).getTime() + 30_000;
  const previsao = gerarPrevisao(leituras, { etapa: janela.etapa, modelo, agora });
  assert.equal(previsao.status, 'ok');
  assert.equal(previsao.etapa, janela.etapa);
  assert.equal(previsao.etapa_origem, 'lote');
  assert.equal(new Date(previsao.previsto_para).getTime() - new Date(previsao.referencia).getTime(), 30 * 60_000);
  const iAtual = modelo.features.indexOf('t_atual');
  assert.equal(previsao.temperatura.prevista, Number((janela.features[iAtual] + janela.temperatura).toFixed(1)));
  for (const nome of ['temperatura', 'umidade']) {
    const v = previsao[nome];
    assert.ok(v.intervalo_90[0] <= v.prevista && v.prevista <= v.intervalo_90[1]);
    assert.ok(['normal', 'risco', 'fora_da_faixa'].includes(v.situacao));
  }
  assert.ok(['normal', 'risco', 'fora_da_faixa'].includes(previsao.risco_geral));
  assert.equal(typeof previsao.mensagem, 'string');
  assert.equal(previsao.modelo.dados_treino, modelo.dados_treino.origem);
});

test('IA: recusa prever com pouco histórico, lacuna longa ou dados antigos', () => {
  const leituras = leiturasDaJanela(vetores.janelas[0]);
  const ultimaMs = new Date(leituras.at(-1).timestamp).getTime();

  const curta = leituras.filter((l) => new Date(l.timestamp).getTime() > ultimaMs - 30 * 60_000);
  assert.equal(gerarPrevisao(curta, { etapa: 'estoque', modelo, agora: ultimaMs }).status, 'dados_insuficientes');

  const comLacuna = leituras.filter((l) => {
    const ms = new Date(l.timestamp).getTime();
    return ms < ultimaMs - 40 * 60_000 || ms > ultimaMs - 28 * 60_000;
  });
  const lacuna = gerarPrevisao(comLacuna, { etapa: 'estoque', modelo, agora: ultimaMs });
  assert.equal(lacuna.status, 'dados_insuficientes');
  assert.match(lacuna.motivo, /lacuna/);

  const antiga = gerarPrevisao(leituras, { etapa: 'estoque', modelo, agora: ultimaMs + 20 * 60_000 });
  assert.equal(antiga.status, 'dados_insuficientes');
  assert.equal(gerarPrevisao([], { modelo }).status, 'dados_insuficientes');
});

test('IA: modelo incompleto é recusado ao carregar, não no meio da requisição', () => {
  assert.equal(validarModelo(modelo), modelo);
  const semFaixa = structuredClone(modelo);
  delete semFaixa.faixas.estoque;
  assert.throws(() => validarModelo(semFaixa), /faixa estoque\/temperatura ausente/);
  const semJanela = structuredClone(modelo);
  delete semJanela.busca_janela_min;
  assert.throws(() => validarModelo(semJanela), /busca_janela_min ausente/);
  assert.throws(() => validarModelo({ ...modelo, formato: 'outro/9' }), /formato não suportado/);
});

test('IA: mensagem sem risco cita o horário da previsão, não "próximos 30 minutos"', () => {
  const janela = vetores.janelas.find((j) => j.etapa === 'estoque');
  const leituras = leiturasDaJanela(janela);
  // a última leitura tem 9 min: o horizonte real fica mais curto que 30 min a partir de agora
  const agora = new Date(leituras.at(-1).timestamp).getTime() + 9 * 60_000;
  const previsao = gerarPrevisao(leituras, { etapa: 'estoque', modelo, agora });
  assert.equal(previsao.status, 'ok');
  if (previsao.risco_geral === 'normal') {
    const previsto = new Date(new Date(previsao.previsto_para).getTime() + modelo.fuso_offset_min * 60_000);
    const hhmm = `${String(previsto.getUTCHours()).padStart(2, '0')}:${String(previsto.getUTCMinutes()).padStart(2, '0')}`;
    assert.equal(previsao.mensagem, `Sem risco previsto até ${hhmm} na câmara fria.`);
  }
});

test('IA: sem lote ativo, a etapa é inferida pelo nível de temperatura', () => {
  const janela = vetores.janelas.find((j) => j.etapa === 'estoque');
  const leituras = leiturasDaJanela(janela);
  const agora = new Date(leituras.at(-1).timestamp).getTime();
  const previsao = gerarPrevisao(leituras, { etapa: null, modelo, agora });
  assert.equal(previsao.etapa, 'estoque');
  assert.equal(previsao.etapa_origem, 'inferida');
});

function mockDb(leituras) {
  return {
    async query(sql, params = []) {
      if (sql.includes('SELECT role FROM users')) return { rowCount: 1, rows: [{ role: 'admin' }] };
      if (sql.includes('SELECT d.device_id')) {
        const ok = params[0] === 'demo' && params[1] === 'esp32c3-01';
        return { rowCount: ok ? 1 : 0, rows: ok ? [{ device_id: 'esp32c3-01' }] : [] };
      }
      if (sql.includes('/* ia:janela */')) return { rowCount: leituras.length, rows: leituras };
      if (sql.includes('/* ia:etapa */')) return { rowCount: 1, rows: [{ etapa_atual: 'estoque' }] };
      throw new Error(`Unexpected query in previsao test: ${sql}`);
    },
  };
}

test('IA: rota GET /api/v1/devices/:id/previsao exige token e acesso ao dispositivo', async (t) => {
  const janela = vetores.janelas[0];
  const original = leiturasDaJanela(janela);
  const deslocamento = Date.now() - new Date(original.at(-1).timestamp).getTime();
  const leituras = original.map((l) => ({ ...l, timestamp: new Date(new Date(l.timestamp).getTime() + deslocamento) }));
  const env = { JWT_SECRET: 'test-secret-at-least-32-characters', MISSION_CODE: 'TESTE' };
  const server = createApiServer({ db: mockDb(leituras), env });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = signToken('demo', env.JWT_SECRET);

  const semToken = await fetch(`${base}/api/v1/devices/esp32c3-01/previsao`);
  assert.equal(semToken.status, 401);

  const outro = await fetch(`${base}/api/v1/devices/esp32-de-outro/previsao`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(outro.status, 403);

  const resposta = await fetch(`${base}/api/v1/devices/esp32c3-01/previsao`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(resposta.status, 200);
  const corpo = await resposta.json();
  assert.equal(corpo.device_id, 'esp32c3-01');
  assert.equal(corpo.status, 'ok');
  assert.equal(corpo.etapa, 'estoque');
  assert.ok(Number.isFinite(corpo.temperatura.prevista));
  assert.ok(Number.isFinite(corpo.umidade.prevista));
});

test('Banco em memória: só o dono do dispositivo colhe o lote, e a previsão passa a usar a câmara fria', async (t) => {
  const db = createInMemoryDb();
  await db.query('INSERT INTO users(username, password_hash, role) VALUES ($1, $2, $3)', ['outro-gestor', 'x', 'admin']);
  const env = { JWT_SECRET: 'test-secret-at-least-32-characters', MISSION_CODE: 'TESTE' };
  const server = createApiServer({ db, env });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const comToken = (usuario) => ({ method: 'POST', headers: { authorization: `Bearer ${signToken(usuario, env.JWT_SECRET)}` } });

  // lote 5 é o lote aberto (pomar) do dispositivo de demonstração
  const negado = await fetch(`${base}/api/v1/lotes/5/colher`, comToken('outro-gestor'));
  assert.equal(negado.status, 404);

  const colhido = await fetch(`${base}/api/v1/lotes/5/colher`, comToken('demo'));
  assert.equal(colhido.status, 200);
  assert.equal((await colhido.json()).lote.etapa_atual, 'estoque');

  const previsao = await fetch(`${base}/api/v1/devices/esp32c3-01/previsao`, { headers: comToken('demo').headers });
  assert.equal(previsao.status, 200);
  const corpo = await previsao.json();
  assert.equal(corpo.status, 'dados_insuficientes');   // o banco em memória só tem 1 leitura recente
  assert.equal(corpo.etapa, 'estoque');
});
