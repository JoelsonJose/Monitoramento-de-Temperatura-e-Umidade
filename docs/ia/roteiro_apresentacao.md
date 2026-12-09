# Roteiro da apresentação — IA da 2ª unidade (≈ 12 min + perguntas)

Sequência pedida no escopo: **PROBLEMA → ESCOLHA TÉCNICA → IMPLEMENTAÇÃO → VALIDAÇÃO → RESULTADO → VALOR**.
Figuras em `ia/resultados/figuras/`. Números em `docs/ia/documentacao_tecnica_2a_unidade.md`.

---

## Bloco 1 — PROBLEMA (2 min)

### Slide 1 · "O selo descobre o problema tarde demais"
* Selo de Qualidade: ≥ 70% das leituras dentro da faixa **em cada etapa** (pomar 24–30 °C; câmara 10–13 °C, 85–90% UR).
* Hoje o sistema mede **depois**: quando o painel mostra 13,5 °C na câmara, a fruta já está fora da condição ideal.
* Quem sofre: o produtor e o responsável pela câmara fria, que só podem reagir.

> Fala: "A pergunta que o gestor faz não é *como está agora?*, é *preciso fazer alguma coisa antes que dê problema?*"

### Slide 2 · "Por que regras simples não resolvem"
* "Avisar quando estiver perto do limite" → **15 alarmes falsos por dia** (o compressor liga e desliga o tempo todo).
* "Extrapolar a tendência" → o ruído do DHT11 vira alarme: **24 por dia**, erro 2× maior que não prever nada.
* O futuro depende de hora do dia, ciclo do termostato, degelo programado, etapa → padrão a ser **aprendido** do histórico.
* E o rótulo é de graça: o valor medido 30 min depois é a resposta certa.

## Bloco 2 — ESCOLHA TÉCNICA (2 min)

### Slide 3 · "Aprendizado supervisionado: prever a variação em 30 min"
* Entrada: última hora de leituras + etapa do lote → 29 features. Saída: Δ temperatura e Δ umidade em 30 min.
* Regressão (não classificação): o painel mostra o número, e o limiar do alerta é ajustável sem retreinar.
* Algoritmo: **HistGradientBoosting** — relações não lineares, dados tabulares, treina em segundos, exporta como árvores.

### Slide 4 · "O que consideramos e por que não"
| | por que não |
|---|---|
| Regras (persistência, tendência) | testadas: perdem para o modelo |
| Random Forest | ~mesmo erro, 83× maior |
| MLP / LSTM | instável, precisa de mais dados, difícil de rodar na API |
| ARIMA / anomalias | não usam etapa e faixas; não antecipam |
| LLM | não serve para prever série numérica |

> Fala: "Escolhemos a técnica pelo problema, não pela mais sofisticada."

## Bloco 3 — IMPLEMENTAÇÃO (2,5 min)

### Slide 5 · "Dados" (honestidade logo no início)
* Coleta real da prévia: 100 leituras, 8 min, **nenhuma** saída de faixa → impossível treinar.
* Simulador físico: 18 dias, pomar + câmara (termostato, degelo, portas, falhas de compressor e umidificador) + defeitos
  do DHT11 (atraso, ruído, resolução, falhas de Wi-Fi). 762 mil leituras.
* Mesmo pipeline aceita os dados reais: `exportar_leituras.py` → `treinar.py --dados`.
* Figura: `01_preparacao.png`.

### Slide 6 · "Pipeline e features"
* Leituras → mediana por minuto → lacunas ≤ 5 min → 29 features (variação, tendência, oscilação, **distância ao limite**,
  hora cíclica, etapa) → modelo → regra de alerta.
* Divisão temporal: 12 dias para desenvolver, 6 dias finais para testar uma única vez.

### Slide 7 · "Arquitetura no produto"
* Diagrama de `documentacao_tecnica_2a_unidade.md` §3.
* Treino em Python → JSON com as árvores → executado **dentro da API Node.js** (sem serviço novo, < 1 ms).
* Teste automatizado garante que Python e Node.js dão a mesma previsão.

## Bloco 4 — VALIDAÇÃO (2,5 min)

### Slide 8 · "Comparação com validação cruzada temporal"
* 5 folds com janela expansível (sempre treina no passado). Figuras `03_comparacao_modelos.png` e
  `04_folds_curva_aprendizado.png`.
* Árvores vencem; MLP é o mais instável; Ridge subajusta.
* Otimização (busca aleatória): erro −5,5% e **variação entre folds 2,5× menor**. No teste o padrão ficou um pouco melhor
  — diferença dentro da variação; escolhemos pela estabilidade.

### Slide 9 · "A classe rara: só 6% das amostras viram saída de faixa"
* "Nunca alertar" acerta 94% → acurácia não serve.
* Limiar natural perde 4 de cada 5 saídas. Solução: **ajustar a margem** por etapa (F2, alerta ≤ 20% do tempo), sem
  balancear para 50/50.
* Recall 0,19 → 0,57; tempo em alerta 8%. Figura `05_ajuste_margem.png`.

## Bloco 5 — RESULTADO (2 min)

### Slide 10 · "O que mudou"
| temperatura (teste) | antecipados | antecedência | alarmes falsos/dia |
|---|---:|---:|---:|
| Hoje (só depois) | 0/18 | — | 0 |
| Regra "perto do limite" | 18/18 | 17 min | 15,3 |
| **Modelo** | **13/18** | **20 min** | **4,4** |
* Erro do número previsto: −45% (temperatura), −30% (umidade).
* Figura `06a_exemplo_falha_compressor.png`: alerta antes de 13 °C.

### Slide 11 · "Onde não funciona (e por quê)"
* Porta esquecida aberta: ação humana, sem sinal prévio (maior erro, figura `08_erro_por_evento.png`).
* Umidade da câmara: faixa de 5 pontos = exatidão do DHT11 → 4 de 35 episódios. Precisa de sensor melhor.
* Falhas inéditas em horários novos: só 4 falhas de compressor no treino; numa falha lenta de madrugada o aviso veio
  tarde. Por isso o próximo passo é coletar dados reais.

## Bloco 6 — VALOR PARA O PROJETO (1 min + demo)

### Slide 12 · "Do dado à decisão"
* Entrada (leituras + lote) → IA (previsão 30 min) → resultado (situação + ação) → **gestor age antes** de perder o selo.
* Próximos passos: ≥ 48 h de dados reais e retreino; SHT31 na câmara; sensor de porta; notificação push pelo PWA.

### Demonstração ao vivo (2–4 min, opcional)
1. API local em modo memória: `cd backend; npm start` (sem `DATABASE_URL`).
2. Painel em `http://localhost:3000`, conta `demo` (o login pede para configurar o autenticador).
3. Em **Gestão de lotes**, clicar em **Colher** no LOTE-MNG-2026-05 (a etapa passa a ser câmara fria).
4. `python ia/demo_replay.py --cenario camara_compressor --velocidade 15 --seed <semente do ensaio>`.
5. Mostrar o cartão "Alerta antecipado (30 min)" saindo de **Sem risco previsto** para **Risco de sair da faixa**, com
   a mensagem "Verifique porta, degelo e compressor da câmara fria", ainda com a temperatura dentro da faixa.
6. **Ensaiar no mesmo horário da apresentação.** A falha é inédita e posicionada no horário real; a antecedência varia
   com a hora (de dia, o risco costuma aparecer 10–25 min antes de 13 °C; numa falha lenta de madrugada, só perto de
   12,5 °C). Anotar a semente que funcionou no ensaio. Isso também é um bom ponto de fala: o modelo não é perfeito e
   sabemos onde ele erra.
7. Plano B: prints do cartão tirados no ensaio e a figura `06a`.

---

## Perguntas prováveis

* **"Os dados são simulados, então o resultado vale?"** Vale como prova do pipeline e da abordagem; o desempenho no
  campo só se mede com dados reais. O modelo declara `origem: simulados` e o painel mostra isso. O próximo passo é a
  coleta de ≥ 48 h e o retreino, já automatizados.
* **"Por que não usar a Random Forest, se errou menos no teste?"** 0,02 °C de diferença, menor que a variação entre
  folds; custa 83× mais memória e 3× mais tempo por previsão.
* **"Por que não deep learning?"** O MLP já foi o mais instável; LSTM pediria muito mais dados e um serviço Python à
  parte. Não há ganho que justifique.
* **"Como sabem que não há vazamento de dados?"** Divisão temporal, folds só com passado, intervalo de 30 min entre treino
  e validação, margem escolhida só no desenvolvimento, teste usado uma vez.
* **"E se o alerta errar?"** É apoio à decisão: a situação `fora_da_faixa` continua aparecendo na hora, e o intervalo de
  90% mostra a incerteza.
