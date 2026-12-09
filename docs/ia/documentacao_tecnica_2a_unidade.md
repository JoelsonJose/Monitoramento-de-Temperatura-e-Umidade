# Documentação técnica — IA da 2ª unidade

## Manga Trace: alerta antecipado de saída da faixa ideal

> **Resumo.** Um modelo de aprendizado supervisionado (HistGradientBoosting, um por variável) prevê a temperatura e a
> umidade **30 minutos à frente** a partir da última hora de leituras do DHT11 e avisa **antes** de a leitura sair da
> faixa ideal da etapa do lote (pomar ou câmara fria). No conjunto de teste (6 dias não vistos, dados simulados), o erro
> da temperatura caiu **45%** em relação à persistência (baseline da prévia) e o alerta antecipou **13 de 18** saídas de
> faixa, em média **20 min antes**, com **71% menos alarmes falsos** que a regra "perto do limite". O modelo roda dentro
> da API Node.js (`GET /api/v1/devices/{id}/previsao`) e aparece no painel do gestor.
>
> **Dados simulados.** A coleta física disponível tem 100 leituras (~8 min, nenhuma saída de faixa), insuficiente para
> treinar e avaliar. Os resultados abaixo usam 18 dias gerados por um simulador físico do pomar, da câmara fria e do
> DHT11. O pipeline está pronto para dados reais (`ia/exportar_leituras.py` → `ia/treinar.py --dados ...`).

### Onde está cada entrega

| item do escopo | onde |
|---|---|
| Camada 1 · 1 Problema | [§1](#1-problema) |
| Camada 1 · 2 Abordagem e justificativa | [§5](#5-tecnologia-escolhida), [§6](#6-justificativa-da-abordagem) |
| Camada 1 · 3 Arquitetura | [§3](#3-arquitetura) |
| Camada 1 · 4 Dados | [§4](#4-dados-utilizados) |
| Camada 1 · 5 Preparação | [§7](#7-preparação) |
| Camada 1 · 6 Implementação | [§8](#8-implementação) · código em `ia/` e `backend/src/ia/` |
| Camada 1 · 7 Avaliação | [§9](#9-avaliação) |
| Camada 1 · 8 Resultados | [§10](#10-resultados) |
| Camada 1 · 9 Aplicação no produto | [§11](#11-integração-com-o-sistema) |
| Camada 1 · 10 Limitações e próximos passos | [§12](#12-limitações), [§13](#13-próximos-passos) |
| Camada 2 · A Supervisionado | alvo e features §7.4–7.5 · divisão §7.7 · algoritmos §9.3 · métricas §9.1 · erros §10.4 · overfitting §9.6 · desbalanceamento §9.5 |
| Camada 2 · C Feature engineering | §7.4 (criação e motivo) · §9.3.1 (impacto) · §10.6 (importância) |
| Camada 2 · D Pipeline | §8.1 |
| Camada 2 · E Comparação de modelos | §9.3 |
| Camada 2 · F Validação cruzada | §9.2 |
| Camada 2 · G Otimização | §9.4 |
| Camada 2 · H Dados desbalanceados | §9.5 |
| Camada 2 · B, I, J, K, L | não são a técnica desta entrega. Uma rede neural (MLP) entrou só como candidata na comparação (§9.3) e foi descartada. O chat de agronomia já existente (`POST /api/v1/chat`, LLM) é anterior e não faz parte desta avaliação. |
| Código-fonte / notebook | `ia/` · `ia/notebook_alerta_antecipado.ipynb` (executado, com saídas) |
| Evidências | `ia/resultados/metricas.json`, CSVs e `ia/resultados/figuras/` |
| Aplicação integrada | `backend/src/server.js` (rota), `backend/src/ia/previsao.js`, `frontend/src/components/PrevisaoCard.jsx` |
| Apresentação | `docs/ia/roteiro_apresentacao.md` |
| Model card | `docs/ia/model_card.md` |

---

## 1. Problema

**Necessidade.** O Selo de Qualidade da Manga só é concedido se o lote passar **pelo menos 70% das leituras dentro da
faixa ideal em cada etapa** (pomar: 24–30 °C e 45–70% UR; câmara fria: 10–13 °C e 85–90% UR). Hoje o Manga Trace
mede isso **depois do fato**: o painel mostra a leitura atual e o percentual acumulado. Quando o gestor percebe que a
câmara passou de 13 °C, a fruta já está fora da condição ideal e o lote já está perdendo conformidade. Na câmara fria,
calor acelera o amadurecimento, frio excessivo causa dano por frio à manga, umidade baixa desidrata a fruta e umidade
alta favorece condensação e fungos.

**Quem se beneficia.** O gestor do lote — o produtor no pomar e o responsável pela câmara fria ou packing house — e,
indiretamente, o comprador, que recebe um selo mais confiável.

**Decisão apoiada.** *Agir agora ou não?* Com 20–30 min de antecedência dá tempo de fechar a porta, chamar a
manutenção do compressor, religar o umidificador, irrigar ou sombrear o pomar, ou mudar o lote de câmara.

**Por que IA.** As regras simples falham por razões concretas, medidas no teste (§10.2):

* "alertar quando estiver perto do limite" dispara a cada ciclo normal do compressor: **15 alarmes falsos por dia por
  sensor**, e o usuário passa a ignorar o aviso;
* "extrapolar a tendência" amplifica o ruído do DHT11: o erro dobra em relação a não prever nada e são **24 alarmes falsos
  por dia**.

O futuro da leitura depende de padrões que interagem: hora do dia (sol no pomar, expediente e degelo programado na
câmara), ciclo liga/desliga do termostato, etapa do lote e a relação entre temperatura e umidade. Aprender esses padrões
a partir do histórico é exatamente o que um modelo supervisionado faz. Além disso, o rótulo sai de graça: o próprio
valor medido 30 min depois é a resposta certa, então todo minuto coletado vira um exemplo de treino.

## 2. Objetivo

Prever a temperatura e a umidade 30 minutos à frente e transformar a previsão em um alerta útil no painel. Critérios
definidos para esta entrega:

| objetivo | critério de aceite | resultado (teste) |
|---|---|---|
| prever melhor que o baseline da prévia | MAE menor que a persistência nas duas variáveis | temperatura −45%, umidade −30% ✔ |
| avisar com tempo de agir | antecedência média ≥ 15 min | 19,8 min (temperatura) ✔ |
| não virar ruído | alarmes falsos menores que a regra de proximidade e alerta ativo em ≤ 20% do tempo | 4,4 contra 15,3 por dia; 8,1% do tempo ✔ |
| funcionar no produto | rodar dentro da API atual, sem serviço novo, e aparecer no painel | rota + cartão no painel ✔ |
| não inventar | recusar a previsão quando faltam dados | resposta `dados_insuficientes` ✔ |
| umidade da câmara fria | antecipar a maioria das saídas | **não atingido** (4 de 35) — limitação do sensor, §10.2 ✘ |

## 3. Arquitetura

```mermaid
flowchart LR
  subgraph Campo
    S[ESP32-C3 + DHT11<br/>leitura a cada 4 s]
  end
  subgraph Nuvem["API Node.js (Render) + PostgreSQL"]
    I[POST /api/v1/ingest] --> R[(readings)]
    L[(lotes<br/>etapa_atual)]
    P["GET /api/v1/devices/:id/previsao<br/>autenticação + controle de acesso"]
    R -- últimos 75 min --> P
    L -- etapa --> P
    P --> M["previsao.js<br/>preparação → 29 features → 2×100 árvores<br/>→ regra de alerta"]
    J[[modelo_previsao.json]] --> M
  end
  subgraph Painel["Painel React (PWA)"]
    C["Cartão 'Alerta antecipado (30 min)'<br/>agora → em 30 min, faixa, intervalo, ação"]
  end
  subgraph Treino["Treino offline (Python, ia/)"]
    D[leituras simuladas ou exportadas] --> T["treinar.py<br/>dataset → CV temporal → comparação →<br/>otimização → margem de alerta → teste"] --> J
  end
  S --> I
  M --> C
```

O mesmo fluxo, no formato do escopo:

```
Leituras do DHT11 (temperatura, umidade, horário) + etapa do lote
   ↓
Preparação: limites físicos → mediana por minuto → lacunas ≤ 5 min interpoladas
   ↓
29 features da última hora (níveis, variações, tendência, oscilação, distância aos limites, hora, etapa)
   ↓
Modelo: HistGradientBoosting prevê a variação de temperatura e de umidade em 30 min
   ↓
Resultado: valor previsto + intervalo de 90% + situação (normal / risco / fora da faixa) + ação sugerida
   ↓
Aplicação: cartão no painel do gestor, atualizado junto com o restante do dashboard
```

**Treino e inferência separados.** O treino roda em Python (offline, minutos) e gera um JSON com as árvores. A
inferência roda dentro da API Node.js já existente, percorrendo as árvores em JavaScript puro: nenhuma dependência nova,
nenhum serviço Python para manter no Render e menos de 1 ms por previsão. Um teste automatizado garante que Python e
Node.js calculam as mesmas features e as mesmas previsões (§8.3).

## 4. Dados utilizados

### 4.1 Origem

| fonte | conteúdo | uso |
|---|---|---|
| tabela `readings` (PostgreSQL) | `device_id, sequence, timestamp, temperature_c, humidity_percent, luminosity_lux` enviados pela ESP32-C3 a cada 4 s | série temporal de entrada (produção e retreino) |
| tabela `lotes` | `etapa_atual` (`pomar`/`estoque`) do lote ativo do dispositivo | escolhe as faixas ideais e entra como feature |
| faixas do Selo (`backend/src/server.js`) | limites de temperatura e umidade por etapa | features de distância ao limite e regra de alerta |
| `ia/simulador.py` | 18 dias simulados no mesmo formato | treino e avaliação desta versão |

**Por que dados simulados.** A única coleta física documentada (prévia, `docs/ia/baseline_previa.md`) tem 100 leituras
em ~8 minutos, numa janela estável e sem nenhuma saída de faixa. Com ela não há o que aprender nem como medir um alerta.
O simulador gera dados com a física e as falhas que interessam, e o mesmo pipeline aceita leituras reais.

### 4.2 O que o simulador reproduz

| ambiente | comportamentos |
|---|---|
| Pomar (semiárido) | ciclo diário de temperatura e umidade, ruído autocorrelacionado, nuvens, chuva (queda de temperatura, umidade sobe), ondas de calor de 2 dias |
| Câmara fria | termostato com histerese (liga em 12,3 °C, desliga em 10,7 °C), degelo às 00/06/12/18 h por 15 min, aberturas de porta no expediente, porta esquecida aberta, falha e degradação do compressor, falha do umidificador, quedas de energia |
| Sensor DHT11 | atraso de ~30 s, offset de calibração, ruído, resolução de 0,1 °C e 1% UR, picos espúrios, 1,5% de leituras perdidas, quedas de Wi-Fi |

Volume: **762.145 leituras**, 2 dispositivos (`sim-pomar-01`, `sim-camara-01`), 01/11 a 19/11/2026 → **50.734 amostras**
de 1 minuto. Só 0,18% dos minutos ficaram sem leitura.

### 4.3 Atributos usados e descartados

| atributo | decisão | motivo |
|---|---|---|
| `timestamp` | usado | ordena a série e gera a hora local (UTC−3) |
| `temperature_c`, `humidity_percent` | usados | sinais previstos e base das features |
| `etapa_atual` do lote | usado | faixas e dinâmica diferentes por etapa |
| `device_id` | usado só para separar as séries | não entra no modelo: o modelo não deve decorar o aparelho |
| `luminosity_lux` | descartado | o LDR não é calibrado (`docs/api.md`) e não está em todas as placas; luz não é o foco do alerta |
| `sequence`, `received_at` | descartados | controle de envio, sem relação física com o futuro |
| `evento` (simulado) | só na análise de erros | rótulo do cenário; não existe em produção, nunca entra no modelo |

### 4.4 Tratamentos e limitações dos dados

Tratamentos em §7. Limitações: dados simulados (a física é plausível, mas não medida); apenas um sensor por ambiente;
18 dias cobrem poucos eventos raros (2 falhas de compressor e 2 portas esquecidas no teste); as faixas do pomar são
provisórias no protótipo; o DHT11 tem exatidão de ±2 °C e ±5% UR, o que limita principalmente a umidade da câmara.

## 5. Tecnologia escolhida

| camada | tecnologia | papel |
|---|---|---|
| Treino | Python 3.11+, pandas, NumPy | preparação, features, dataset |
| | scikit-learn: `HistGradientBoostingRegressor`, `Ridge`, `RandomForestRegressor`, `MLPRegressor`, `Pipeline`, `StandardScaler`, `RandomizedSearchCV`, `permutation_importance` | modelos, validação, otimização, importância |
| | matplotlib, Jupyter (`nbclient`) | figuras e notebook executado |
| Produção | Node.js 22 (sem dependências novas) | features e percurso das árvores em `backend/src/ia/previsao.js` |
| | PostgreSQL | janela de 75 min e etapa do lote |
| | React + Vite (PWA) | cartão de previsão no painel |
| Testes | `node:test` | paridade Python × Node.js, rota, casos de dados insuficientes |

**Técnica:** aprendizado de máquina **supervisionado (regressão)**, com feature engineering temporal, pipeline,
comparação de modelos, validação cruzada temporal, otimização de hiperparâmetros e tratamento do desbalanceamento por
ajuste de limiar.

## 6. Justificativa da abordagem

### 6.1 Por que regressão da variação (Δ) e não classificação direta

* **O número é útil por si.** O painel mostra "12,1 °C agora → 13,4 °C em 30 min", com intervalo. Um classificador
  diria só "risco: sim/não".
* **O alerta fica explícito e ajustável.** A regra `previsto > limite − margem` é auditável, e a margem de cada etapa
  é calibrada sem retreinar o modelo (§9.5).
* **Usa toda a informação.** Saídas de faixa são 5–10% das amostras. A regressão aprende com todos os minutos (inclusive
  os "quase"), enquanto um classificador aprenderia quase só com os poucos positivos.
* **Prever Δ em vez do nível** deixa um único modelo servir ao pomar (~27 °C) e à câmara (~11 °C): árvores não
  extrapolam níveis fora do treino, mas variações são parecidas entre etapas.

### 6.2 Por que gradient boosting de árvores

Relações não lineares e com interação (o mesmo 12 °C significa "vai esfriar" se o compressor acabou de ligar e "vai
esquentar" se é hora do degelo); dados tabulares de tamanho médio (dezenas de milhares de linhas); não exige
normalização; treina em segundos; e o modelo final pode ser exportado como árvores simples (comparações `x ≤ limiar`)
e executado em qualquer linguagem.

### 6.3 Alternativas consideradas

| alternativa | situação | por que não foi a escolhida |
|---|---|---|
| Persistência ("daqui a 30 min = agora") | testada (baseline da prévia) | nunca antecipa nada; erro 45% maior |
| Tendência linear extrapolada | testada | amplifica ruído do sensor; erro o dobro da persistência; 24 alarmes falsos/dia |
| Ridge (linear) | testada | não captura ciclo do compressor nem horário do degelo (subajuste) |
| Random Forest | testada | erro um pouco menor no teste, mas ~80× maior e 3× mais lenta (§9.3) |
| Rede neural MLP | testada | a mais instável entre folds; precisa de mais dados |
| LSTM / deep learning | considerada | dados e eventos raros insuficientes; treino caro; difícil de executar dentro da API Node.js; menos interpretável. O MLP já mostrou que redes não compensam com este volume |
| ARIMA / Prophet | considerada | um modelo por série e por regime; não usa etapa, hora e a outra variável juntas com facilidade; reage mal a mudanças bruscas (porta, falha) |
| Detecção de anomalias (não supervisionado) | considerada | aponta o que *já* está estranho; não sabe das faixas do Selo nem antecipa |
| Classificação direta "sai da faixa em 30 min?" | considerada | ver §6.1; perde o valor previsto e exige retreino para mudar o limiar |
| LLM | descartada | não é ferramenta para previsão numérica de séries; custo e latência por consulta. O projeto já usa LLM onde ela faz sentido (chat de agronomia) |

### 6.4 Limitações da escolha

Aprende apenas o que está nos dados: eventos humanos sem sinal prévio (porta) não são antecipáveis; não extrapola
situações nunca vistas (um equipamento diferente pede retreino); depende da etapa correta do lote; previsões de árvores
são em degraus (não importa para o alerta, mas o valor muda "aos saltos").

## 7. Preparação

Implementada uma única vez em Python (`ia/comum.py`) e espelhada em JavaScript (`backend/src/ia/previsao.js`).

### 7.1 Limpeza
Descarte de leituras ausentes e fisicamente impossíveis (temperatura fora de −10…60 °C, umidade fora de 5…100%).

### 7.2 Reamostragem por minuto com mediana
O DHT11 lê a cada 4 s (~15 leituras por minuto). A mediana por minuto remove picos isolados sem atrasar a série, ao
contrário de uma média móvel.

### 7.3 Dados ausentes
Os minutos sem leitura são criados explicitamente. Lacunas de **até 5 min** com valor dos dois lados são interpoladas
linearmente (quedas curtas de Wi-Fi). Lacunas maiores ficam vazias: a janela que as contém não gera previsão e a API
responde `dados_insuficientes`. No treino, só entram amostras cujo minuto atual e o minuto alvo foram **observados**
(não interpolados), para que o modelo não aprenda com valores inventados.

### 7.4 Feature engineering (Camada 2 · C)

Para cada minuto *t*, 29 features usando **apenas** *t−60 … t* (nada do futuro):

| grupo | features (`t_` temperatura, `u_` umidade) | derivada de | por que ajuda |
|---|---|---|---|
| nível | `atual` | leitura do minuto | ponto de partida |
| variação | `d5, d15, d30, d60` | atual − valor *k* min atrás | velocidade de aquecimento ou secagem (falha de compressor, sol da manhã) |
| tendência | `inclinacao15` | reta de mínimos quadrados nos últimos 15 min | direção recente, menos sensível a ruído que `d5` |
| contexto | `media15_rel, media60_rel` | média da janela − atual | se está acima ou abaixo do "normal" recente (onde está no ciclo do termostato) |
| oscilação | `dp15, dp60, amp60` | desvio-padrão e amplitude | câmara estável × porta abrindo × compressor ciclando |
| regra de negócio | `margem_sup, margem_inf` | limite da etapa − atual | distância até perder conformidade; põe pomar e câmara na mesma escala |
| tempo | `hora_sin, hora_cos` | hora local (UTC−3), codificação cíclica | sol no pomar, degelo e expediente na câmara; 23h fica perto de 0h |
| etapa | `etapa_estoque` | lote (0 = pomar, 1 = câmara) | dinâmicas e faixas diferentes |

As features de temperatura entram também no modelo de umidade e vice-versa (na câmara, a umidade cai quando o
compressor liga). O impacto medido está em §9.3.1 e a importância de cada uma em §10.6.

### 7.5 Variável-alvo
`alvo = valor(t + 30 min) − valor(t)`, para temperatura e umidade. O valor previsto é `atual + Δ previsto`.

### 7.6 Normalização e encoding
Árvores não precisam de normalização. Para Ridge e MLP, `StandardScaler` dentro de um `Pipeline` (ajustado só nos dados
de treino de cada fold). A etapa vira 0/1 e a hora vira seno/cosseno. As features são arredondadas em 1e−9 nas duas
linguagens, para que diferenças de ponto flutuante entre Python e JavaScript não mudem o lado de uma divisão da árvore.

### 7.7 Divisão treino/teste
**Temporal, nunca aleatória** (embaralhar deixaria minutos vizinhos — quase idênticos — em treino e teste, inflando o
resultado):

* **desenvolvimento:** primeiros 2/3 (11,9 dias, 33.930 amostras), usado para validação cruzada, comparação,
  otimização e escolha da margem de alerta;
* **teste:** último 1/3 (6 dias, 16.744 amostras), usado **uma única vez** no fim;
* amostras do desenvolvimento cujo alvo cairia no período de teste são descartadas (sem vazamento na fronteira).

## 8. Implementação

### 8.1 Pipeline (Camada 2 · D)

```
leituras brutas (CSV/banco)
   ↓  preparar_serie        limites físicos → mediana/minuto → lacunas ≤ 5 min
   ↓  calcular_features     29 features da última hora
   ↓  montar_dataset        alvo Δ30, filtro de amostras válidas, evento (só análise)
   ↓  dividir               desenvolvimento | teste (temporal)
   ↓  validar_cruzado       5 folds temporais × 6 candidatos
   ↓  RandomizedSearchCV    hiperparâmetros do HistGradientBoosting (mesmos folds)
   ↓  ajustar_margem        margem de alerta por etapa (previsões fora da amostra)
   ↓  avaliação no teste    regressão, alertas, episódios, intervalos, erros por evento
   ↓  retreino com tudo     modelo de produção
   ↓  exportar              modelo_previsao.json + vetores_referencia.json
   ↓  previsao.js (API)     mesma preparação e features → árvores → regra de alerta → painel
```

`python ia/treinar.py` executa tudo de ponta a ponta (~7 min) e grava métricas, figuras e o modelo. Benefícios para o
projeto: **reprodutível** (sementes fixas; qualquer pessoa da equipe obtém os mesmos números); **sem vazamento** (a
padronização do Ridge/MLP fica dentro do `Pipeline` do scikit-learn e é ajustada em cada fold; a margem é escolhida só com
dados do desenvolvimento); **trocar dados reais por simulados é um parâmetro** (`--dados`); e **o que é avaliado é o que
vai para produção** (a mesma preparação existe nas duas linguagens e é testada).

### 8.2 Arquivos

| arquivo | conteúdo |
|---|---|
| `ia/comum.py` | constantes, preparação, features, montagem do dataset |
| `ia/simulador.py` | gerador de dados |
| `ia/treinar.py` | pipeline completo, figuras, exportação |
| `ia/gerar_notebook.py` → `ia/notebook_alerta_antecipado.ipynb` | notebook de evidências executado |
| `ia/exportar_leituras.py` | baixa leituras reais da API para retreino |
| `ia/demo_replay.py` | gera um cenário inédito (falha de compressor, umidificador ou normal) e o envia à API local como se fosse a ESP32 |
| `backend/src/ia/modelo_previsao.json` | modelo exportado (2 × 100 árvores, faixas, margens, intervalos, métricas, origem dos dados) |
| `backend/src/ia/previsao.js` | preparação, features, inferência, regra de alerta e mensagem |
| `backend/src/ia/previsao.test.js` | 8 testes (paridade, dados insuficientes, etapa inferida, rota 401/403/200) |
| `backend/src/server.js` | rota `GET /api/v1/devices/{id}/previsao` |
| `frontend/src/components/PrevisaoCard.jsx`, `hooks/useDashboard.js` | cartão no painel |

### 8.3 Exportação e paridade Python × Node.js
O treino exporta, para cada árvore, os vetores `feature`, `limiar`, `esquerda`, `direita` e `valor`, mais a predição
base. O `previsao.js` percorre as árvores (`x[f] <= limiar ? esquerda : direita`) e soma as folhas. Antes de gravar, o
treino confere que o JSON reproduz o scikit-learn (diferença < 1e−9). O `vetores_referencia.json` guarda 150 vetores de
features e 3 janelas brutas de leituras (incluindo uma com lacuna interpolada) com as previsões esperadas; o teste do
backend recalcula tudo em JavaScript e exige a mesma resposta.

### 8.4 Entrada → processamento → resultado
* **Entrada:** `GET /api/v1/devices/esp32c3-01/previsao` com o token do gestor. A rota confere o acesso ao dispositivo
  (bloqueio `IDOR_DEVICE` como as demais rotas), busca os últimos 75 min de leituras e a etapa do lote ativo.
* **Processamento:** `gerarPrevisao` prepara a série, calcula as 29 features, soma as árvores dos dois modelos e aplica
  a regra de alerta da etapa.
* **Resultado:** JSON com valor atual e previsto, intervalo de 90%, faixa, situação, ação sugerida e versão do modelo
  (exemplo completo em `docs/api.md`).

## 9. Avaliação

**Como sabemos que funciona de maneira aceitável?** Comparando, em 6 dias que o modelo nunca viu, com o que o sistema
faria sem IA (persistência e regras simples), em duas escalas: o erro do número previsto e o comportamento do alerta
por episódio real de saída de faixa — que é o que o usuário sente. Os critérios de aceite estão em §2.

### 9.1 Métricas e por quê

| métrica | mede | por que esta |
|---|---|---|
| MAE do Δ (°C, pontos de UR) | erro médio do número previsto | mesma unidade da leitura; robusta a outliers; é a métrica do baseline da prévia |
| RMSE | penaliza erros grandes | complementar, para ver eventos extremos |
| recall, precisão, **F2** do alerta | por minuto: dentro agora e fora em 30 min | classe rara: acurácia engana (§9.5). F2 dá peso 2 ao recall: perder uma excursão custa mais que um alarme falso |
| episódios antecipados, antecedência, alarmes falsos/dia, % do tempo em alerta | por episódio (≥ 5 min fora após ≥ 30 min dentro) | é como o usuário percebe o alerta |
| cobertura do intervalo de 90% | % de casos em que o real caiu no intervalo | confiança que o painel mostra |

### 9.2 Validação cruzada temporal (Camada 2 · F)

**Por quê.** Uma única divisão depende de quais dias caíram no teste (um dia com falha de compressor muda tudo). A
validação cruzada mede o desempenho em vários períodos e mostra se o modelo é **estável**.

**Estratégia.** O desenvolvimento é dividido em 6 blocos consecutivos (~2 dias cada). O fold *k* treina nos blocos
anteriores e valida no bloco *k* — **janela expansível**, sempre treinando no passado e prevendo o futuro, como na
produção. Amostras de treino cujo alvo invade o bloco de validação são descartadas (intervalo de 30 min). Os mesmos 5
folds servem para comparar modelos, medir o impacto das features, otimizar e escolher a margem.

**Resultados por fold** (MAE do Δ temperatura, °C):

| modelo | fold 1 | fold 2 | fold 3 | fold 4 | fold 5 | média ± desvio |
|---|---:|---:|---:|---:|---:|---:|
| Persistência | 0,790 | 0,722 | 0,770 | 0,706 | 0,714 | 0,740 ± 0,033 |
| Ridge | 0,645 | 0,633 | 0,620 | 0,564 | 0,556 | 0,604 ± 0,037 |
| HistGradientBoosting (padrão) | 0,489 | **0,651** | 0,469 | 0,382 | 0,382 | 0,475 ± 0,099 |
| Random Forest | 0,475 | 0,513 | 0,435 | 0,378 | 0,383 | 0,437 ± 0,052 |
| Rede neural (MLP) | 0,729 | **1,194** | 0,690 | 0,477 | 0,502 | 0,718 ± 0,258 |
| **HistGradientBoosting (otimizado)** | 0,492 | 0,484 | 0,465 | 0,404 | 0,397 | **0,448 ± 0,040** |

![Erro por fold e curva de aprendizado](../../ia/resultados/figuras/04_folds_curva_aprendizado.png)

**Conclusão sobre estabilidade.** O fold 2 valida nos dias da primeira onda de calor no pomar e da primeira falha do
umidificador, situações que o modelo ainda não tinha visto com só 4 dias de treino: o HGB padrão e, principalmente, o
MLP pioram muito nele. O HGB otimizado
mantém o erro entre 0,40 e 0,49 em todos os folds (desvio 2,5× menor). O erro cai à medida que o treino acumula dias
(curva de aprendizado): **mais dados reais devem melhorar o modelo**. Para a umidade o padrão é o mesmo: HGB padrão
1,92 ± 0,37 → otimizado 1,78 ± 0,13; MLP 3,21 ± 1,65.

### 9.3 Comparação de modelos (Camada 2 · E)

**Modelos avaliados:** persistência, tendência linear, Ridge, HistGradientBoosting, Random Forest e MLP (64-32), todos
com as mesmas features, folds e regra de alerta.

| modelo | MAE CV temp. (°C) | MAE CV umid. (pp) | MAE teste temp. | MAE teste umid. | treino por fold | nós / parâmetros | µs por previsão* |
|---|---:|---:|---:|---:|---:|---:|---:|
| Persistência | 0,740 ± 0,033 | 2,31 ± 0,13 | 0,738 | 2,24 | — | — | — |
| Tendência linear | 1,511 ± 0,070 | 4,89 ± 0,37 | 1,472 | 4,64 | — | — | — |
| Ridge | 0,604 ± 0,037 | 2,09 ± 0,09 | 0,598 | 1,94 | 0,02 s | 30 coef. | 0,2 |
| HistGradientBoosting (padrão) | 0,475 ± 0,099 | 1,92 ± 0,37 | 0,395 | 1,53 | 0,5 s | 6.100 nós | 1,5 |
| **HistGradientBoosting (otimizado)** | **0,448 ± 0,040** | **1,78 ± 0,13** | 0,409 | 1,57 | 0,5 s | 6.100 nós | 1,5 |
| Random Forest (150 árvores) | 0,437 ± 0,052 | 1,82 ± 0,31 | **0,386** | **1,47** | 2,2 s | **505.080 nós** | 4,6 |
| Rede neural MLP | 0,718 ± 0,258 | 3,21 ± 1,65 | 0,536 | 2,03 | 9,0 s | 4.033 pesos | 5,5 |

\* tempo médio de previsão em lote no scikit-learn, por amostra; nós e pesos por variável prevista.

![Comparação de modelos](../../ia/resultados/figuras/03_comparacao_modelos.png)

**Critérios e escolha.**

| critério | leitura |
|---|---|
| Desempenho | árvores (HGB e RF) são as melhores. No teste a RF erra 0,02 °C a menos, diferença menor que a variação entre folds (desvio 0,04–0,10): com 6 dias de teste, as três árvores são equivalentes |
| Estabilidade | **HGB otimizado** tem o menor desvio entre folds entre os modelos de árvore; MLP é muito instável |
| Interpretabilidade | Ridge é a mais transparente, mas erra 46% mais. HGB tem importância por permutação (§10.6) e a regra de alerta é explícita |
| Custo | HGB treina em 0,5 s por fold; RF 4× mais; MLP 17× mais |
| Complexidade | RF precisa de ~83× mais nós: o JSON passaria de ~330 KB para mais de 20 MB, carregado na memória da API no Render |
| Aplicabilidade | HGB exporta para árvores pequenas e roda dentro da API Node.js atual, sem serviço novo |

**Escolha: HistGradientBoosting otimizado.** Não é o de menor erro isolado no teste; é o que equilibra erro no nível das
árvores, maior estabilidade, custo baixo e encaixe no produto. A RF fica documentada como alternativa se o tamanho
deixar de ser restrição.

#### 9.3.1 Impacto da engenharia de features (Camada 2 · C)

Mesmos modelos, mesmos folds, só trocando as features: **brutas** (`t_atual, u_atual, hora_sin, hora_cos,
etapa_estoque`) × **engenheiradas** (29).

| alvo | modelo | MAE brutas | MAE engenheiradas | variação | recall do alerta* brutas → eng. | precisão* brutas → eng. |
|---|---|---:|---:|---:|---:|---:|
| temperatura | Ridge | 0,705 | 0,604 | −14% | 0,04 → 0,12 | 0,31 → 0,35 |
| temperatura | HGB | 0,504 | 0,475 | −6% | 0,24 → 0,26 | 0,38 → 0,39 |
| umidade | Ridge | 2,359 | 2,093 | −11% | 0,07 → 0,14 | 0,10 → 0,17 |
| umidade | HGB | 2,237 | 1,922 | −14% | 0,23 → 0,28 | 0,35 → 0,43 |

\* alerta com margem 0, previsões fora da amostra.

As features melhoram todos os casos. O ganho é maior no modelo linear (que não consegue criar interações sozinho) e na
umidade (onde variação recente e oscilação dizem se o compressor está ciclando). Não são colunas a mais por volume: cada
grupo responde a uma pergunta física (§7.4).

### 9.4 Otimização (Camada 2 · G)

**Finalidade.** O HGB padrão sobreajustava (MAE de treino 0,18 contra 0,47 na validação) e era instável no fold 2.
O objetivo era **reduzir o erro e a variação entre períodos**, não só ganhar decimais.

**Estratégia.** `RandomizedSearchCV` com 20 combinações × os mesmos 5 folds temporais, métrica MAE. Busca aleatória
porque o espaço tem 864 combinações e poucos parâmetros importam muito.

| parâmetro | valores avaliados | escolhido |
|---|---|---|
| `learning_rate` | 0,03 · 0,05 · 0,1 · 0,2 | 0,03 |
| `max_iter` (árvores) | 100 · 200 · 300 | 100 |
| `max_leaf_nodes` | 15 · 31 · 63 | 31 |
| `min_samples_leaf` | 20 · 50 · 100 · 200 | 100 |
| `l2_regularization` | 0 · 0,1 · 1 | 0,1 |
| `max_features` | 0,5 · 1,0 | 1,0 |

Ridge: `alpha` por grade (0,01 · 0,1 · 1 · 10 · 100) → 100, no limite da grade, com ganho desprezível (0,604 → 0,603):
o modelo linear está limitado pela forma, não pela regularização.

| | MAE CV antes | MAE CV depois | desvio antes → depois | MAE treino antes → depois |
|---|---:|---:|---:|---:|
| temperatura | 0,475 | **0,448 (−5,5%)** | 0,099 → **0,040** | 0,18 → 0,30 |
| umidade | 1,922 | **1,782 (−7,3%)** | 0,370 → **0,128** | 0,74 → 1,16 |

**Impacto real.** Aprendizado mais lento e folhas com pelo menos 100 amostras regularizam o modelo: a distância entre
treino e validação caiu pela metade e o desvio entre folds caiu 2,5–2,9×. **No teste**, porém, o modelo padrão ficou
ligeiramente melhor (0,395 × 0,409 °C; 1,53 × 1,57 pp). Registramos isso com honestidade: a diferença está dentro da
variação entre folds, e a escolha foi feita antes de olhar o teste, com base no desenvolvimento, preferindo o modelo que
erra de modo mais previsível em períodos diferentes. O tamanho do modelo não mudou (100 árvores de 31 folhas).

### 9.5 Dados desbalanceados (Camada 2 · H)

**Distribuição original.** Para o alerta, a pergunta é: *está dentro da faixa agora e estará fora em 30 min?*
(amostras do desenvolvimento que estão dentro da faixa no instante atual):

| variável | positivos | negativos | % positivos | pomar | câmara | acurácia de "nunca alertar" |
|---|---:|---:|---:|---:|---:|---:|
| temperatura | 1.574 | 26.112 | 5,7% | 8,0% | 3,9% | 94,3% |
| umidade | 2.776 | 24.160 | 10,3% | 6,2% | 14,1% | 89,7% |

![Distribuição das classes](../../ia/resultados/figuras/02_distribuicao_classes.png)

**Impacto.** (1) A acurácia é inútil: não alertar nunca acerta 94%. (2) Um regressor treinado para errar pouco na média
prevê o comportamento típico, e as excursões raras ficam subestimadas: com o limiar natural (alertar se `previsto` sair
da faixa), o modelo **perde 4 de cada 5 saídas** de temperatura (recall 0,19).

**Estratégia: ajuste do limiar (margem), não reamostragem.** O alerta dispara quando o previsto passa de
`limite − margem`. A margem de cada etapa e variável é escolhida nas previsões **fora da amostra** do desenvolvimento,
maximizando F2, com a restrição de o alerta ficar ativo no máximo em **20% do tempo** em que o valor está dentro da
faixa (acima disso o aviso vira ruído). As alternativas simples receberam exatamente o mesmo ajuste.

Por que não balancear para 50/50 (oversampling, SMOTE, undersampling): o alvo é contínuo (as "classes" só existem
depois do limiar); duplicar ou sintetizar janelas de série temporal cria exemplos com features incoerentes e vizinhos
quase idênticos (vazamento entre folds); e deslocaria todas as previsões, distorcendo o número que o painel mostra. O
ajuste de limiar mantém o regressor calibrado, deixa a troca entre recall e alarmes falsos explícita e permite margens
diferentes por etapa — a câmara precisa de margem maior porque a temperatura muda mais rápido lá.

![Ajuste da margem](../../ia/resultados/figuras/05_ajuste_margem.png)

**Antes e depois (teste):**

| | margem | recall | precisão | F2 | tempo em alerta |
|---|---|---:|---:|---:|---:|
| temperatura — antes (limiar natural) | 0 | 0,19 | 0,70 | 0,22 | 1,5% |
| **temperatura — depois** | pomar 0,4 °C · câmara 0,7 °C | **0,57** | 0,38 | **0,52** | 8,1% |
| umidade — antes | 0 | 0,12 | 0,50 | 0,14 | 2,5% |
| **umidade — depois** | pomar 3 pp · câmara 0 | **0,27** | 0,28 | **0,27** | 10,2% |

O recall triplicou na temperatura e mais que dobrou na umidade, com o alerta ativo em menos de 11% do tempo. A queda de
precisão é o preço aceito: um alarme falso custa uma olhada no painel, uma excursão perdida custa conformidade.

### 9.6 Sobreajuste e subajuste (Camada 2 · A)

| modelo | MAE treino | MAE validação | diagnóstico |
|---|---:|---:|---|
| Ridge (temperatura) | 0,568 | 0,604 | treino e validação próximos e altos → **subajuste** (o modelo linear não representa o problema) |
| HGB padrão | 0,179 | 0,475 | treino muito menor → **sobreajuste**, e instabilidade no fold 2 |
| Random Forest | 0,157 | 0,437 | sobreajuste típico de árvores profundas, compensado pela média de 150 árvores |
| MLP | 0,189 | 0,718 | **sobreajuste forte** e instável |
| HGB otimizado | 0,299 | 0,448 | distância reduzida pela metade; validação melhor e estável |

A curva por fold (§9.2) mostra o erro de validação caindo com mais dias de treino: ainda há ganho com mais dados, sinal
de que o modelo não chegou ao seu limite.

## 10. Resultados

### 10.1 Erro do número previsto (teste, 6 dias)

| | Δ temperatura MAE (°C) | pomar | câmara | Δ umidade MAE (pp) | pomar | câmara |
|---|---:|---:|---:|---:|---:|---:|
| Persistência | 0,738 | 0,491 | 0,989 | 2,240 | 1,950 | 2,535 |
| Tendência linear | 1,472 | 0,884 | 2,071 | 4,644 | 3,718 | 5,587 |
| Ridge | 0,598 | 0,449 | 0,751 | 1,937 | 1,887 | 1,988 |
| **Modelo (HGB otimizado)** | **0,409 (−45%)** | 0,363 | 0,456 | **1,566 (−30%)** | 1,746 | 1,383 |

**Interpretação.** O ganho é maior na câmara (−54% na temperatura): lá o comportamento é dominado por regras que o
modelo aprende (histerese do termostato, degelo em horário fixo). No pomar, o ciclo diário já é suave e a persistência
erra menos. Na umidade, o erro do modelo (1,6 pp) fica abaixo da exatidão do próprio DHT11 (±5%).

**Intervalo de 90%** (quantis 5–95% dos resíduos fora da amostra, por etapa): cobertura no teste de 93,4% / 91,3%
(temperatura pomar/câmara) e 94,8% / 90,7% (umidade) — confiável, ligeiramente conservador.

### 10.2 Alertas por episódio

Episódio = valor fora da faixa por ≥ 5 min depois de ≥ 30 min dentro. Antecipado = houve alerta nos 30 min anteriores.

| temperatura | antecipados | antecedência média | alarmes falsos / dia / sensor | tempo em alerta |
|---|---:|---:|---:|---:|
| Regra atual (só avisa depois) | 0 de 18 | — | 0 | — |
| Proximidade do limite (persistência + margem) | 18 de 18 | 17,4 min | 15,3 | 15,1% |
| Tendência linear + margem | 18 de 18 | 19,5 min | 23,9 | 28,4% |
| **Modelo** | **13 de 18 (72%)** | **19,8 min** | **4,4** | **8,1%** |

* Pomar: 7 de 7 antecipados (20 min antes). Câmara: 6 de 11 — **2 de 2 falhas de compressor** antecipadas; perdidos:
  1 abertura de porta, 2 portas esquecidas e 2 de 4 degelos.
* As regras "acertam tudo" porque ficam ligadas quase o tempo todo: a proximidade alerta 3,5× mais vezes por dia; a
  tendência fica ligada em 28% do tempo. Na prática, um aviso que toca 15–24 vezes por dia é ignorado. O modelo troca 5
  episódios difíceis (porta, degelo de curta duração) por 71% menos alarmes falsos e metade do tempo em alerta.

| umidade | antecipados | antecedência | alarmes falsos/dia | tempo em alerta |
|---|---:|---:|---:|---:|
| Proximidade do limite | 5 de 40 | 24,2 min | 3,3 | 5,5% |
| Tendência linear + margem | 40 de 40 | 22,8 min | 20,8 | 30,0% |
| **Modelo** | **9 de 40** (pomar 5 de 5; câmara 4 de 35) | 21,3 min | 6,9 | 10,2% |

**Umidade na câmara: o objetivo não foi atingido, e o motivo é o sensor.** A faixa ideal (85–90%) tem a mesma largura
da exatidão do DHT11 (±5% UR) e a maioria dos 35 episódios são oscilações de 1–2 pontos no degelo e no ciclo do
compressor. Só a tendência "antecipa" todos — porque fica ligada 30% do tempo. Com este sensor, nenhum método resolve
sem virar ruído. Recomendação: SHT31/SHT35 (±1,5–2% UR) na câmara (§13).

### 10.3 Exemplos de uso

![Falha de compressor](../../ia/resultados/figuras/06a_exemplo_falha_compressor.png)

**Falha de compressor (câmara, 15/11):** o alerta (pontos vermelhos) começa por volta de 11h, com a temperatura ainda
em 12 °C, uns 40 min antes de ela passar de 13 °C. A linha laranja é a previsão desenhada no instante a que se refere
(t + 30).

![Umidificador](../../ia/resultados/figuras/06b_exemplo_umidificador.png)

**Falha do umidificador (câmara, 16/11) — exemplo de falha do alerta:** a umidade cai de 88% para 82% em ~10 min,
junto com o degelo das 6h, e o modelo não avisa antes. A margem de umidade da câmara ficou em 0 porque qualquer margem
positiva deixaria o alerta ligado em mais de 20% do tempo (figura 05): com a faixa de 5 pontos e o DHT11, não há folga.

![Pomar](../../ia/resultados/figuras/06c_exemplo_pomar.png)

**Pomar, dia de onda de calor (14/11):** alertas ~20 min antes de passar de 30 °C pela manhã. À noite aparece um
alarme falso típico: a temperatura volta a entrar na faixa logo abaixo de 30 °C e a regra, que não olha a direção,
ainda alerta por alguns minutos.

### 10.4 Análise de erros

![Erro por evento](../../ia/resultados/figuras/08_erro_por_evento.png)

| evento (temperatura) | amostras | MAE persistência | MAE modelo | leitura |
|---|---:|---:|---:|---|
| normal | 14.012 | 0,712 | **0,351** | aprendeu ciclo do termostato e curva diária |
| degelo programado | 255 | 1,056 | **0,530** | aprendeu o horário (00/06/12/18 h) |
| abertura de porta (rotina) | 48 | 0,923 | 0,563 | aprendeu o expediente |
| onda de calor | 884 | 0,483 | 0,363 | |
| falha de compressor | 290 | 1,275 | 1,181 | ganho pequeno: o início é súbito; depois da subida começar, o alerta funciona |
| nuvem | 290 | 0,837 | 0,842 | sem ganho: imprevisível pelos dados locais |
| chuva | 150 | 1,008 | 0,949 | idem; uma previsão do tempo ajudaria |
| porta esquecida aberta | 35 | 5,639 | 5,396 | **imprevisível**: ação humana, sem sinal prévio |

* **Maiores erros:** todos do mesmo episódio — porta da câmara esquecida aberta na manhã de 17/11. A temperatura subiu
  11 °C em 30 min e o modelo previa estabilidade: não havia nada na janela que indicasse que alguém deixaria a porta
  aberta. Nesses casos o sistema continua útil pela situação `fora_da_faixa`, que aparece assim que a leitura sai.
* **Por horário:** erro maior entre 9h e 12h (aquecimento da manhã no pomar e aberturas de porta no expediente) e menor
  de madrugada (0,21–0,26 °C).
* **Umidade:** padrão parecido; o erro é maior em chuva (6,6 pp) e porta esquecida (11,3 pp).

### 10.5 Horizonte de previsão

![Horizonte](../../ia/resultados/figuras/09_horizonte.png)

| horizonte | temperatura: persistência → modelo | ganho | umidade: persistência → modelo | ganho |
|---|---|---:|---|---:|
| 10 min | 0,410 → 0,231 | 44% | 1,256 → 0,931 | 26% |
| **30 min** | 0,738 → 0,409 | **45%** | 2,240 → 1,566 | **30%** |
| 60 min | 0,787 → 0,603 | 23% | 2,535 → 2,082 | 18% |

30 min mantém o ganho máximo e ainda dá tempo de agir; em 60 min o ganho cai à metade.

### 10.6 O que o modelo usa (importância por permutação)

![Importância](../../ia/resultados/figuras/07_importancia_features.png)

* **Temperatura:** `t_atual` (0,25), `hora_cos` (0,17), `t_margem_sup` (0,09), `etapa_estoque` (0,06). O nível em
  relação aos limites diz em que ponto do ciclo do termostato a câmara está (perto de 12,3 °C o compressor liga e vai
  esfriar; perto de 10,7 °C desliga e vai esquentar); a hora codifica sol, degelo e expediente.
* **Umidade:** `u_margem_inf` (0,36), `hora_cos` (0,31), `u_atual` e `t_atual` (0,13 cada). A temperatura ajuda a
  prever a umidade (relação física entre as duas).
* As features de variação têm importância individual menor (são correlacionadas entre si, então a permutação de uma
  é compensada pelas outras), mas juntas melhoram o erro e o recall (§9.3.1).

## 11. Integração com o sistema

```
Leituras da ESP32 já gravadas no PostgreSQL + etapa do lote
   ↓
IA na API: GET /api/v1/devices/{id}/previsao (previsao.js + modelo_previsao.json)
   ↓
Resultado: temperatura e umidade previstas para daqui a 30 min, intervalo, situação e ação
   ↓
Gestor vê o cartão "Alerta antecipado (30 min)" no painel e age antes de perder conformidade
```

* **Painel:** o cartão fica entre o resumo e a seção do Selo. Para cada variável mostra *agora → em 30 min*, uma régua
  com a faixa ideal, o intervalo de 90%, o valor atual (círculo) e o previsto (losango); um selo de situação com ícone e
  texto (não depende só de cor); a mensagem com a ação sugerida para a etapa; e, no rodapé, versão do modelo, origem dos
  dados de treino ("simulados") e MAE de teste. Atualiza junto com o restante do dashboard.
* **Segurança:** mesma autenticação e mesmo controle de acesso por dispositivo das outras rotas; operadores não veem o
  cartão (o painel é do gestor).
* **Robustez:** sem histórico suficiente, com lacuna longa ou com dado velho, a rota responde `dados_insuficientes` e o
  cartão explica o motivo, em vez de mostrar um número inventado. Falha na previsão não derruba o painel.
* **Implantação:** o JSON do modelo vai junto com o código do backend (o `Dockerfile` copia `backend/src`). Retreinar
  = rodar `treinar.py` e fazer deploy.
* **Demonstração:** com a API local, `python ia/demo_replay.py --cenario camara_compressor --velocidade 15` gera na hora
  uma falha de compressor **inédita** (semente nova, posicionada no horário real) e a envia como se fosse a ESP32.
  Teste feito em 06/12/2026, de madrugada, no navegador: o cartão mostrou "Sem risco previsto" enquanto a temperatura
  subia devagar e passou para **"Risco de sair da faixa"** com 12,5 °C, ainda dentro da faixa, com a mensagem "Verifique
  porta, degelo e compressor da câmara fria". Nessa falha lenta da madrugada, porém, o aviso só veio ~1h30 depois do
  início da falha. Em simulações da mesma demo em outros horários, o risco aparece de 10 a 25 min antes de a
  temperatura passar de 13 °C, às vezes alternando com "normal" (§12).

## 12. Limitações

* **Base simulada.** As métricas mostram que o pipeline funciona e que o modelo aprende dinâmicas plausíveis, não o
  desempenho no campo. O modelo exportado informa `"origem": "simulados"` e o painel exibe isso.
* **Pouco volume de eventos raros:** o simulador tem 4 falhas de compressor em 18 dias (2 no teste) e 4 portas
  esquecidas; as taxas por evento têm incerteza alta. Em falhas inéditas, em horários que o modelo não viu, a
  antecedência varia muito: numa falha lenta de madrugada, testada na demonstração ao vivo, o aviso só veio com 12,5 °C,
  ~1h30 depois do início da falha.
* **O alerta oscila:** a situação é recalculada a cada minuto, sem histerese, e pode alternar entre "normal" e "risco"
  quando a previsão fica perto de `limite − margem`. Também há alarmes falsos quando a leitura volta a entrar na faixa
  perto do limite (a regra não considera a direção).
* **Eventos humanos** (porta) não são antecipáveis por nenhum modelo baseado só no sensor.
* **Sensor:** a exatidão do DHT11 (±5% UR) impede um bom alerta de umidade na câmara (faixa de 5 pontos).
* **Etapa:** depende do lote estar cadastrado e com a colheita registrada; sem lote ativo, a etapa é inferida pela
  temperatura e pode errar na transição.
* **Faixas provisórias** no pomar: o alerta herda a incerteza desses limites.
* **Um sensor por ambiente** e um único tipo de câmara: outro equipamento ou outra região exigem retreino.
* **Necessidade de retreino** periódico (mudança de estação, de equipamento, de sensor).

## 13. Próximos passos

1. **Coletar ≥ 48 h de dados reais** (idealmente semanas, nas duas etapas), anotar eventos (porta, degelo, manutenção)
   e retreinar com `exportar_leituras.py` → `treinar.py --dados`. Comparar o modelo treinado com dados reais com este.
2. **Trocar o DHT11 por SHT31/SHT35** na câmara fria, para o alerta de umidade fazer sentido.
3. **Suprimir alertas no degelo programado** (horários conhecidos) e acrescentar um sensor de porta (reed switch,
   barato), que viraria a feature mais importante para os erros grandes.
4. **Estabilizar o alerta:** só entrar em "risco" depois de 2 previsões seguidas acima do limiar, manter o estado por
   10 min e não alertar quando a leitura está voltando para dentro da faixa. Medir o efeito com as mesmas métricas de
   episódio.
5. **Mais falhas no treino:** dados reais ou um simulador com eventos em horários aleatórios, para o modelo não depender
   da hora em que viu cada falha.
6. **Notificação push pelo PWA** quando a situação mudar para `risco`, com confirmação "vi / resolvido" — que também gera
   rótulos para avaliar o alerta no campo.
7. **Monitorar em produção:** gravar cada previsão e comparar com o valor real 30 min depois (MAE e cobertura móveis);
   retreinar quando o erro subir.
8. **Previsão do tempo** como feature no pomar (nuvens e chuva são hoje os maiores erros lá).
9. Avaliar a **Random Forest compactada** ou mais árvores no HGB se os dados reais mostrarem ganho.

---

**Reprodução:** `ia/README.md`. Todos os números deste documento estão em `ia/resultados/metricas.json` e no
notebook `ia/notebook_alerta_antecipado.ipynb`, gerados com semente fixa (2026).
