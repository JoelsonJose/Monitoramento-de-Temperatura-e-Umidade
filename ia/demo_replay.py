"""Demonstração: envia um cenário simulado INÉDITO para a API LOCAL como se fosse a ESP32.

O cenário é gerado na hora pelo simulador, com semente própria e com o evento
posicionado no horário real do relógio: o modelo nunca viu essas leituras e a
hora do dia que ele recebe é coerente com o cenário. Primeiro são enviados
70 min de histórico terminando "agora"; depois o cenário continua, uma leitura
a cada 4 s do cenário (com --velocidade 10, o relógio do cenário anda 10 vezes
mais rápido que o real, e o painel mostra horários à frente do relógio).

Cenários (câmara fria):
    camara_compressor   o compressor começa a falhar 5 min antes do trecho ao vivo;
                        a temperatura passa de 13 °C uns 30-50 min depois
    camara_umidificador o umidificador para 30 min antes; a umidade cai devagar
    camara_normal       operação normal (o alerta deve ficar quieto)

Uso (com a API local rodando: cd backend; npm start):
    python demo_replay.py --cenario camara_compressor --velocidade 10

Observações:
* A etapa usada pelo modelo vem do lote ativo do dispositivo. No banco em
  memória, o lote ativo de esp32c3-01 está no pomar: registre a colheita
  desse lote no painel (Gestão de lotes) antes, para a etapa virar câmara fria.
* Rode um cenário por vez com a API recém-iniciada: dois cenários no mesmo
  dispositivo misturam leituras do mesmo horário.
* Só envia para a API local, para não misturar dados simulados com o banco
  real (use --permitir-remoto por sua conta).
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import sys
import time
import urllib.parse

import numpy as np
import pandas as pd

import simulador as S

HISTORICO_MIN = 70
CENARIOS = {
    # evento: (tipo, minutos em relação ao início do trecho ao vivo, duração em min)
    "camara_compressor": ("compressor", -5, 150),
    "camara_umidificador": ("umidificador", -30, 400),
    "camara_normal": (None, 0, 0),
}


def gerar_cenario(nome: str, agora_utc: pd.Timestamp, minutos_ao_vivo: float, seed: int):
    """Simula 3 dias de câmara fria; o trecho ao vivo começa no dia 1, no horário local de agora."""
    tipo, deslocamento_min, duracao = CENARIOS[nome]
    agora_local = agora_utc + pd.Timedelta(hours=S.FUSO_H)
    dia0_local = agora_local.floor("D") - pd.Timedelta(days=1)
    inicio_ao_vivo_min = 1440 + (agora_local - agora_local.floor("D")).total_seconds() / 60
    ev = S.EventosCamara(falhas_compressor=[], degradacoes=[], falhas_umidificador=[],
                         quedas_energia=[], portas_esquecidas=[])
    if tipo == "compressor":
        ev.falhas_compressor.append((inicio_ao_vivo_min + deslocamento_min, duracao, 30))
    elif tipo == "umidificador":
        ev.falhas_umidificador.append((inicio_ao_vivo_min + deslocamento_min, duracao))

    rng = np.random.default_rng(seed)
    temp, rh, evento, energia = S.simular_camara(rng, 3, ev)
    t_s, h_s, _ = S.aplicar_sensor(rng, temp, rh, offset_t=-0.2, offset_rh=0.5, energia=energia)
    enviada = rng.random(len(t_s)) >= 0.015          # falhas pontuais do DHT11, sem quedas longas de Wi-Fi
    instantes = (dia0_local - pd.Timedelta(hours=S.FUSO_H)).tz_convert("UTC") \
        + pd.to_timedelta(np.arange(len(t_s)) * S.PASSO_S, unit="s")
    dados = pd.DataFrame({"ts": instantes, "temperature_c": t_s, "humidity_percent": h_s, "evento": evento})[enviada]
    marco = instantes[0] + pd.Timedelta(minutes=inicio_ao_vivo_min)
    return dados[(dados["ts"] > marco - pd.Timedelta(minutes=HISTORICO_MIN))
                 & (dados["ts"] < marco + pd.Timedelta(minutes=minutos_ao_vivo))], marco


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cenario", choices=CENARIOS, default="camara_compressor")
    parser.add_argument("--api", default="http://localhost:3000")
    parser.add_argument("--dispositivo", default="esp32c3-01", help="device_id usado no envio")
    parser.add_argument("--minutos-ao-vivo", type=float, default=60)
    parser.add_argument("--velocidade", type=float, default=1.0, help="1 = tempo real; 10 = dez vezes mais rápido")
    parser.add_argument("--seed", type=int, default=None, help="semente do cenário (padrão: muda a cada execução)")
    parser.add_argument("--permitir-remoto", action="store_true")
    args = parser.parse_args()

    destino = urllib.parse.urlparse(args.api)
    if destino.hostname not in {"localhost", "127.0.0.1", "::1"} and not args.permitir_remoto:
        sys.exit("Por segurança, a demonstração só envia para a API local. Use --permitir-remoto se tiver certeza.")

    seed = args.seed if args.seed is not None else int(time.time()) % 100_000
    agora = pd.Timestamp.now(tz="UTC").floor("s")
    trecho, marco = gerar_cenario(args.cenario, agora, args.minutos_ao_vivo, seed)
    trecho = trecho.assign(ts=trecho["ts"] + (agora - marco))   # alinha o início do trecho ao vivo com agora
    marco = agora
    chave = os.environ.get("DEVICE_API_KEY", "test-device-key")
    conexao = (http.client.HTTPSConnection if destino.scheme == "https" else http.client.HTTPConnection)(
        destino.hostname, destino.port or (443 if destino.scheme == "https" else 80), timeout=10)
    sequencia = int(time.time() * 10)

    def enviar(linha):
        nonlocal sequencia
        corpo = json.dumps({
            "device_id": args.dispositivo, "sequence": sequencia,
            "timestamp": linha.ts.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "temperature_c": float(linha.temperature_c), "humidity_percent": float(linha.humidity_percent),
        })
        conexao.request("POST", "/api/v1/ingest", corpo, {"content-type": "application/json", "x-device-key": chave})
        resposta = conexao.getresponse()
        resposta.read()
        if resposta.status not in (200, 201):
            sys.exit(f"API respondeu HTTP {resposta.status}")
        sequencia += 1

    historico = trecho[trecho["ts"] < marco]
    print(f"Cenário {args.cenario} (semente {seed}): enviando {len(historico)} leituras de histórico ({HISTORICO_MIN} min)...")
    for linha in historico.itertuples():
        enviar(linha)
    print("Histórico enviado. Atualize o painel: a previsão já deve aparecer.")

    inicio_real = time.monotonic()
    for linha in trecho[trecho["ts"] >= marco].itertuples():
        espera = (linha.ts - marco).total_seconds() / args.velocidade - (time.monotonic() - inicio_real)
        if espera > 0:
            time.sleep(espera)
        enviar(linha)
        hora_local = linha.ts + pd.Timedelta(hours=S.FUSO_H)
        print(f"\r{hora_local:%H:%M:%S} (local)  {linha.temperature_c:5.1f} °C  {linha.humidity_percent:4.0f} %  "
              f"[{linha.evento}]   ", end="", flush=True)
    print("\nCenário concluído.")


if __name__ == "__main__":
    main()
