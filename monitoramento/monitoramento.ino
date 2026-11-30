#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <math.h>
#include <stdlib.h>
#include <Preferences.h>
#include <time.h>
#include "DHT.h"
#include "credentials.h"

#ifndef API_URL
#define API_URL ""
#endif
#ifndef DEVICE_ID
#define DEVICE_ID "esp32c3-01"
#endif
#ifndef DEVICE_API_KEY
#define DEVICE_API_KEY ""
#endif
#ifndef API_ROOT_CA
#define API_ROOT_CA ""
#endif
#ifndef WIFI_USE_STORED_CONFIG
#define WIFI_USE_STORED_CONFIG 0
#endif

// Configuração do único sensor do projeto.
#ifndef DHTPIN
#define DHTPIN 9
#endif
#ifndef DHTTYPE
#define DHTTYPE DHT11
#endif
#ifndef LDRPIN
#define LDRPIN 3 // LDR no GPIO 3 (ADC1_CH3 no ESP32-C3)
#endif

constexpr unsigned long READ_INTERVAL_MS = 5000;
constexpr unsigned long INITIAL_WIFI_RETRY_MS = 5000;
constexpr unsigned long MAX_WIFI_RETRY_MS = 30000;
constexpr unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;

DHT dht(DHTPIN, DHTTYPE);
WebServer server(80);

float temperatureC = NAN;
float humidityPercent = NAN;
int luminosityAdcRaw = 0;
float luminosityPercent = 0.0f;
float luminosityLux = 0.0f;
bool hasValidReading = false;
bool latestReadingValid = false;
unsigned long lastSampleAt = 0;
unsigned long lastValidReadingAt = 0;
volatile bool wifiRetryRequested = false;
volatile unsigned long wifiDisconnectedAt = 0;
unsigned long wifiAttemptStartedAt = 0;
unsigned long wifiRetryDelayMs = INITIAL_WIFI_RETRY_MS;
Preferences preferences;
uint64_t nextSequence = 0;
uint64_t reservedSequenceEnd = 0;
String serialCommandBuffer;

void beginWiFiConnection() {
#if WIFI_USE_STORED_CONFIG
  Serial.println("Wi-Fi: usando a configuração salva na ESP32.");
  WiFi.begin();
#else
  WiFi.begin(WIFI_SSID, WIFI_PASS);
#endif
}

String formatAge(unsigned long ageMs) {
  const unsigned long ageSeconds = ageMs / 1000;
  if (ageSeconds < 60) {
    return String(ageSeconds) + " s";
  }
  return String(ageSeconds / 60) + " min";
}

// Neste circuito, a leitura observada aumenta no escuro; a curva inverte o sinal
// antes de estimar lux. O percentual continua sendo somente a escala ADC.
// A estimativa precisa ser calibrada para o LDR/divisor reais com luxímetro.
float readLuminosityLuxEstimate() {
  constexpr float ADC_MAX_VALUE = 4095.0f;
  constexpr float LUX_CURVE_EXPONENT = 1.8f;
  constexpr float LUX_CURVE_RANGE = 75000.0f;

  luminosityAdcRaw = constrain(analogRead(LDRPIN), 0, (int)ADC_MAX_VALUE);
  luminosityPercent = (luminosityAdcRaw / ADC_MAX_VALUE) * 100.0f;
  const float normalizedAdc = luminosityAdcRaw / ADC_MAX_VALUE;
  const float normalizedLight = 1.0f - normalizedAdc;
  float estimatedLux = 10.0f + powf(normalizedLight, LUX_CURVE_EXPONENT) * LUX_CURVE_RANGE;
  if (estimatedLux > 100000.0f) estimatedLux = 100000.0f;
  return estimatedLux;
}

void handleRoot() {
  String html = "<!DOCTYPE html><html lang='pt-BR'><head><meta charset='UTF-8'>";
  html += "<meta name='viewport' content='width=device-width, initial-scale=1.0'>";
  html += "<meta http-equiv='refresh' content='5'><title>Monitoramento ESP32-C3</title>";
  html += "<style>body{font-family:sans-serif;text-align:center;background:#f4f4f9;padding:32px 12px}";
  html += ".card{background:#fff;padding:20px;border-radius:10px;box-shadow:0 4px 8px #0002;display:inline-block}";
  html += ".status{color:#176b36}.error{color:#a12622}</style></head><body><div class='card'>";
  html += "<h2>Monitoramento de temperatura e umidade</h2>";

  if (hasValidReading) {
    html += "<p>Temperatura: <strong>" + String(temperatureC, 1) + " &deg;C</strong></p>";
    html += "<p>Umidade: <strong>" + String(humidityPercent, 1) + " %</strong></p>";
    html += "<p>Luminosidade estimada: <strong>" + String(luminosityLux, 0) + " lux</strong></p>";
    html += "<p>Nível do ADC: <strong>" + String(luminosityPercent, 1) + " %</strong> (" + String(luminosityAdcRaw) + ")</p>";
    html += "<p class='status'>Última leitura válida há " +
            formatAge(millis() - lastValidReadingAt) + "</p>";
    if (latestReadingValid) {
      html += "<p class='status'>Leitura atual do DHT11 válida</p>";
    } else {
      html += "<p class='error'>Falha na leitura atual; valores exibidos são da última leitura válida.</p>";
    }
  } else {
    html += "<p class='error'>Aguardando uma leitura válida do DHT11.</p>";
  }

  html += WiFi.status() == WL_CONNECTED
              ? "<p class='status'>Wi-Fi conectado</p>"
              : "<p class='error'>Wi-Fi desconectado</p>";

  html += "</div></body></html>";
  server.send(200, "text/html; charset=utf-8", html);
}

void sampleSensor() {
  const float newTemperatureC = dht.readTemperature();
  const float newHumidityPercent = dht.readHumidity();
  const float newLuminosityLux = readLuminosityLuxEstimate();

  lastSampleAt = millis();
  luminosityLux = newLuminosityLux;
  if (isnan(newTemperatureC) || isnan(newHumidityPercent)) {
    latestReadingValid = false;
    Serial.printf("ERRO: leitura inválida do DHT11. LDR ADC: %d (%.1f%%), lux estimado: %.0f.\n",
                  luminosityAdcRaw, luminosityPercent, luminosityLux);
    return;
  }

  temperatureC = newTemperatureC;
  humidityPercent = newHumidityPercent;
  hasValidReading = true;
  latestReadingValid = true;
  lastValidReadingAt = lastSampleAt;

  Serial.print("Temperatura: ");
  Serial.print(temperatureC, 1);
  Serial.print(" °C | Umidade: ");
  Serial.print(humidityPercent, 1);
  Serial.printf(" %% | LDR ADC: %d (%.1f%% da escala) | Luz estimada: %.0f lux\n",
                luminosityAdcRaw, luminosityPercent, luminosityLux);

  sendReadingToApi();
}

bool reserveSequenceBlock() {
  constexpr uint64_t SEQUENCE_BLOCK_SIZE = 128;
  const uint64_t previousEnd = preferences.getULong64("seqEnd", 0);
  reservedSequenceEnd = previousEnd + SEQUENCE_BLOCK_SIZE;
  if (!preferences.putULong64("seqEnd", reservedSequenceEnd)) {
    Serial.println("ERRO: não foi possível reservar números de sequência na memória local.");
    return false;
  }
  nextSequence = previousEnd;
  return true;
}

void sendReadingToApi() {
  if (String(API_URL).length() == 0 || String(DEVICE_API_KEY).length() == 0) {
    return;
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("API: sem Wi-Fi; envio pendente. Buffer local ainda não implementado.");
    return;
  }

  const time_t now = time(nullptr);
  if (now < 1760000000) {
    Serial.println("API: aguardando sincronização de horário UTC.");
    return;
  }

  if (nextSequence >= reservedSequenceEnd && !reserveSequenceBlock()) {
    return;
  }

  char timestamp[25];
  struct tm utc;
  gmtime_r(&now, &utc);
  strftime(timestamp, sizeof(timestamp), "%Y-%m-%dT%H:%M:%SZ", &utc);

  String payload = "{\"device_id\":\"" + String(DEVICE_ID) + "\",\"sequence\":";
  const uint64_t sequenceSent = nextSequence++;
  payload += String((unsigned long long)sequenceSent);
  payload += ",\"timestamp\":\"" + String(timestamp) + "\",\"temperature_c\":";
  payload += String(temperatureC, 1) + ",\"humidity_percent\":" + String(humidityPercent, 1);
  payload += ",\"luminosity_lux\":" + String(luminosityLux, 1) + "}";

  HTTPClient http;
  const String apiUrl(API_URL);
  if (apiUrl.startsWith("https://")) {
    if (String(API_ROOT_CA).length() == 0) {
      Serial.println("API: HTTPS bloqueado porque API_ROOT_CA não foi configurado.");
      return;
    }
    if (!http.begin(apiUrl, API_ROOT_CA)) {
      Serial.println("API: não foi possível abrir a conexão HTTPS.");
      return;
    }
  } else {
    http.begin(apiUrl);
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_API_KEY);
  const int status = http.POST(payload);
  const String response = status > 0 ? http.getString() : String("");
  if (status == 201) {
    Serial.printf("API: HTTP 201; leitura aceita (sequência %llu).\n", (unsigned long long)sequenceSent);
  } else if (status == 200 && response.indexOf("\"duplicate\":true") >= 0) {
    const int nextMarker = response.indexOf("\"next_sequence\":");
    if (nextMarker >= 0) {
      const uint64_t serverNextSequence = strtoull(response.substring(nextMarker + 16).c_str(), nullptr, 10);
      if (serverNextSequence > nextSequence) {
        nextSequence = serverNextSequence;
        reservedSequenceEnd = serverNextSequence;
        preferences.putULong64("seqEnd", serverNextSequence);
      }
    }
    Serial.printf("API: HTTP 200; sequência %llu repetida, leitura NÃO gravada. Contador alinhado para tentar a próxima sequência.\n",
                  (unsigned long long)sequenceSent);
  } else {
    Serial.printf("API: HTTP %d; sequência %llu; resposta: %s\n",
                  status, (unsigned long long)sequenceSent, response.c_str());
  }
  http.end();
}

void pairDevice(String pairingCode) {
  pairingCode.trim();
  pairingCode.toUpperCase();

  bool validCode = pairingCode.length() == 16;
  for (size_t i = 0; validCode && i < pairingCode.length(); i++) {
    const char c = pairingCode[i];
    validCode = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F');
  }

  if (!validCode || String(DEVICE_ID).length() == 0 || String(DEVICE_API_KEY).length() == 0) {
    Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Código ou configuração do dispositivo inválidos\"}");
    return;
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Conecte a ESP32 ao Wi-Fi antes de parear\"}");
    return;
  }

  String pairingUrl(API_URL);
  const String ingestSuffix = "/api/v1/ingest";
  if (!pairingUrl.endsWith(ingestSuffix)) {
    Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"URL da API inválida para pareamento\"}");
    return;
  }
  pairingUrl.remove(pairingUrl.length() - ingestSuffix.length());
  pairingUrl += "/api/v1/devices/pair";

  const String payload = "{\"device_id\":\"" + String(DEVICE_ID) +
                         "\",\"pairing_code\":\"" + pairingCode + "\"}";
  HTTPClient http;
  if (pairingUrl.startsWith("https://")) {
    if (String(API_ROOT_CA).length() == 0) {
      Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Certificado HTTPS não configurado\"}");
      return;
    }
    if (!http.begin(pairingUrl, API_ROOT_CA)) {
      Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Não foi possível abrir a conexão HTTPS\"}");
      return;
    }
  } else {
    http.begin(pairingUrl);
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_API_KEY);
  const int status = http.POST(payload);
  http.end();

  if (status == 201) {
    Serial.printf("{\"event\":\"device_pairing\",\"status\":\"success\",\"device_id\":\"%s\"}\n", DEVICE_ID);
  } else if (status == 409) {
    Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Esta ESP32 já está vinculada a outra conta\"}");
  } else if (status == 400) {
    Serial.println("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Código expirado ou já utilizado; gere outro\"}");
  } else {
    Serial.printf("{\"event\":\"device_pairing\",\"status\":\"error\",\"message\":\"Falha no pareamento (HTTP %d)\"}\n", status);
  }
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    const char incoming = static_cast<char>(Serial.read());
    if (incoming == '\r') continue;
    if (incoming == '\n') {
      serialCommandBuffer.trim();
      if (serialCommandBuffer.startsWith("PAIR:")) {
        pairDevice(serialCommandBuffer.substring(5));
      }
      serialCommandBuffer = "";
      continue;
    }
    if (serialCommandBuffer.length() < 64) {
      serialCommandBuffer += incoming;
    } else {
      serialCommandBuffer = "";
    }
  }
}

void onWiFiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_START:
      Serial.println("Wi-Fi: interface da ESP32 iniciada.");
      break;
    case ARDUINO_EVENT_WIFI_STA_CONNECTED:
      Serial.println("Wi-Fi: roteador encontrado; aguardando endereço IP.");
      break;
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.print("Wi-Fi conectado. IP: ");
      Serial.println(WiFi.localIP());
      wifiRetryDelayMs = INITIAL_WIFI_RETRY_MS;
      wifiRetryRequested = false;
      configTime(0, 0, "pool.ntp.org", "time.nist.gov");
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      Serial.printf("Wi-Fi desconectado. Código do motivo: %u\n",
                    info.wifi_sta_disconnected.reason);
      wifiRetryRequested = true;
      wifiDisconnectedAt = millis();
      break;
    default:
      break;
  }
}

void maintainWiFi() {
  if (WiFi.status() == WL_CONNECTED) {
    return;
  }

  const unsigned long now = millis();
  if (!wifiRetryRequested && now - wifiAttemptStartedAt >= WIFI_CONNECT_TIMEOUT_MS) {
    Serial.printf("Wi-Fi: tentativa sem resposta após %lu ms; status=%d.\n",
                  WIFI_CONNECT_TIMEOUT_MS, WiFi.status());
    wifiRetryRequested = true;
    wifiDisconnectedAt = now;
  }

  if (!wifiRetryRequested || now - wifiDisconnectedAt < wifiRetryDelayMs) {
    return;
  }

  Serial.printf("Wi-Fi: nova tentativa; próxima espera até %lu ms.\n", wifiRetryDelayMs);
  wifiRetryRequested = false;
  wifiAttemptStartedAt = now;
  beginWiFiConnection();
  wifiRetryDelayMs = min(wifiRetryDelayMs * 2, MAX_WIFI_RETRY_MS);
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  pinMode(LDRPIN, INPUT);
  dht.begin();
  preferences.begin("iot-monitor", false);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.onEvent(onWiFiEvent);
  wifiAttemptStartedAt = millis();
  beginWiFiConnection();
  Serial.println("ESP32 iniciado. Tentando conectar à rede Wi-Fi de 2,4 GHz.");

  // Inicialize a pilha de rede antes de abrir o servidor TCP.
  server.on("/", handleRoot);
  server.begin();

  sampleSensor();
}

void loop() {
  handleSerialCommands();
  server.handleClient();
  maintainWiFi();

  const unsigned long now = millis();
  if (now - lastSampleAt >= READ_INTERVAL_MS) {
    sampleSensor();
  }
}
