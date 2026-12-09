// Alerta antecipado de saída da faixa ideal (IA do Manga Trace).
//
// Este módulo repete, passo a passo, a preparação feita no treino (ia/comum.py)
// e executa o modelo exportado por ia/treinar.py (modelo_previsao.json). Não há
// serviço Python em produção: a inferência roda dentro da própria API Node.
// previsao.test.js confere a paridade com vetores gerados pelo treino.
import { readFileSync } from 'node:fs';

const CAMINHO_MODELO = new URL('./modelo_previsao.json', import.meta.url);
const FORMATO = 'manga-trace-previsao/1';
const DADOS_RECENTES_MS = 10 * 60_000;
let modeloEmCache = null;
let erroEmCache = null;

// Confere tudo o que gerarPrevisao usa, para um modelo incompleto falhar ao carregar e não no meio de uma requisição.
export function validarModelo(modelo) {
  const problemas = [];
  const numero = (v) => typeof v === 'number' && Number.isFinite(v);
  if (modelo?.formato !== FORMATO) problemas.push(`formato não suportado (${modelo?.formato})`);
  for (const campo of ['horizonte_min', 'janela_min', 'busca_janela_min', 'max_lacuna_min', 'fuso_offset_min']) {
    if (!numero(modelo?.[campo])) problemas.push(`${campo} ausente`);
  }
  if (!Array.isArray(modelo?.features) || !modelo.features.length) problemas.push('features ausentes');
  for (const nome of ['temperatura', 'umidade']) {
    const alvo = modelo?.alvos?.[nome];
    if (!alvo || (alvo.tipo !== 'linear' && !Array.isArray(alvo.arvores))) problemas.push(`alvo ${nome} ausente`);
    for (const etapa of ['pomar', 'estoque']) {
      if (!Array.isArray(modelo?.faixas?.[etapa]?.[nome])) problemas.push(`faixa ${etapa}/${nome} ausente`);
      if (!Array.isArray(alvo?.intervalo_90?.[etapa])) problemas.push(`intervalo_90 ${nome}/${etapa} ausente`);
    }
  }
  for (const campo of ['temperature_c', 'humidity_percent']) {
    if (!Array.isArray(modelo?.limites_fisicos?.[campo])) problemas.push(`limites_fisicos.${campo} ausente`);
  }
  if (problemas.length) throw new Error(`Modelo de previsão inválido: ${problemas.join('; ')}`);
  return modelo;
}

export function carregarModelo(caminho = CAMINHO_MODELO) {
  const padrao = caminho === CAMINHO_MODELO;
  if (padrao && modeloEmCache) return modeloEmCache;
  if (padrao && erroEmCache) throw erroEmCache;   // não relê 330 KB a cada consulta do painel se o arquivo está quebrado
  try {
    const modelo = validarModelo(JSON.parse(readFileSync(caminho, 'utf8')));
    if (padrao) modeloEmCache = modelo;
    return modelo;
  } catch (erro) {
    if (padrao) erroEmCache = erro;
    throw erro;
  }
}

// ---------------------------------------------------------------------------
// Preparação: leituras de ~4 s -> série de 1 minuto (mediana) com lacunas curtas interpoladas
// ---------------------------------------------------------------------------
function mediana(valores) {
  const v = [...valores].sort((a, b) => a - b);
  const meio = v.length >> 1;
  return v.length % 2 ? v[meio] : (v[meio - 1] + v[meio]) / 2;
}

export function preencherLacunas(valores, maxLacuna) {
  const saida = [...valores];
  let i = 0;
  while (i < valores.length) {
    if (Number.isNaN(valores[i])) {
      let j = i;
      while (j < valores.length && Number.isNaN(valores[j])) j++;
      const tamanho = j - i;
      if (i > 0 && j < valores.length && tamanho <= maxLacuna) {
        const a = valores[i - 1];
        const b = valores[j];
        const passos = tamanho + 1;
        for (let k = i; k < j; k++) saida[k] = a + (b - a) * (k - i + 1) / passos;
      }
      i = j;
    } else {
      i++;
    }
  }
  return saida;
}

function numeroValido(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  const numero = Number(valor);
  return Number.isFinite(numero) ? numero : null;
}

export function prepararSerie(leituras, modelo) {
  const [tMin, tMax] = modelo.limites_fisicos.temperature_c;
  const [uMin, uMax] = modelo.limites_fisicos.humidity_percent;
  const porMinuto = new Map();
  let ultimaMs = -Infinity;
  for (const leitura of leituras) {
    const ms = new Date(leitura.timestamp).getTime();
    const t = numeroValido(leitura.temperature_c);
    const u = numeroValido(leitura.humidity_percent);
    if (!Number.isFinite(ms) || t === null || u === null) continue;
    if (t < tMin || t > tMax || u < uMin || u > uMax) continue;
    const minuto = Math.floor(ms / 60_000);
    if (!porMinuto.has(minuto)) porMinuto.set(minuto, { t: [], u: [] });
    porMinuto.get(minuto).t.push(t);
    porMinuto.get(minuto).u.push(u);
    ultimaMs = Math.max(ultimaMs, ms);
  }
  if (!porMinuto.size) return null;
  const minutos = [...porMinuto.keys()].sort((a, b) => a - b);
  const inicio = minutos[0];
  const n = minutos[minutos.length - 1] - inicio + 1;
  const temp = new Array(n).fill(NaN);
  const umid = new Array(n).fill(NaN);
  const observado = new Array(n).fill(false);
  for (const minuto of minutos) {
    const grupo = porMinuto.get(minuto);
    temp[minuto - inicio] = mediana(grupo.t);
    umid[minuto - inicio] = mediana(grupo.u);
    observado[minuto - inicio] = true;
  }
  return {
    inicio,
    temp: preencherLacunas(temp, modelo.max_lacuna_min),
    umid: preencherLacunas(umid, modelo.max_lacuna_min),
    observado,
    ultimaLeituraMs: ultimaMs,
  };
}

// ---------------------------------------------------------------------------
// Features do último minuto (usa somente os minutos t-60 .. t)
// ---------------------------------------------------------------------------
const arredondar = (v) => Math.floor(v * 1e9 + 0.5) / 1e9;

function media(v) {
  let soma = 0;
  for (const x of v) soma += x;
  return soma / v.length;
}

function desvio(v) {
  const m = media(v);
  let soma = 0;
  for (const x of v) soma += (x - m) ** 2;
  return Math.sqrt(soma / v.length);
}

function inclinacao(v) {
  const centro = (v.length - 1) / 2;
  let denominador = 0;
  for (let i = 0; i < v.length; i++) denominador += (i - centro) ** 2;
  let soma = 0;
  for (let i = 0; i < v.length; i++) soma += ((i - centro) / denominador) * v[i];
  return soma;
}

export function calcularFeatures(serie, etapa, modelo) {
  const tamanhoJanela = modelo.janela_min + 1;
  const n = serie.temp.length;
  if (n < tamanhoJanela) {
    return { erro: `São necessários ${tamanhoJanela} minutos de histórico contínuo; há ${n}.` };
  }
  const fim = n - 1;
  const valores = {};
  for (const [nome, prefixo, chave] of [['temperatura', 't', 'temp'], ['umidade', 'u', 'umid']]) {
    const x = serie[chave];
    const janela = x.slice(n - tamanhoJanela);
    if (janela.some(Number.isNaN)) {
      return { erro: `Há lacuna maior que ${modelo.max_lacuna_min} min nas leituras da última hora.` };
    }
    const atual = x[fim];
    const w15 = x.slice(n - 15);
    const w60 = x.slice(n - 60);
    const [limInf, limSup] = modelo.faixas[etapa][nome];
    valores[`${prefixo}_atual`] = atual;
    for (const k of [5, 15, 30, 60]) valores[`${prefixo}_d${k}`] = atual - x[fim - k];
    valores[`${prefixo}_media15_rel`] = media(w15) - atual;
    valores[`${prefixo}_media60_rel`] = media(w60) - atual;
    valores[`${prefixo}_dp15`] = desvio(w15);
    valores[`${prefixo}_dp60`] = desvio(w60);
    valores[`${prefixo}_amp60`] = Math.max(...w60) - Math.min(...w60);
    valores[`${prefixo}_inclinacao15`] = inclinacao(w15);
    valores[`${prefixo}_margem_sup`] = limSup - atual;
    valores[`${prefixo}_margem_inf`] = atual - limInf;
  }
  const minutoReferencia = serie.inicio + fim;
  const minutosDia = (((minutoReferencia + modelo.fuso_offset_min) % 1440) + 1440) % 1440;
  const horas = minutosDia / 60;
  valores.hora_sin = Math.sin(2 * Math.PI * horas / 24);
  valores.hora_cos = Math.cos(2 * Math.PI * horas / 24);
  valores.etapa_estoque = etapa === 'estoque' ? 1 : 0;
  const x = modelo.features.map((nome) => {
    if (!(nome in valores)) throw new Error(`Feature desconhecida no modelo: ${nome}`);
    return arredondar(valores[nome]);
  });
  return { x, minutoReferencia };
}

// ---------------------------------------------------------------------------
// Modelo exportado
// ---------------------------------------------------------------------------
export function preverAlvo(alvo, x) {
  if (alvo.tipo === 'linear') {
    let soma = alvo.intercepto;
    for (let i = 0; i < x.length; i++) soma += alvo.coeficientes[i] * x[i];
    return soma;
  }
  let soma = alvo.base;
  for (const arvore of alvo.arvores) {
    let no = 0;
    while (arvore.f[no] !== -1) no = x[arvore.f[no]] <= arvore.t[no] ? arvore.l[no] : arvore.r[no];
    soma += arvore.v[no];
  }
  return soma;
}

// ---------------------------------------------------------------------------
// Resposta para a API / painel
// ---------------------------------------------------------------------------
const ACOES = {
  estoque: {
    temperatura: { sobe: 'Verifique porta, degelo e compressor da câmara fria.', desce: 'Verifique o termostato: frio excessivo pode causar dano à manga.' },
    umidade: { sobe: 'Verifique drenagem e ventilação: risco de condensação na fruta.', desce: 'Verifique o umidificador da câmara.' },
  },
  pomar: {
    temperatura: { sobe: 'Hora mais quente chegando: avalie irrigação ou sombreamento.', desce: 'Temperatura abaixo do ideal prevista para o pomar.' },
    umidade: { sobe: 'Umidade alta prevista: atenção a doenças fúngicas.', desce: 'Ar seco previsto: avalie a irrigação.' },
  },
};
const NA_ETAPA = { pomar: 'no pomar', estoque: 'na câmara fria' };
const DA_ETAPA = { pomar: 'do pomar', estoque: 'da câmara fria' };
const UNIDADE = { temperatura: '°C', umidade: '%' };

function arred(valor, casas = 1) {
  return Number(valor.toFixed(casas));
}

function horaLocal(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60_000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function numeroBr(valor) {
  return valor.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function inferirEtapa(serie) {
  const ultimos = serie.temp.slice(-60).filter((v) => !Number.isNaN(v));
  return ultimos.length && media(ultimos) < 18 ? 'estoque' : 'pomar';
}

function avaliarVariavel(nome, atual, delta, etapa, alvo) {
  const [limInf, limSup] = alvo.faixa;
  const prevista = atual + delta;
  const [q05, q95] = alvo.modelo.intervalo_90[etapa];
  const margem = typeof alvo.modelo.margem_alerta === 'number'
    ? alvo.modelo.margem_alerta
    : alvo.modelo.margem_alerta[etapa];
  let situacao = 'normal';
  if (atual < limInf || atual > limSup) situacao = 'fora_da_faixa';
  else if (prevista < limInf + margem || prevista > limSup - margem) situacao = 'risco';
  const direcao = prevista >= (limInf + limSup) / 2 ? 'sobe' : 'desce';
  return {
    atual: arred(atual),
    prevista: arred(prevista),
    variacao: arred(delta, 2),
    intervalo_90: [arred(prevista + q05), arred(prevista + q95)],
    faixa_ideal: [limInf, limSup],
    margem_alerta: margem,
    situacao,
    direcao,
    _nome: nome,
  };
}

function montarMensagem(resultado, etapa, previstoParaMs, offsetMin) {
  const itens = ['temperatura', 'umidade'].map((nome) => resultado[nome]);
  const fora = itens.filter((v) => v.situacao === 'fora_da_faixa');
  const risco = itens.filter((v) => v.situacao === 'risco');
  if (fora.length) {
    return fora.map((v) => `${v._nome === 'temperatura' ? 'Temperatura' : 'Umidade'} já está fora da faixa ideal ${DA_ETAPA[etapa]} (${v.faixa_ideal[0]}–${v.faixa_ideal[1]} ${UNIDADE[v._nome]}).`).join(' ');
  }
  if (risco.length) {
    const hora = horaLocal(previstoParaMs, offsetMin);
    return risco.map((v) => {
      const nome = v._nome === 'temperatura' ? 'A temperatura' : 'A umidade';
      const saiu = v.prevista < v.faixa_ideal[0] || v.prevista > v.faixa_ideal[1];
      const verbo = saiu ? 'deve sair da faixa ideal' : 'pode sair da faixa ideal';
      return `${nome} ${verbo}: previsão de ${numeroBr(v.prevista)} ${UNIDADE[v._nome]} às ${hora} (faixa ${v.faixa_ideal[0]}–${v.faixa_ideal[1]} ${UNIDADE[v._nome]}). ${ACOES[etapa][v._nome][v.direcao]}`;
    }).join(' ');
  }
  // "até HH:MM" e não "nos próximos 30 min": a última leitura pode ter até 10 min.
  return `Sem risco previsto até ${horaLocal(previstoParaMs, offsetMin)} ${NA_ETAPA[etapa]}.`;
}

export function gerarPrevisao(leituras, { etapa = null, modelo = carregarModelo(), agora = Date.now() } = {}) {
  const resumoModelo = {
    versao: modelo.versao,
    algoritmo: modelo.algoritmo,
    gerado_em: modelo.gerado_em,
    dados_treino: modelo.dados_treino.origem,
    mae_teste: {
      temperatura: modelo.alvos.temperatura.metricas_teste?.mae ?? null,
      umidade: modelo.alvos.umidade.metricas_teste?.mae ?? null,
    },
  };
  const insuficiente = (motivo, extra = {}) => ({
    status: 'dados_insuficientes', motivo, horizonte_min: modelo.horizonte_min, modelo: resumoModelo, ...extra,
  });

  const serie = prepararSerie(leituras, modelo);
  if (!serie) return insuficiente('Ainda não há leituras válidas deste dispositivo.');
  const ultimaLeitura = new Date(serie.ultimaLeituraMs).toISOString();
  if (agora - serie.ultimaLeituraMs > DADOS_RECENTES_MS) {
    const minutos = Math.round((agora - serie.ultimaLeituraMs) / 60_000);
    return insuficiente(`A última leitura tem ${minutos} min; a previsão precisa de dados dos últimos 10 min.`, { ultima_leitura: ultimaLeitura });
  }
  const etapaUsada = etapa === 'pomar' || etapa === 'estoque' ? etapa : inferirEtapa(serie);
  const features = calcularFeatures(serie, etapaUsada, modelo);
  if (features.erro) return insuficiente(features.erro, { ultima_leitura: ultimaLeitura, etapa: etapaUsada });

  const referenciaMs = features.minutoReferencia * 60_000;
  const previstoParaMs = referenciaMs + modelo.horizonte_min * 60_000;
  const resultado = {
    status: 'ok',
    etapa: etapaUsada,
    etapa_origem: etapa === 'pomar' || etapa === 'estoque' ? 'lote' : 'inferida',
    referencia: new Date(referenciaMs).toISOString(),
    ultima_leitura: ultimaLeitura,
    previsto_para: new Date(previstoParaMs).toISOString(),
    horizonte_min: modelo.horizonte_min,
  };
  for (const [nome, indice] of [['temperatura', 't_atual'], ['umidade', 'u_atual']]) {
    const atual = features.x[modelo.features.indexOf(indice)];
    const delta = preverAlvo(modelo.alvos[nome], features.x);
    resultado[nome] = avaliarVariavel(nome, atual, delta, etapaUsada, {
      faixa: modelo.faixas[etapaUsada][nome],
      modelo: modelo.alvos[nome],
    });
  }
  const situacoes = [resultado.temperatura.situacao, resultado.umidade.situacao];
  resultado.risco_geral = situacoes.includes('fora_da_faixa') ? 'fora_da_faixa' : situacoes.includes('risco') ? 'risco' : 'normal';
  resultado.mensagem = montarMensagem(resultado, etapaUsada, previstoParaMs, modelo.fuso_offset_min);
  delete resultado.temperatura._nome;
  delete resultado.umidade._nome;
  resultado.modelo = resumoModelo;
  return resultado;
}
