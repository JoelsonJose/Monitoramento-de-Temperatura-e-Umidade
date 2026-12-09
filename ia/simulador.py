"""Simulador de leituras do DHT11 para o pomar e a câmara fria (Manga Trace).

Por que simular: a coleta física registrada na prévia tem 100 leituras (~8 min)
de uma bancada estável, sem nenhum episódio de saída da faixa. Para treinar e
avaliar um modelo de alerta antecipado é preciso ter os episódios que o sistema
quer antecipar (falha de compressor, porta aberta, umidificador parado, tarde
quente no pomar). O simulador gera esses episódios com física simples e com as
imperfeições do sensor real; os resultados obtidos com ele são marcados como
"dados simulados" em toda a documentação e na resposta da API.

Formato de saída: o mesmo da tabela `readings` (device_id, sequence, timestamp,
temperature_c, humidity_percent) + `etapa` (vinda do lote) + `evento`
(rótulo verdadeiro do cenário, usado SOMENTE na análise de erros; nunca é
feature, pois não existe em produção).

Uso:
    python simulador.py                      # 18 dias, seed 2026
    python simulador.py --dias 18 --seed 2026 --saida dados/leituras_simuladas.csv.gz
"""
from __future__ import annotations

import argparse
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd

PASSO_S = 4                    # firmware: READ_INTERVAL_MS = 4000
DT_MIN = PASSO_S / 60.0
INICIO_UTC = pd.Timestamp("2026-11-01T03:00:00Z")   # 00:00 em Petrolina (UTC-3)
FUSO_H = -3


def rh_magnus(temp_c, orvalho_c):
    """Umidade relativa (%) a partir da temperatura e do ponto de orvalho."""
    a, b = 17.625, 243.04
    return 100.0 * np.exp(a * orvalho_c / (b + orvalho_c) - a * temp_c / (b + temp_c))


def orvalho_de(temp_c, rh):
    a, b = 17.625, 243.04
    g = np.log(rh / 100.0) + a * temp_c / (b + temp_c)
    return b * g / (a - g)


def ar1(rng, n, sigma, tau_min):
    """Processo AR(1) amostrado a cada 4 s com desvio estacionário `sigma`."""
    phi = math.exp(-DT_MIN / tau_min)
    ruido = rng.normal(0.0, sigma * math.sqrt(1 - phi * phi), n)
    saida = np.empty(n)
    acc = rng.normal(0.0, sigma)
    for i in range(n):
        acc = phi * acc + ruido[i]
        saida[i] = acc
    return saida


def janela(n, inicio_min, duracao_min):
    """Índices [a, b) de um evento que começa em `inicio_min` (minutos desde o início)."""
    a = int(inicio_min / DT_MIN)
    b = int((inicio_min + duracao_min) / DT_MIN)
    return max(0, a), min(n, b)


def minuto(dia, hora, minuto_=0):
    return dia * 1440 + hora * 60 + minuto_


# --------------------------------------------------------------------------
# Pomar: ciclo diário semiárido + nuvens, chuva e ondas de calor
# --------------------------------------------------------------------------
def simular_pomar(rng, dias):
    n = int(dias * 1440 / DT_MIN)
    t_min = np.arange(n) * DT_MIN
    evento = np.array(["normal"] * n, dtype=object)

    # Âncoras diárias (mínima às 05:30, máxima às 14:30) com persistência entre dias
    tmin = 23.8 + ar1(rng, dias + 2, 0.8, 2 * DT_MIN)[: dias + 2]
    tmax = 30.2 + ar1(rng, dias + 2, 1.1, 2 * DT_MIN)[: dias + 2]
    orv = 16.5 + ar1(rng, dias + 2, 0.8, 2 * DT_MIN)[: dias + 2]
    ondas_calor = [(4, 2), (13, 2)]          # (dia inicial, duração em dias)
    for d0, dur in ondas_calor:
        tmax[d0:d0 + dur] += 3.3
        tmin[d0:d0 + dur] += 1.2
        orv[d0:d0 + dur] -= 2.0
    anc_t, anc_v = [minuto(-1, 14, 30)], [tmax[dias + 1]]
    for d in range(dias + 1):
        anc_t += [minuto(d, 5, 30), minuto(d, 14, 30)]
        anc_v += [tmin[d], tmax[d]]
    anc_t, anc_v = np.array(anc_t, float), np.array(anc_v, float)
    k = np.clip(np.searchsorted(anc_t, t_min) - 1, 0, len(anc_t) - 2)
    frac = (t_min - anc_t[k]) / (anc_t[k + 1] - anc_t[k])
    frac = np.clip(frac, 0, 1)
    temp = anc_v[k] + (anc_v[k + 1] - anc_v[k]) * (1 - np.cos(np.pi * frac)) / 2
    temp += ar1(rng, n, 0.35, 20)

    dia_idx = np.minimum((t_min // 1440).astype(int), dias)
    orvalho = orv[dia_idx] + ar1(rng, n, 0.45, 45)

    for d0, dur in ondas_calor:
        a, b = janela(n, minuto(d0, 9), dur * 1440 - 9 * 60)
        hora = (t_min[a:b] % 1440) / 60
        mascara = (hora >= 10) & (hora <= 18)
        evento[a:b][mascara] = "onda_calor"

    # Nuvens: queda suave de 1-2 °C por 20-60 min, à tarde
    for d in range(dias):
        for _ in range(rng.poisson(1.5)):
            ini = minuto(d, 11) + rng.uniform(0, 6 * 60)
            dur = rng.uniform(20, 60)
            a, b = janela(n, ini, dur)
            forma = np.sin(np.linspace(0, np.pi, b - a)) ** 2
            temp[a:b] -= rng.uniform(1.0, 2.0) * forma
            evento[a:b] = "nuvem"

    # Chuva: queda rápida de ~5 °C e ar úmido, com recuperação lenta
    chuvas = [minuto(10, 15), minuto(15, 14, 30)]
    for d in range(dias):
        if rng.random() < 0.15:
            chuvas.append(minuto(d, 13) + rng.uniform(0, 5 * 60))
    for ini in chuvas:
        a = int(ini / DT_MIN)
        if a >= n:
            continue
        dt = t_min[a:] - t_min[a]
        queda = rng.uniform(4.0, 6.0)
        efeito_t = queda * (1 - np.exp(-dt / 12)) * np.exp(-np.maximum(dt - 40, 0) / 150)
        efeito_o = rng.uniform(3.5, 5.0) * (1 - np.exp(-dt / 15)) * np.exp(-np.maximum(dt - 60, 0) / 240)
        temp[a:] -= efeito_t
        orvalho[a:] += efeito_o
        b = min(n, a + int(150 / DT_MIN))
        evento[a:b] = "chuva"

    orvalho = np.minimum(orvalho, temp - 0.4)
    rh = rh_magnus(temp, orvalho)
    return temp, rh, evento


# --------------------------------------------------------------------------
# Câmara fria: termostato com histerese, degelo, portas e falhas
# --------------------------------------------------------------------------
@dataclass
class EventosCamara:
    falhas_compressor: list       # (início_min, duração_min, rampa_min)
    degradacoes: list             # (início_min, duração_min, capacidade)
    falhas_umidificador: list     # (início_min, duração_min)
    quedas_energia: list          # (início_min, duração_min)
    portas_esquecidas: list       # (início_min, duração_min)


def eventos_camara_padrao():
    return EventosCamara(
        falhas_compressor=[(minuto(3, 14, 20), 150, 30), (minuto(9, 2, 10), 95, 25),
                           (minuto(14, 10, 40), 170, 35), (minuto(16, 21, 30), 120, 20)],
        degradacoes=[(minuto(6, 8), 480, 0.55), (minuto(13, 12), 360, 0.6)],
        falhas_umidificador=[(minuto(5, 9), 360), (minuto(10, 20), 300), (minuto(15, 6), 420)],
        quedas_energia=[(minuto(8, 15), 100), (minuto(17, 4), 60)],
        portas_esquecidas=[(minuto(2, 10, 15), 12), (minuto(7, 16), 18),
                           (minuto(13, 9, 30), 15), (minuto(16, 11), 20)],
    )


def simular_camara(rng, dias, ev: EventosCamara):
    n = int(dias * 1440 / DT_MIN)
    t_min = np.arange(n) * DT_MIN
    hora = (t_min % 1440) / 60
    evento = np.array(["normal"] * n, dtype=object)

    capacidade = np.ones(n)
    for ini, dur, cap in ev.degradacoes:
        a, b = janela(n, ini, dur)
        capacidade[a:b] = cap
        evento[a:b] = "degradacao_compressor"
    for ini, dur, rampa in ev.falhas_compressor:
        a, b = janela(n, ini, dur)
        r = min(b, a + int(rampa / DT_MIN))
        capacidade[a:r] = np.linspace(1.0, 0.12, r - a)
        capacidade[r:b] = 0.12
        evento[a:b] = "falha_compressor"
    umidificador_ok = np.ones(n, bool)
    for ini, dur in ev.falhas_umidificador:
        a, b = janela(n, ini, dur)
        umidificador_ok[a:b] = False
        evento[a:b][evento[a:b] == "normal"] = "falha_umidificador"
    energia = np.ones(n, bool)
    for ini, dur in ev.quedas_energia:
        a, b = janela(n, ini, dur)
        energia[a:b] = False
        evento[a:b] = "queda_energia"

    porta = np.zeros(n, bool)
    for d in range(dias):                     # aberturas rotineiras no expediente (07h-17h)
        for _ in range(rng.poisson(0.8 * 10)):
            ini = minuto(d, 7) + rng.uniform(0, 600)
            dur = float(np.clip(rng.lognormal(math.log(1.2), 0.6), 0.3, 8.0))
            a, b = janela(n, ini, dur)
            porta[a:b] = True
    for ini, dur in ev.portas_esquecidas:
        a, b = janela(n, ini, dur)
        porta[a:b] = True
        evento[a:b] = "porta_esquecida"
    evento[porta & (evento == "normal")] = "porta_aberta"

    degelo = np.zeros(n, bool)
    for d in range(dias):
        for h in (0, 6, 12, 18):
            a, b = janela(n, minuto(d, h), 15)
            degelo[a:b] = True
    evento[degelo & (evento == "normal")] = "degelo"

    t_amb = 29.0 + 3.0 * np.sin(2 * np.pi * (hora - 9) / 24) + ar1(rng, n, 0.4, 60)
    orv_ext = 17.0 + ar1(rng, n, 0.6, 120)
    taxa_frio = 0.12 * np.exp(ar1(rng, n, 0.08, 24 * 60))   # varia de um dia para outro

    k_fuga, k_porta = 0.0027, 0.05
    temp = np.empty(n)
    orvalho = np.empty(n)
    T, Td = 11.5, 9.6
    compressor, umidificador = False, False
    for i in range(n):
        if energia[i] and not degelo[i]:
            if T > 12.3:
                compressor = True
            elif T < 10.7:
                compressor = False
        else:
            compressor = False
        dT = k_fuga * (t_amb[i] - T)
        if porta[i]:
            dT += k_porta * (t_amb[i] - T)
        if degelo[i]:
            dT += 0.08
        if compressor:
            dT -= taxa_frio[i] * capacidade[i]
        T += dT * DT_MIN

        rh_atual = 100.0 * math.exp(17.625 * Td / (243.04 + Td) - 17.625 * T / (243.04 + T))
        if rh_atual < 86.0:
            umidificador = True
        elif rh_atual > 89.0:
            umidificador = False
        if not (umidificador_ok[i] and energia[i]):
            umidificador = False
        dTd = k_fuga * (orv_ext[i] - Td)
        if porta[i]:
            dTd += 0.08 * (orv_ext[i] - Td)
        if compressor:
            dTd -= 0.08 * capacidade[i]
        if umidificador:
            dTd += 0.05
        Td = min(Td + dTd * DT_MIN, T)
        temp[i], orvalho[i] = T, Td

    rh = rh_magnus(temp, orvalho)
    return temp, rh, evento, energia


# --------------------------------------------------------------------------
# Sensor DHT11 + firmware + rede
# --------------------------------------------------------------------------
def aplicar_sensor(rng, temp, rh, offset_t, offset_rh, energia=None):
    n = len(temp)
    alfa = DT_MIN / 0.5                      # constante de tempo ~30 s
    t_s, h_s = np.empty(n), np.empty(n)
    at, ah = temp[0], rh[0]
    for i in range(n):
        at += alfa * (temp[i] - at)
        ah += alfa * (rh[i] - ah)
        t_s[i], h_s[i] = at, ah
    t_s = t_s + offset_t + rng.normal(0, 0.07, n)
    h_s = h_s + offset_rh + rng.normal(0, 0.5, n)
    t_s = np.round(t_s, 1)
    h_s = np.clip(np.round(h_s), 20, 95)      # DHT11: resolução de 1 %UR

    picos = rng.random(n) < 0.0005            # leituras espúrias
    t_s[picos] += rng.choice([-1, 1], picos.sum()) * rng.uniform(5, 12, picos.sum())
    h_picos = rng.random(n) < 0.0003
    h_s[h_picos] = rng.uniform(20, 95, h_picos.sum()).round()

    enviada = rng.random(n) >= 0.015          # leituras com falha no DHT11 não são enviadas
    for _ in range(5):                        # quedas de Wi-Fi (sem buffer no firmware)
        a = int(rng.integers(0, n))
        enviada[a:a + int(rng.uniform(2, 15) / DT_MIN)] = False
    if energia is not None:
        enviada &= energia                    # sem energia a ESP32 também desliga
    return t_s, h_s, enviada


def gerar(dias=18, seed=2026):
    rng = np.random.default_rng(seed)
    t_p, rh_p, ev_p = simular_pomar(rng, dias)
    t_c, rh_c, ev_c, energia = simular_camara(rng, dias, eventos_camara_padrao())
    sp = aplicar_sensor(rng, t_p, rh_p, offset_t=0.3, offset_rh=-1.5)
    sc = aplicar_sensor(rng, t_c, rh_c, offset_t=-0.2, offset_rh=0.5, energia=energia)

    tabelas = []
    instantes = INICIO_UTC + pd.to_timedelta(np.arange(len(t_p)) * PASSO_S, unit="s")
    for dispositivo, etapa, (ts, hs, enviada), ev in (
        ("sim-pomar-01", "pomar", sp, ev_p),
        ("sim-camara-01", "estoque", sc, ev_c),
    ):
        df = pd.DataFrame({
            "device_id": dispositivo,
            "timestamp": instantes[enviada].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "temperature_c": ts[enviada],
            "humidity_percent": hs[enviada],
            "etapa": etapa,
            "evento": ev[enviada],
        })
        df.insert(1, "sequence", np.arange(len(df)))
        tabelas.append(df)
    return pd.concat(tabelas, ignore_index=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dias", type=int, default=18)
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--saida", default=str(Path(__file__).parent / "dados" / "leituras_simuladas.csv.gz"))
    args = parser.parse_args()
    dados = gerar(args.dias, args.seed)
    Path(args.saida).parent.mkdir(parents=True, exist_ok=True)
    dados.to_csv(args.saida, index=False)
    print(f"{len(dados):,} leituras geradas em {args.saida}")
    print(dados.groupby(["device_id", "evento"]).size().to_string())


if __name__ == "__main__":
    main()
