# Model card — Alerta antecipado Manga Trace (v1.0.0)

## Detalhes

| item | valor |
|---|---|
| Nome | `manga-trace-previsao` v1.0.0 (`backend/src/ia/modelo_previsao.json`) |
| Tarefa | regressão: variação de temperatura e de umidade relativa nos próximos 30 min |
| Algoritmo | `HistGradientBoostingRegressor` (scikit-learn), um por variável; 100 árvores de até 31 folhas cada |
| Hiperparâmetros | `learning_rate 0.03, max_iter 100, max_leaf_nodes 31, min_samples_leaf 100, l2_regularization 0.1, max_features 1.0` (busca aleatória com validação cruzada temporal) |
| Entrada | últimos 60 min do dispositivo (mediana por minuto) + etapa do lote → 29 features |
| Saída | Δ previsto, valor previsto, intervalo de 90%, situação (`normal`/`risco`/`fora_da_faixa`) e mensagem |
| Execução | dentro da API Node.js (`previsao.js`, percurso das árvores em JS); ~330 KB; < 1 ms por previsão |
| Código | `ia/` (treino) · `backend/src/ia/` (inferência) · `frontend/src/components/PrevisaoCard.jsx` (painel) |
| Responsável | equipe do Projeto Integrador Manga Trace (frente de IA) |

## Uso pretendido

* Avisar o **gestor do lote** (produtor no pomar, responsável pela câmara fria) com até 30 min de antecedência de que a
  temperatura ou a umidade vai sair da faixa ideal da etapa, com uma ação sugerida.
* Apoio à decisão: a decisão continua humana. O alerta não altera a regra do Selo de Qualidade (70% de conformidade).

**Fora do escopo:** certificar lotes, controlar equipamentos automaticamente, prever além de 30–60 min, outros sensores
ou culturas sem retreino, e qualquer uso em que um alerta perdido cause dano sem supervisão humana.

## Dados

* **v1.0.0 foi treinada com dados simulados** (`ia/simulador.py`, semente 2026): 18 dias, um sensor no pomar e um na
  câmara fria, leitura a cada 4 s (762.145 leituras → 50.734 amostras de 1 min). A coleta física disponível na prévia
  tinha 100 leituras (~8 min), insuficiente para treinar.
* O simulador reproduz: ciclo diário do semiárido, nuvens, chuva e ondas de calor no pomar; termostato com histerese,
  degelo às 00/06/12/18 h, aberturas de porta, porta esquecida, falha e degradação do compressor, falha do umidificador
  e quedas de energia na câmara; e do DHT11: atraso de ~30 s, offset, ruído, resolução de 0,1 °C / 1% UR, picos,
  1,5% de leituras perdidas e quedas de Wi-Fi.
* Divisão temporal: 11,9 dias para desenvolvimento (validação cruzada em 5 blocos com janela expansível) e os 6 dias
  finais para teste. O modelo exportado é retreinado com todos os dados depois da avaliação.

## Métricas (teste, dados simulados)

| | Persistência (baseline da prévia) | Ridge | **Modelo** |
|---|---:|---:|---:|
| MAE Δ temperatura 30 min | 0,738 °C | 0,598 °C | **0,409 °C** (−45%) |
| MAE Δ umidade 30 min | 2,24 pp | 1,94 pp | **1,57 pp** (−30%) |

Alertas de saída da faixa (episódios ≥ 5 min fora após ≥ 30 min dentro):

| | episódios antecipados | antecedência média | alarmes falsos / dia / sensor | tempo em alerta |
|---|---:|---:|---:|---:|
| Temperatura — modelo | 13 de 18 (72%) | 19,8 min | 4,4 | 8,1% |
| Temperatura — regra "perto do limite" | 18 de 18 | 17,4 min | 15,3 | 15,1% |
| Umidade — modelo | 9 de 40 (pomar 5/5, câmara 4/35) | — | 6,9 | 10,2% |

Intervalo de 90%: cobertura no teste entre 90,7% e 94,8% conforme variável e etapa.

## Limitações e riscos conhecidos

* **Dados simulados**: as métricas medem o pipeline e a capacidade do modelo de aprender dinâmicas plausíveis, não o
  desempenho no campo. Retreinar com ≥ 48 h de leituras reais antes de usar o alerta para decisões.
* **Eventos humanos sem sinal prévio** (abrir ou esquecer a porta) não são antecipados; os maiores erros vêm deles.
* **Poucas falhas de equipamento no treino** (4 de compressor): em falhas inéditas e em horários novos a antecedência
  varia; numa falha lenta de madrugada, testada ao vivo, o aviso só veio com 12,5 °C.
* **O alerta pode oscilar** entre "normal" e "risco" de um minuto para outro (sem histerese), e alerta por engano
  quando a leitura volta a entrar na faixa perto do limite.
* **Umidade na câmara fria**: a faixa ideal (85–90%) tem a largura da exatidão do DHT11 (±5% UR); a maioria das saídas
  de faixa é oscilação de 1–2 pontos que nenhum método antecipa sem alertar o tempo todo. Precisa de sensor melhor
  (SHT31/SHT35, ±1,5–2% UR).
* **Faixas do pomar** são parâmetros provisórios do protótipo (ver `docs/api.md`); o alerta herda essa incerteza.
* **Dependência da etapa**: sem lote ativo, a etapa é inferida pela temperatura (< 18 °C = câmara) e pode errar em
  transições.
* **Alertas falsos** cansam o usuário; a margem foi limitada a no máximo 20% do tempo em alerta.
* Sem dados pessoais: entradas são só leituras ambientais; o acesso segue o controle por dispositivo da API.

## Manutenção

* Retreinar quando houver mais dados reais, ao trocar de sensor, de câmara ou de faixas (`ia/README.md`).
* Ao retreinar, o teste `backend/src/ia/previsao.test.js` confere a paridade Python × Node.js (< 1e-9).
* Monitorar: MAE das previsões contra o valor real 30 min depois, taxa de alarmes falsos e cobertura do intervalo.
