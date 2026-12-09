# Guia de Avaliação para o Professor — Entrega 2ª Unidade (IA)

Este guia reúne o passo a passo para avaliar a entrega de **Inteligência Artificial (2ª Unidade)** do projeto **Manga Trace** (*Alerta antecipado de saída da faixa ideal — 30 min à frente*), sem necessidade de apresentação presencial.

---

## 1. Onde encontrar cada entregável

| Entregável exigido | Arquivo / Local |
|---|---|
| Documentação técnica completa (Camadas 1 e 2 + 13 tópicos) | [`docs/ia/documentacao_tecnica_2a_unidade.md`](documentacao_tecnica_2a_unidade.md) |
| Model Card | [`docs/ia/model_card.md`](model_card.md) |
| Roteiro estruturado (Problema → Valor) | [`docs/ia/roteiro_apresentacao.md`](roteiro_apresentacao.md) |
| Notebook executado com tabelas, gráficos e análises | [`ia/notebook_alerta_antecipado.ipynb`](../../ia/notebook_alerta_antecipado.ipynb) |
| Pipeline de treino, simulador e scripts em Python | [`ia/README.md`](../../ia/README.md) · [`ia/treinar.py`](../../ia/treinar.py) · [`ia/simulador.py`](../../ia/simulador.py) |
| Evidências (métricas JSON, CSVs e figuras) | [`ia/resultados/metricas.json`](../../ia/resultados/metricas.json) · [`ia/resultados/figuras/`](../../ia/resultados/figuras/) |
| Inferência em produção (Node.js) e rota da API | [`backend/src/ia/previsao.js`](../../backend/src/ia/previsao.js) · [`backend/src/ia/modelo_previsao.json`](../../backend/src/ia/modelo_previsao.json) · [`docs/api.md`](../api.md) |
| Cartão visual integrado ao painel | [`frontend/src/components/PrevisaoCard.jsx`](../../frontend/src/components/PrevisaoCard.jsx) |
| Testes automatizados e paridade Python × Node.js | [`backend/src/ia/previsao.test.js`](../../backend/src/ia/previsao.test.js) |

---

## 2. Acesso pela nuvem (Render)

1. Acesse a URL pública do sistema: **<https://monitoramento-iot-api.onrender.com>** *(como o plano gratuito hiberna após inatividade, o primeiro carregamento pode levar ~30–50 segundos)*.
2. Na tela de login, utilize o **usuário e senha informados pela equipe na entrega da atividade** *(as credenciais reais não ficam gravadas no GitHub por segurança)*.
   - Caso seja o primeiro acesso dessa conta, o sistema exibirá um QR Code para configurar o autenticador 2FA (ex.: Google Authenticator ou Microsoft Authenticator) e gerará códigos de recuperação.
   - Se a conta já tiver sido vinculada previamente, informe também o código de 6 dígitos do autenticador (ou um código de recuperação fornecido junto à entrega).
3. Após entrar, certifique-se de estar na aba **Painel** (disponível para perfil **Gestor**).
4. Logo abaixo dos 4 cartões de leitura do topo (*Temperatura*, *Umidade do ar*, *Luminosidade*, *Dispositivo*), localize o painel **“Inteligência artificial · Alerta antecipado (30 min)”**.
   - **Importante:** Quando o dispositivo físico estiver desligado ou tiver menos de 61 minutos de leituras recentes nos últimos 10 minutos, o cartão exibirá intencionalmente `Previsão indisponível` (com o motivo em português), evitando exibir previsões sem base suficiente.

---

## 3. Como testar a previsão e o alerta funcionando ao vivo (localmente)

Para observar o modelo antecipando uma falha real simulada (com 70 min de histórico + leituras aceleradas chegando em tempo real), rode o projeto em modo local Plug & Play (sem precisar configurar PostgreSQL):

### Passo 1 — Subir a API e o painel em modo memória
```powershell
cd backend
npm ci
npm start
```
*(O frontend já compilado é servido em `backend/public/`. Caso queira recompilar a interface: `cd frontend && npm ci && npm run build`.)*

Acesse **<http://localhost:3000>** e entre com a conta local padrão:
- **Usuário:** `demo`
- **Senha:** `demo`
- Conclua a configuração do 2FA escaneando o QR Code no aplicativo autenticador.

### Passo 2 — Mudar o lote ativo para Câmara Fria
1. No painel, abra a aba **Gestão de lotes**.
2. Localize o lote aberto **`LOTE-MNG-2026-05`** (*Safra Maturação no Pé*) e clique em **Colher**. Isso altera a etapa do dispositivo `esp32c3-01` para **Câmara fria** (`estoque`, faixa ideal 10–13 °C e 85–90% UR).

### Passo 3 — Enviar o cenário simulado inédito
Em outro terminal, dentro da pasta `ia/`:
```powershell
cd ia
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe demo_replay.py --cenario camara_compressor --velocidade 15
```

### Passo 4 — Conferir o resultado no painel
Volte à aba **Painel** em `http://localhost:3000` (ou clique em **Atualizar agora**):
- O cartão **“Alerta antecipado (30 min)”** passará a mostrar:
  - Valor **agora** e **previsto em 30 min** (temperatura e umidade);
  - **Intervalo de confiança de 90%** e régua visual comparando com a faixa ideal;
  - Mudança de **“Sem risco previsto”** para **“Risco de sair da faixa”** antes de a temperatura ultrapassar 13 °C, acompanhada da ação recomendada (*“Verifique porta, degelo e compressor da câmara fria.”*).

---

## 4. Como conferir os testes automatizados da IA

Para validar a paridade matemática (< 1e-9 entre Python e JavaScript), tratamento de lacunas, recusa de dados insuficientes e proteção de rota (`401`/`403`/`200`):

```powershell
cd backend
node --test src/ia/previsao.test.js
```
Todos os 11 casos de teste do módulo de IA devem passar.
