// Cartão de alerta antecipado: mostra a previsão do modelo de IA para 30 minutos à frente.
const ETAPA = { pomar: 'Pomar', estoque: 'Câmara fria' };
const SITUACAO = {
  normal: { rotulo: 'Sem risco previsto', classe: 'ok' },
  risco: { rotulo: 'Risco de sair da faixa', classe: 'warn' },
  fora_da_faixa: { rotulo: 'Fora da faixa agora', classe: 'bad' },
};
const VARIAVEIS = [
  { chave: 'temperatura', titulo: 'Temperatura', unidade: '°C' },
  { chave: 'umidade', titulo: 'Umidade do ar', unidade: '%' },
];

// Mesmo fuso das mensagens geradas pela API (horário de Brasília), qualquer que seja o fuso do navegador.
function hora(iso) {
  return iso ? new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }) : '—';
}

function numero(valor) {
  return Number(valor).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function StatusChip({ situacao }) {
  const info = SITUACAO[situacao] || SITUACAO.normal;
  return (
    <span className={`previsao-chip ${info.classe}`}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        {info.classe === 'ok' ? <path d="m5 12 4.5 4.5L19 7" /> : <><path d="M12 8v5" /><path d="M12 17h.01" /><path d="M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /></>}
      </svg>
      {info.rotulo}
    </span>
  );
}

// Régua: faixa ideal (verde), intervalo de 90% (laranja claro), valor atual (círculo) e previsto (losango).
function Regua({ v, unidade }) {
  const [inf, sup] = v.faixa_ideal;
  const valores = [inf, sup, v.atual, ...v.intervalo_90];
  const largura = Math.max(...valores) - Math.min(...valores);
  const folga = Math.max(largura * 0.15, (sup - inf) * 0.25);
  const min = Math.min(...valores) - folga;
  const max = Math.max(...valores) + folga;
  const pos = (x) => `${((x - min) / (max - min)) * 100}%`;
  return (
    <div className="previsao-regua" role="img"
      aria-label={`Faixa ideal de ${inf} a ${sup} ${unidade}; atual ${numero(v.atual)}; previsto ${numero(v.prevista)}, intervalo de ${numero(v.intervalo_90[0])} a ${numero(v.intervalo_90[1])}.`}>
      <span className="regua-faixa" style={{ left: pos(inf), width: `calc(${pos(sup)} - ${pos(inf)})` }} />
      <span className="regua-intervalo" style={{ left: pos(v.intervalo_90[0]), width: `calc(${pos(v.intervalo_90[1])} - ${pos(v.intervalo_90[0])})` }} />
      <span className="regua-atual" style={{ left: pos(v.atual) }} />
      <span className="regua-prevista" style={{ left: pos(v.prevista) }} />
      <span className="regua-rotulo" style={{ left: pos(inf) }}>{inf}</span>
      <span className="regua-rotulo" style={{ left: pos(sup) }}>{sup}</span>
    </div>
  );
}

function textoRodape(modelo) {
  if (!modelo?.versao) return null;
  const erros = [];
  if (modelo.mae_teste?.temperatura != null) erros.push(`${numero(modelo.mae_teste.temperatura)} °C`);
  if (modelo.mae_teste?.umidade != null) erros.push(`${numero(modelo.mae_teste.umidade)} p.p.`);
  return `Modelo ${modelo.algoritmo ? modelo.algoritmo.split(' ')[0] : ''} v${modelo.versao} · treinado com dados ${modelo.dados_treino || '?'}`
    + (erros.length ? ` · erro médio no teste: ${erros.join(' e ')}` : '');
}

// Uma resposta com status "ok" só é desenhada se trouxer tudo o que o cartão usa.
function respostaCompleta(previsao) {
  return VARIAVEIS.every(({ chave }) => {
    const v = previsao[chave];
    return v && Array.isArray(v.faixa_ideal) && Array.isArray(v.intervalo_90)
      && Number.isFinite(v.atual) && Number.isFinite(v.prevista);
  });
}

export default function PrevisaoCard({ previsao }) {
  if (!previsao) return null;
  const rodape = textoRodape(previsao.modelo);
  const dispositivo = previsao.device_id ? `Dispositivo ${previsao.device_id}` : null;

  if (previsao.status !== 'ok' || !respostaCompleta(previsao)) {
    const motivo = previsao.status === 'ok' ? 'resposta incompleta da API.' : previsao.motivo || 'motivo não informado.';
    return (
      <section className="panel previsao-panel" aria-labelledby="previsao-title">
        <div className="previsao-head">
          <div>
            <span className="eyebrow">Inteligência artificial</span>
            <h2 id="previsao-title">Alerta antecipado (30 min)</h2>
            {dispositivo && <p className="panel-subtitle">{dispositivo}</p>}
          </div>
        </div>
        <p className="previsao-mensagem neutra">Previsão indisponível: {motivo}</p>
        {rodape && <p className="previsao-rodape">{rodape}</p>}
      </section>
    );
  }

  return (
    <section className={`panel previsao-panel ${SITUACAO[previsao.risco_geral]?.classe || ''}`} aria-labelledby="previsao-title">
      <div className="previsao-head">
        <div>
          <span className="eyebrow">Inteligência artificial</span>
          <h2 id="previsao-title">Alerta antecipado (30 min)</h2>
          <p className="panel-subtitle">
            {dispositivo ? `${dispositivo} · ` : ''}{ETAPA[previsao.etapa]}{previsao.etapa_origem === 'inferida' ? ' (etapa inferida, sem lote ativo)' : ''} · leituras até {hora(previsao.referencia)} → previsão para {hora(previsao.previsto_para)}
          </p>
        </div>
        <StatusChip situacao={previsao.risco_geral} />
      </div>
      <div className="previsao-grid">
        {VARIAVEIS.map(({ chave, titulo, unidade }) => {
          const v = previsao[chave];
          return (
            <article key={chave} className={`previsao-var ${SITUACAO[v.situacao]?.classe || ''}`}>
              <div className="previsao-var-head">
                <span className="metric-title">{titulo}</span>
                <span className="previsao-faixa">ideal {v.faixa_ideal[0]}–{v.faixa_ideal[1]} {unidade}</span>
              </div>
              <p className="previsao-valores">
                <span><small>agora</small>{numero(v.atual)}<em>{unidade}</em></span>
                <span className="seta" aria-hidden="true">→</span>
                <span><small>em 30 min</small><strong>{numero(v.prevista)}</strong><em>{unidade}</em></span>
              </p>
              <p className="previsao-intervalo">Intervalo de 90%: {numero(v.intervalo_90[0])} a {numero(v.intervalo_90[1])} {unidade}</p>
              <Regua v={v} unidade={unidade} />
            </article>
          );
        })}
      </div>
      <p className={`previsao-mensagem ${SITUACAO[previsao.risco_geral]?.classe || ''}`} role="status">{previsao.mensagem}</p>
      {rodape && <p className="previsao-rodape">{rodape}</p>}
    </section>
  );
}
