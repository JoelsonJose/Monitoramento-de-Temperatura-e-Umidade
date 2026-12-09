"""Exporta leituras reais da API do Manga Trace para CSV (mesmo formato do treino).

O token é lido da variável de ambiente MANGA_TRACE_TOKEN (copie o token de uma
sessão autenticada; ele expira em 1 hora). Nada é gravado na API.

Exemplos:
    set MANGA_TRACE_TOKEN=...            (PowerShell: $env:MANGA_TRACE_TOKEN = "...")
    python exportar_leituras.py --dispositivo esp32c3-01 --horas 72 --etapa estoque
    python exportar_leituras.py --dispositivo esp32c3-01 --horas 96 --colheita 2026-12-03T12:00:00Z

Sem --etapa/--colheita, a etapa é inferida: média móvel de 1 h abaixo de 18 °C = câmara fria.

Alternativa sem API (quem tem acesso ao PostgreSQL do Render):
    psql "$DATABASE_URL" -c "\\copy (SELECT device_id, sequence, timestamp, temperature_c, humidity_percent
        FROM readings WHERE device_id = 'esp32c3-01' ORDER BY timestamp) TO 'leituras_reais.csv' CSV HEADER"
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

import pandas as pd


def buscar(base, caminho, token):
    req = urllib.request.Request(base.rstrip("/") + caminho, headers={"authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=30) as resposta:
        return json.loads(resposta.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--api", default="https://monitoramento-iot-api.onrender.com")
    parser.add_argument("--dispositivo", required=True)
    parser.add_argument("--horas", type=float, default=72)
    parser.add_argument("--etapa", choices=["pomar", "estoque"])
    parser.add_argument("--colheita", help="instante ISO da colheita: antes = pomar, depois = estoque")
    parser.add_argument("--saida", default="dados/leituras_reais.csv")
    args = parser.parse_args()

    token = os.environ.get("MANGA_TRACE_TOKEN")
    if not token:
        sys.exit("Defina MANGA_TRACE_TOKEN com um token de acesso válido.")

    desde = datetime.now(timezone.utc) - timedelta(hours=args.horas)
    linhas, antes = [], None
    while True:
        consulta = {"limit": 100}
        if antes:
            consulta["before"] = antes
        dados = buscar(args.api, "/api/v1/readings?" + urllib.parse.urlencode(consulta), token)
        lote = dados.get("readings", [])
        if not lote:
            break
        linhas += [r for r in lote if r["device_id"] == args.dispositivo]
        antes = lote[-1]["timestamp"]
        if pd.Timestamp(antes) < desde:
            break
        print(f"\r{len(linhas):,} leituras (até {antes})", end="", flush=True)
    print()
    if not linhas:
        sys.exit("Nenhuma leitura encontrada para esse dispositivo e período.")

    df = pd.DataFrame(linhas)
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df = df[df["timestamp"] >= desde].drop_duplicates(["device_id", "sequence"]).sort_values("timestamp")
    if args.etapa:
        df["etapa"] = args.etapa
    elif args.colheita:
        df["etapa"] = (df["timestamp"] >= pd.Timestamp(args.colheita)).map({True: "estoque", False: "pomar"})
    df["timestamp"] = df["timestamp"].dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    colunas = ["device_id", "sequence", "timestamp", "temperature_c", "humidity_percent"] + (["etapa"] if "etapa" in df else [])
    os.makedirs(os.path.dirname(args.saida) or ".", exist_ok=True)
    df[colunas].to_csv(args.saida, index=False)
    horas = (pd.Timestamp(df["timestamp"].iloc[-1]) - pd.Timestamp(df["timestamp"].iloc[0])).total_seconds() / 3600
    print(f"{len(df):,} leituras ({horas:.1f} h) salvas em {args.saida}")
    if horas < 48:
        print("Atenção: menos de 48 h de dados; a avaliação temporal fica pouco representativa.")
    print(f"Treine com: python treinar.py --dados {args.saida}")


if __name__ == "__main__":
    main()
