# Plano de testes da prévia

## Hardware e aplicação local

| ID | Caso | Procedimento | Resultado esperado | Resultado observado |
|---|---|---|---|---|
| HW-01 | Leitura normal | Ligar a ESP32-C3 com DHT11 conectado; consultar a página local | Temperatura, umidade, estado do sensor e Wi-Fi aparecem e atualizam | Aprovado: página local atualizou leituras; HTTP 200; leituras válidas observadas |
| F1 | Perda e recuperação do Wi-Fi | Desligar o modem/ponto de acesso; confirmar perda; religar; verificar a ESP32 | A placa recupera conexão e a página local volta a responder | Aprovado funcionalmente: o usuário confirmou que a placa caiu com o modem desligado e reconectou após o modem voltar; Serial mostrou Wi-Fi conectado e leituras válidas. Duração não cronometrada |
| F3 | Falha e recuperação do sensor | Com a ESP32 ligada, remover apenas o fio DATA do DHT11; consultar página; reconectar DATA | Página sinaliza leitura atual inválida, não trata valores anteriores como atuais e retorna a leituras válidas após a reconexão | Aprovado: 2 respostas HTTP 200 mostraram falha e mantiveram a última leitura válida identificada; após reconectar, 3 respostas mostraram leitura válida. Latência não cronometrada |

## Backend e automação

| ID | Caso | Resultado registrado |
|---|---|---|
| API-01 | Testes unitários de token JWT e validação de dados | 3 aprovados |
| API-02 | Smoke test de painel, emissão de token, chave inválida, corpo inválido e JWT ausente | HTTP 200 / token emitido / HTTP 401 / HTTP 400 / HTTP 401 |
| API-03 | Validar sintaxe JavaScript e configuração Docker Compose | Aprovados |
| API-04 | Subir PostgreSQL/API via Docker e validar integração básica | Aprovado: contêineres API e PostgreSQL saudáveis; `/health` reportou banco conectado; dashboard HTTP 200; login e consulta autenticada HTTP 200; rota protegida sem token HTTP 401 |
| API-05 | Receber e persistir leitura física da ESP32 | Aprovado: depois da conexão Wi-Fi, o Serial Monitor mostrou duas respostas HTTP 201 da API pública do Render. A API havia respondido `/health` com `status: ok` e `database: connected` |
| API-06 | Encaminhar leitura física ao ThingSpeak | Integração REST/HTTP anterior: duas gravações HTTP 200 (IDs 1 e 2), depois falhas registradas. O código agora aceita MQTT/TLS com credenciais de um MQTT device; falta configurar canal e credenciais e confirmar a entrada no painel da turma |
| API-09 | ThingSpeak MQTT com campos de temperatura, umidade e luminosidade | Testes locais cobrem tópico, payload, TLS, QoS 0, intervalo mínimo e fallback HTTP. Teste ao vivo pendente da configuração do MQTT device/canal |
| API-07 | Testar rotas HTTP principais, login, 401 e 403 | Aprovado localmente: login inválido 401, JWT ausente 401, dispositivo sem permissão 403, dispositivo autorizado 200 e ingestão válida 201 |
| API-08 | Consultar último contato do dispositivo no dashboard/API | Dashboard com login e `last_seen_at` implementado; interface atualizada para português. Conferir leitura no Render ao vivo na demonstração |

## Limites do registro

F1 e F3 passaram funcionalmente segundo a equipe. Os testes HTTP de segurança e heartbeat passaram no ambiente local; o conjunto de rotas também passou com banco simulado. A placa recebeu HTTP 201 da API pública após a configuração do endpoint HTTPS. Não foram medidos tempo de indisponibilidade, latência de reconexão, perda de pacotes ou duração da recuperação do sensor. As credenciais Wi-Fi, API e ThingSpeak não devem ser incluídas nos documentos ou no repositório.
