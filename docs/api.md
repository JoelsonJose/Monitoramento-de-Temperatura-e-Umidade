# API reference

The API is versioned under `/api/v1`. Local development listens on port 3000. The Render service is deployed at `https://monitoramento-iot-api.onrender.com`, with a managed PostgreSQL database.

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| GET | `/health` | None | API and database health |
| POST | `/api/v1/auth/register` | None | Create a read-only user and start that user's authenticator enrollment |
| POST | `/api/v1/auth/token` | Username and password | Issue a one-hour HS256 bearer token |
| POST | `/api/v1/ingest` | `X-Device-Key` | Validate and store a device reading (Temp, Humidity, Luminosity) |
| POST | `/api/v1/device-pairings` | Bearer JWT | Gerar código de uso único, válido por 10 minutos, para um dispositivo sem proprietário |
| POST | `/api/v1/devices/pair` | `X-Device-Key` e código de uso único | Cadastrar a ESP32 e associá-la como propriedade do usuário autenticado |
| GET | `/api/v1/readings/latest` | Bearer JWT | Return the latest reading |
| GET | `/api/v1/readings?limit=50&before=...` | Bearer JWT | Return paginated history |
| GET | `/api/v1/devices` | Bearer JWT | List only devices explicitly associated with the current user |
| POST | `/api/v1/devices/{device_id}/shares` | Bearer JWT, proprietário do dispositivo | Conceder acesso de leitura a outro usuário existente |
| GET | `/api/v1/devices/{device_id}` | Bearer JWT with device access | Return device metadata and last contact |
| GET | `/api/v1/devices/{device_id}/readings` | Bearer JWT with device access | Return up to 100 readings for that device |
| GET | `/api/v1/lotes?apenas_com_selo=true` | Bearer JWT | List batches, with optional filter for certified batches only |
| POST | `/api/v1/lotes` | Bearer JWT | Create a new batch (`codigo_lote`, `nome`, `variedade`, `etapa_atual`, `data_inicio`, `device_id`) |
| PATCH | `/api/v1/lotes/{id}` | Bearer JWT | Update batch stage (`pomar` <-> `estoque`) or harvest/closure date |
| POST | `/api/v1/lotes/{id}/encerrar` | Bearer JWT, device owner | Finalize cold-storage monitoring, calculate the final result and freeze the batch snapshot |
| GET | `/api/v1/lotes/{id}/qualidade` | Bearer JWT | Calculate adherence in **both stages** and return the official **Selo de Qualidade da Manga** audit |

### Account registration and two-factor setup

`POST /api/v1/auth/register` accepts `{"username":"ana","password":"at-least-12-characters"}`. Usernames are normalized to lowercase and must contain 3-32 letters, numbers, dots, underscores or hyphens. Passwords require 12-256 characters and are stored as salted scrypt hashes. A new account receives the `viewer` role but **no device access**. It cannot see readings or device metadata until an owner shares a device or the user pairs a new one through the **Dispositivos** screen. The initial migration removes old automatic grants to the configured demo device, retaining access for the configured demo owner.

A successful registration returns HTTP 201 with a short-lived `setup_token`. Send it as a Bearer token to `POST /api/v1/auth/otp/setup` to receive a unique QR code and manual TOTP secret. Scan it in Microsoft Authenticator using **+ > Other account**, or another RFC 6238 compatible authenticator, then submit its six-digit code to `POST /api/v1/auth/otp/enable`. Eight one-time recovery codes are returned once. The authenticator generates codes locally; this flow does not send push notifications, email or SMS. Each account has its own TOTP secret. Registration is limited to five attempts per client address per 15 minutes.

### Cadastro e compartilhamento de dispositivos

A conta recém-cadastrada começa sem acesso a dispositivos. Na tela **Dispositivos**, o usuário autenticado pode gerar um código aleatório de pareamento, válido por 10 minutos. Conecte a ESP32-C3 ao computador por USB, selecione **Conectar USB e parear** e envie o código pela porta serial. O firmware precisa ter o manipulador serial `PAIR:<code>`, estar gravado na placa, usar um `DEVICE_ID` exclusivo, conter as credenciais de Wi-Fi e o `DEVICE_API_KEY` configurado, e conseguir acessar a API. O código é armazenado como hash SHA-256 e só pode ser usado uma vez. O pareamento só pode reivindicar um dispositivo que ainda não tenha proprietário.

Se o dispositivo já pertencer a outra conta, o proprietário atual entra na aplicação e compartilha o acesso com o nome de usuário desejado, na mesma tela **Dispositivos**. Isso libera a consulta das leituras sem transferir a propriedade. A conta sem ESP associada ainda pode cadastrar lotes, mas não verá leituras até receber acesso a um dispositivo ou parear um novo. O pareamento por USB não configura Wi-Fi por Bluetooth; configure as credenciais locais e grave o firmware antes. No Render, a migração do PostgreSQL cria a tabela de pareamento e a restrição de proprietário único durante o deploy.

Para liberar uma ESP existente sem usar um cliente PostgreSQL separado, configure temporariamente no Render `DEMO_DEVICE_ID=none` e `UNCLAIM_DEVICE_ID=<device_id>` (por exemplo, `esp32c3-01`) e faça o deploy. A migração remove só o vínculo de proprietário em `device_access`; ela mantém a linha em `devices` e todas as leituras. A operação é registrada como migração e não se repete nas reinicializações. Depois do deploy, remova `UNCLAIM_DEVICE_ID` e mantenha `DEMO_DEVICE_ID=none`, para que a associação automática de demonstração não reivindique a ESP novamente. Então entre com a nova conta, gere o código na tela **Dispositivos** e pareie pela USB com firmware atualizado. Se o deploy falhar, não continue o pareamento; confira os logs do serviço.

`POST /api/v1/auth/token` verifies the stored password hash and then requires the account's TOTP code or a recovery code. The first successful login for the legacy environment-configured account upgrades its password to a scrypt hash. Registration errors: `400` invalid username/password, `409` username already taken, `429` rate limited, `503` security configuration missing.

### ThingSpeak forwarding

After a new reading is stored, the API can forward the fields to ThingSpeak. When all four `THINGSPEAK_MQTT_*` variables are configured, the API connects to `mqtts://mqtt3.thingspeak.com:8883` and publishes to `channels/<channel_id>/publish` using QoS 0. Field 1 is temperature, field 2 humidity, and field 3 luminosity when present. The MQTT device in ThingSpeak must be authorized to publish to that channel. The API limits writes to one per 16 seconds and retains only the latest pending reading while waiting for the broker/rate interval. Since QoS 0 has no delivery acknowledgment, confirm the resulting feed entry in ThingSpeak and the class panel.

If every MQTT variable is blank, `THINGSPEAK_WRITE_API_KEY` enables the existing REST/HTTP fallback. If only some MQTT variables are set, forwarding stops and a generic configuration error is logged; the server does not silently switch to HTTP. Keep MQTT credentials in Render environment variables or the ignored local `.env` only.

Ingestion JSON:

```json
{
  "device_id": "esp32c3-01",
  "sequence": 1,
  "timestamp": "2026-11-21T19:00:00Z",
  "temperature_c": 28.5,
  "humidity_percent": 62.0,
  "luminosity_lux": 45000.0
}
```

Duplicate `(device_id, sequence)` pairs are idempotent. Payloads outside temperature `-40..80 °C`, humidity `0..100%`, or luminosity `< 0` return `400`. Missing or invalid authentication returns `401`.

Ingest returns HTTP `201` when it stores a new reading. HTTP `200` with `duplicate: true` means the device contacted the API, but that sequence was already stored and no new reading was recorded; the response includes `next_sequence` so the firmware can move its counter forward. The dashboard's latest-reading query uses the API receipt time, and the device is marked stale when no newly stored reading arrives for 30 seconds.

### Selo de Qualidade da Manga (`GET /api/v1/lotes/{id}/qualidade`)

**Regra configurada no protótipo:** o lote só fica elegível se atingir **pelo menos 70% de conformidade em cada etapa**, calculada pela média simples das porcentagens de leituras dentro dos limites de temperatura, umidade e luminosidade:
1. **Etapa 1 (Pomar - Cultivo no Pé):** `percentual_pomar >= 70.0%`
   - Temp: `24 °C` a `30 °C`
   - Umidade: `45%` a `70%`
   - Luminosidade: `> 40.000 lux` (período diurno)
2. **Etapa 2 (Estoque - Câmara Fria Pós-colheita):** `percentual_estoque >= 70.0%`
   - Temp: `10 °C` a `13 °C`
   - Umidade: `85%` a `90%`
   - Luminosidade: `< 50 lux` (ambiente escuro)

Enquanto o lote está aberto, a etapa ativa usa as 20 leituras mais recentes para que o painel responda às mudanças do sensor. Ao colher, o percentual do pomar é congelado; na câmara fria, a janela móvel passa a acompanhar o estoque. A ação `POST /api/v1/lotes/{id}/encerrar` calcula o parecer final e congela os dois percentuais. Os lotes de demonstração encerrados usam percentuais de exemplo salvos como snapshots.

Uma leitura sem luminosidade não conta como conforme nesse critério. Se faltar uma das etapas, o lote fica **Em Análise**; após as duas etapas, se qualquer uma ficar abaixo de 70%, fica **Reprovado**. Os limites de temperatura/umidade do estoque (10–13 °C e 85–90%) têm suporte técnico para determinadas condições de armazenamento de manga e variam com cultivar e maturação. Os limites do pomar e de luminosidade são parâmetros provisórios do protótipo, não uma norma oficial de certificação ou garantia de exportação. O valor em lux enviado pela placa é uma estimativa do LDR e precisa de calibração com luxímetro antes de servir como critério de qualidade real. No circuito observado da ESP32-C3, a leitura ADC aumenta quando escurece; o firmware inverte essa leitura para manter a estimativa de lux no sentido correto (mais lux = mais luz). Essa inversão corrige apenas a direção da curva, não calibra a unidade física: os valores numéricos seguem provisórios.

Retorno de exemplo de Lote com Selo Concedido:

```json
{
  "lote_id": 1,
  "codigo_lote": "LOTE-MNG-2026-01",
  "nome": "Safra Vale do São Francisco (Certificação Completa)",
  "variedade": "Tommy Atkins",
  "etapa_atual": "estoque",
  "periodo": {
    "data_inicio": "2026-10-22T00:00:00.000Z",
    "data_colheita": "2026-11-09T00:00:00.000Z",
    "data_fim": "2026-11-19T00:00:00.000Z",
    "dias_totais": 28
  },
  "total_leituras": 8,
  "percentual_geral": 90.3,
  "percentual_pomar": 88.5,
  "percentual_estoque": 92.0,
  "aprovado_pomar": true,
  "aprovado_estoque": true,
  "elegivel_selo": true,
  "status_selo": "aprovado",
  "justificativa": "Aprovado em ambas as etapas: Pomar (88.5%) e Estoque (92.0%). Selo de Qualidade concedido!",
  "detalhamento_por_criterio": {
    "pomar": {
      "total_leituras": 4,
      "conformidade_geral": 88.5,
      "aprovado": true,
      "temperatura": { "conformidade_percent": 100.0, "ideal_min": 24, "ideal_max": 30 },
      "umidade": { "conformidade_percent": 82.5, "ideal_min": 45, "ideal_max": 70 },
      "luminosidade": { "conformidade_percent": 83.0, "ideal_min": 40000, "ideal_max": null }
    },
    "estoque": {
      "total_leituras": 4,
      "conformidade_geral": 92.0,
      "aprovado": true,
      "temperatura": { "conformidade_percent": 100.0, "ideal_min": 10, "ideal_max": 13 },
      "umidade": { "conformidade_percent": 88.0, "ideal_min": 85, "ideal_max": 90 },
      "luminosidade": { "conformidade_percent": 88.0, "ideal_min": 0, "ideal_max": 50 }
    }
  }
}
```

## Alerta antecipado — previsão de 30 min (`GET /api/v1/devices/{device_id}/previsao`)

Modelo de aprendizado de máquina da 2ª unidade (é o `/predict` previsto na prévia). Prevê temperatura e umidade 30 minutos à frente a partir dos últimos 75 minutos de leituras do dispositivo e diz se há risco de sair da faixa ideal da etapa. Roda dentro da própria API (`backend/src/ia/previsao.js` + `modelo_previsao.json`), sem serviço externo. Detalhes em [`docs/ia/documentacao_tecnica_2a_unidade.md`](ia/documentacao_tecnica_2a_unidade.md).

- **Autenticação:** `Authorization: Bearer <token>` de gestor com acesso ao dispositivo. Sem token: `401`; dispositivo de outro usuário: `403` (registrado como bloqueio `IDOR_DEVICE`).
- **Etapa:** vem do lote ativo do dispositivo (`etapa_atual` do lote aberto que já começou); sem lote ativo, é inferida pela temperatura média da última hora (abaixo de 18 °C = câmara fria) e `etapa_origem` vale `"inferida"`.
- **Janela:** os 75 min que terminam na última leitura do dispositivo. Leituras com horário mais de 2 min à frente do relógio do servidor são ignoradas (no PostgreSQL; o banco em memória de desenvolvimento aceita, para a demonstração acelerada).
- **Dados insuficientes:** com menos de 60 min de histórico, lacuna maior que 5 min ou última leitura com mais de 10 min, responde `200` com `status: "dados_insuficientes"` e `motivo` em português — o modelo não inventa previsão.
- **Modelo indisponível:** se `modelo_previsao.json` faltar ou estiver incompleto, responde `503` com `status: "indisponivel"` (o painel mostra o cartão com o aviso, em vez de escondê-lo).
- **`situacao` por variável:** `normal`, `risco` (valor previsto passa de `limite − margem_alerta` com o valor atual ainda dentro da faixa) ou `fora_da_faixa` (já está fora). `risco_geral` resume as duas: `fora_da_faixa` > `risco` > `normal`.
- **`intervalo_90`:** faixa onde o valor real ficou em 90% dos casos de validação (resíduos fora da amostra, por etapa).
- **`mensagem`:** texto pronto para o painel, com a ação sugerida para a etapa (porta/compressor, umidificador, irrigação etc.).

```json
{
  "device_id": "esp32c3-01",
  "status": "ok",
  "etapa": "estoque",
  "etapa_origem": "lote",
  "referencia": "2026-12-06T13:40:00.000Z",
  "ultima_leitura": "2026-12-06T13:40:52.000Z",
  "previsto_para": "2026-12-06T14:10:00.000Z",
  "horizonte_min": 30,
  "temperatura": {
    "atual": 12.1, "prevista": 13.4, "variacao": 1.31,
    "intervalo_90": [12.3, 14.7], "faixa_ideal": [10, 13], "margem_alerta": 0.7,
    "situacao": "risco", "direcao": "sobe"
  },
  "umidade": {
    "atual": 88, "prevista": 87.6, "variacao": -0.42,
    "intervalo_90": [83.6, 90.1], "faixa_ideal": [85, 90], "margem_alerta": 0,
    "situacao": "normal", "direcao": "sobe"
  },
  "risco_geral": "risco",
  "mensagem": "A temperatura deve sair da faixa ideal: previsão de 13,4 °C às 11:10 (faixa 10–13 °C). Verifique porta, degelo e compressor da câmara fria.",
  "modelo": { "versao": "1.0.0", "algoritmo": "HistGradientBoostingRegressor", "gerado_em": "...", "dados_treino": "simulados", "mae_teste": { "temperatura": 0.409, "umidade": 1.566 } }
}
```

Retreino e reexportação: `ia/README.md`.

## Assistente de IA — agronomia da manga (`POST /api/v1/chat`)

Chatbot do dashboard (botão redondo no canto inferior direito, visível após o login). O navegador nunca fala com o provedor de IA: ele chama esta rota, e o **servidor** usa a chave `AI_API_KEY` (lida do `.env` ou das variáveis de ambiente do Render).

- **Autenticação:** `Authorization: Bearer <token de acesso>` (mesmo token das demais rotas).
- **Corpo:** `{"messages":[{"role":"user","content":"Quando colher a Tommy Atkins?"}]}`. Máximo de 12 mensagens e 1500 caracteres por mensagem; a conversa deve começar e terminar com `user`.
- **Resposta 200:** `{"resposta":"..."}`.
- **Erros:** `400` corpo inválido · `401` sem token/expirado · `429` mais de 10 perguntas por minuto por usuário · `503` `AI_API_KEY` não configurada · `502`/`504` provedor de IA indisponível ou lento. As mensagens de erro nunca incluem a chave nem o corpo de resposta do provedor.
- **Escopo do assistente:** responde só sobre agronomia da manga (prompt de sistema em `backend/src/chat/agronomia-chat.js`) e recomenda consultar um engenheiro agrônomo para doses e defensivos.
- **Configuração:** `AI_API_KEY` (obrigatória, sem aspas) e `AI_MODEL` (opcional, padrão `gemini-3.5-flash-lite`) em `.env`. Veja `.env.example`.
- **Chave gratuita:** crie em https://aistudio.google.com/apikey (Google AI Studio, camada gratuita). Os limites de uso gratuito são do Google; ao estourar, a rota responde `429` com mensagem amigável. Na camada gratuita o Google pode usar o conteúdo das conversas para melhorar seus produtos, então não envie dados pessoais.
