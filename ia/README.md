# IA — Alerta antecipado de saída da faixa ideal

Código da 2ª unidade (Inteligência Artificial). O modelo prevê a temperatura e a umidade **30 minutos à frente** e
avisa antes de a leitura sair da faixa ideal da etapa (pomar ou câmara fria).

Documentação: [`docs/ia/documentacao_tecnica_2a_unidade.md`](../docs/ia/documentacao_tecnica_2a_unidade.md) ·
[`docs/ia/model_card.md`](../docs/ia/model_card.md) · [`docs/ia/roteiro_apresentacao.md`](../docs/ia/roteiro_apresentacao.md)

## Arquivos

| arquivo | o que faz |
|---|---|
| `comum.py` | constantes, preparação da série e cálculo das 29 features (mesma lógica de `backend/src/ia/previsao.js`) |
| `simulador.py` | gera 18 dias de leituras simuladas (pomar + câmara fria, imperfeições do DHT11) |
| `treinar.py` | pipeline completo: dataset, divisão temporal, validação cruzada, comparação, otimização, limiar de alerta, avaliação, figuras e exportação do modelo |
| `exportar_leituras.py` | baixa leituras reais da API para retreinar com dados do sensor |
| `demo_replay.py` | gera um cenário simulado inédito e o envia para a API **local** como se fosse a ESP32 (demonstração ao vivo) |
| `gerar_notebook.py` | monta e executa `notebook_alerta_antecipado.ipynb` (evidências com tabelas, figuras e interpretação) |
| `resultados/` | `metricas.json`, CSVs e `figuras/` gerados pelo `treinar.py` |

O modelo de produção vai para `backend/src/ia/modelo_previsao.json` (lido pela API) junto com
`vetores_referencia.json` (usado pelo teste que garante que Python e Node.js dão o mesmo resultado).

## Como rodar

Requer Python 3.11+.

```powershell
cd ia
python -m venv .venv
.\.venv\Scripts\Activate.ps1          # Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt

python simulador.py                   # ~10 s  -> dados/leituras_simuladas.csv.gz
python treinar.py                     # ~7 min -> resultados/ e backend/src/ia/modelo_previsao.json
python treinar.py --rapido            # ~1 min, sem Random Forest/MLP e com busca menor (para testar)
python gerar_notebook.py              # ~8 min -> notebook_alerta_antecipado.ipynb executado
```

Depois de retreinar, rode os testes do backend (`cd backend; npm test`): o teste `previsao.test.js` confere a paridade
do modelo exportado.

## Retreinar com leituras reais

1. Deixe a ESP32 enviando por **pelo menos 48 h** (o ideal é uma semana ou mais, cobrindo as duas etapas do lote).
2. Exporte (o token é o JWT de um gestor; não o grave em arquivo):

   ```powershell
   $env:MANGA_TRACE_TOKEN = "<jwt>"
   python exportar_leituras.py --dispositivo esp32c3-01 --horas 168 --colheita "2026-12-10T14:00:00Z"
   ```

   O padrão de `--api` é a API do Render (`https://monitoramento-iot-api.onrender.com`). `--colheita` marca a partir de quando as leituras são da câmara fria (sem ela, use `--etapa pomar|estoque`).
3. Treine: `python treinar.py --dados dados/leituras_reais.csv`. O JSON exportado passa a dizer `"origem": "reais"` e o
   painel mostra isso no rodapé do cartão.

## Demonstração ao vivo

1. Suba a API local em modo memória: `cd backend; npm start` (sem `DATABASE_URL`). Precisa ser o modo memória: com
   PostgreSQL, a API ignora leituras com horário mais de 2 min à frente do relógio, e com `--velocidade` acima de 1
   a demonstração envia exatamente esse tipo de leitura.
2. Entre no painel (`http://localhost:3000`, conta `demo`) e, em **Gestão de lotes**, clique em **Colher** no
   LOTE-MNG-2026-05, para a etapa do dispositivo virar câmara fria.
3. Rode:

   ```powershell
   python demo_replay.py --cenario camara_compressor --velocidade 15
   ```

Cenários: `camara_compressor`, `camara_umidificador`, `camara_normal`. O script **gera na hora** um cenário inédito com
o simulador (semente nova, evento posicionado no horário real do relógio), envia 70 min de histórico terminando agora e
depois continua uma leitura a cada 4 s do cenário (`--velocidade 15` = 15 vezes mais rápido; o painel mostra horários
à frente do relógio). A antecedência do alerta depende da hora do dia: ensaie no mesmo horário da apresentação e fixe
a semente com `--seed`. Rode um cenário por vez com a API recém-iniciada. O script recusa endereços que não sejam
locais, para não misturar dados simulados com o banco real.
