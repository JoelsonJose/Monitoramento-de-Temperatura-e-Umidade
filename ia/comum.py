"""Constantes do domínio, preparação da série e engenharia de features.

Este módulo é a fonte única da preparação usada no treino. A inferência em
produção (backend/src/ia/previsao.js) repete exatamente as mesmas etapas, na
mesma ordem; o teste backend/src/ia/previsao.test.js confere essa paridade com
vetores de referência gerados por treinar.py.
"""
from __future__ import annotations

import math

import numpy as np
import pandas as pd

# --------------------------------------------------------------------------
# Parâmetros do problema
# --------------------------------------------------------------------------
HORIZONTE_MIN = 30         # prever o valor 30 minutos à frente
JANELA_MIN = 60            # histórico usado pelas features: minutos t-60 .. t
MAX_LACUNA_MIN = 5         # lacunas de até 5 min são interpoladas; maiores, não
BUSCA_JANELA_MIN = 75      # quanto histórico a API busca para montar a janela
FUSO_OFFSET_MIN = -180     # America/Recife (UTC-3, sem horário de verão)

# Leituras fora destes limites são descartadas antes da agregação por minuto.
LIMITES_FISICOS = {
    "temperature_c": (-10.0, 60.0),
    "humidity_percent": (5.0, 100.0),
}

# Mesmas faixas de avaliarSubconjunto() em backend/src/server.js
# (a regra dos 70% do Selo de Qualidade conta leituras dentro destas faixas).
FAIXAS = {
    "pomar": {"temperatura": (24.0, 30.0), "umidade": (45.0, 70.0)},
    "estoque": {"temperatura": (10.0, 13.0), "umidade": (85.0, 90.0)},
}

# nome lógico -> (prefixo das features, coluna da tabela readings)
VARIAVEIS = {
    "temperatura": ("t", "temperature_c"),
    "umidade": ("u", "humidity_percent"),
}

_SUFIXOS = [
    "atual", "d5", "d15", "d30", "d60",
    "media15_rel", "media60_rel", "dp15", "dp60", "amp60",
    "inclinacao15", "margem_sup", "margem_inf",
]
FEATURES = [f"{p}_{s}" for p, _ in VARIAVEIS.values() for s in _SUFIXOS] + [
    "hora_sin", "hora_cos", "etapa_estoque",
]
# Conjunto "bruto": só o que o painel já mostra hoje (valor atual, hora e etapa).
FEATURES_BRUTAS = ["t_atual", "u_atual", "hora_sin", "hora_cos", "etapa_estoque"]


# --------------------------------------------------------------------------
# Preparação: leituras de ~4 s -> série regular de 1 minuto
# --------------------------------------------------------------------------
def epoch_ms(timestamps) -> np.ndarray:
    """Converte timestamps (ISO, datetime ou Timestamp) para milissegundos UTC."""
    ts = pd.to_datetime(pd.Series(timestamps), utc=True, format="ISO8601")
    return ((ts - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta(milliseconds=1)).to_numpy(np.int64)


def preencher_lacunas(valores: np.ndarray, max_lacuna: int = MAX_LACUNA_MIN) -> np.ndarray:
    """Interpola linearmente sequências de NaN com até `max_lacuna` minutos,
    somente quando há valor válido antes e depois. Lacunas maiores ficam NaN
    (inteiras), e as janelas que as contêm deixam de gerar previsão."""
    v = np.asarray(valores, dtype=float)
    out = v.copy()
    n = len(v)
    i = 0
    while i < n:
        if math.isnan(v[i]):
            j = i
            while j < n and math.isnan(v[j]):
                j += 1
            tamanho = j - i
            if i > 0 and j < n and tamanho <= max_lacuna:
                a, b = v[i - 1], v[j]
                passos = tamanho + 1
                for k in range(i, j):
                    out[k] = a + (b - a) * (k - i + 1) / passos
            i = j
        else:
            i += 1
    return out


def preparar_serie(leituras: pd.DataFrame) -> pd.DataFrame:
    """Recebe leituras de UM dispositivo (timestamp, temperature_c, humidity_percent
    e opcionalmente etapa) e devolve uma série contínua de 1 minuto.

    1. descarta valores ausentes ou fisicamente impossíveis;
    2. agrupa por minuto UTC usando a MEDIANA (robusta a picos isolados do DHT11);
    3. cria os minutos sem leitura e interpola lacunas de até 5 minutos.
    """
    df = pd.DataFrame({
        "ms": epoch_ms(leituras["timestamp"]),
        "temperature_c": pd.to_numeric(leituras["temperature_c"], errors="coerce").to_numpy(float),
        "humidity_percent": pd.to_numeric(leituras["humidity_percent"], errors="coerce").to_numpy(float),
    })
    if "etapa" in leituras.columns:
        df["etapa"] = leituras["etapa"].to_numpy()

    validas = np.isfinite(df["temperature_c"]) & np.isfinite(df["humidity_percent"])
    for coluna, (minimo, maximo) in LIMITES_FISICOS.items():
        validas &= df[coluna].between(minimo, maximo)
    df = df[validas].copy()
    if df.empty:
        return pd.DataFrame(columns=["temp", "umid", "n_leituras", "observado"])

    df["minuto"] = df["ms"] // 60000
    agregacoes = {
        "temp": ("temperature_c", "median"),
        "umid": ("humidity_percent", "median"),
        "n_leituras": ("temperature_c", "size"),
    }
    if "etapa" in df.columns:
        agregacoes["etapa"] = ("etapa", "last")
    por_minuto = df.sort_values("ms").groupby("minuto").agg(**agregacoes)

    indice = pd.RangeIndex(por_minuto.index.min(), por_minuto.index.max() + 1, name="minuto")
    serie = por_minuto.reindex(indice)
    serie["n_leituras"] = serie["n_leituras"].fillna(0).astype(int)
    serie["observado"] = serie["n_leituras"] > 0
    serie["temp"] = preencher_lacunas(serie["temp"].to_numpy())
    serie["umid"] = preencher_lacunas(serie["umid"].to_numpy())
    if "etapa" in serie.columns:
        serie["etapa"] = serie["etapa"].ffill()
    return serie


# --------------------------------------------------------------------------
# Features (calculadas no minuto t usando apenas t-60 .. t)
# --------------------------------------------------------------------------
def _janelas(x: np.ndarray, n: int) -> np.ndarray:
    """Matriz (len(x), n) com a janela que TERMINA em cada posição; NaN no início."""
    saida = np.full((len(x), n), np.nan)
    if len(x) >= n:
        saida[n - 1:] = np.lib.stride_tricks.sliding_window_view(x, n)
    return saida


def _media(x, n):
    return _janelas(x, n).mean(axis=1)


def _desvio(x, n):
    w = _janelas(x, n)
    m = w.mean(axis=1, keepdims=True)
    return np.sqrt(((w - m) ** 2).mean(axis=1))


def _inclinacao(x, n):
    """Inclinação da reta de mínimos quadrados (unidade por minuto)."""
    i = np.arange(n, dtype=float)
    pesos = (i - i.mean()) / ((i - i.mean()) ** 2).sum()
    return _janelas(x, n) @ pesos


def _atraso(x, k):
    saida = np.full(len(x), np.nan)
    saida[k:] = x[:-k]
    return saida


def hora_local(minutos_epoch: np.ndarray) -> np.ndarray:
    minutos_dia = np.mod(np.asarray(minutos_epoch, dtype=np.int64) + FUSO_OFFSET_MIN, 1440)
    return minutos_dia / 60.0


def calcular_features(serie: pd.DataFrame, etapa) -> pd.DataFrame:
    """`serie` vem de preparar_serie(); `etapa` é 'pomar'/'estoque' (escalar)
    ou um array alinhado à série. Linhas sem histórico completo ficam com NaN."""
    n = len(serie)
    etapas = np.asarray([etapa] * n) if isinstance(etapa, str) else np.asarray(etapa)
    estoque = (etapas == "estoque").astype(float)
    out = {}
    for nome, (p, _) in VARIAVEIS.items():
        x = serie["temp" if nome == "temperatura" else "umid"].to_numpy(dtype=float)
        lim_inf = np.where(estoque == 1, FAIXAS["estoque"][nome][0], FAIXAS["pomar"][nome][0])
        lim_sup = np.where(estoque == 1, FAIXAS["estoque"][nome][1], FAIXAS["pomar"][nome][1])
        w60 = _janelas(x, 60)
        out[f"{p}_atual"] = x
        for k in (5, 15, 30, 60):
            out[f"{p}_d{k}"] = x - _atraso(x, k)
        out[f"{p}_media15_rel"] = _media(x, 15) - x
        out[f"{p}_media60_rel"] = w60.mean(axis=1) - x
        out[f"{p}_dp15"] = _desvio(x, 15)
        out[f"{p}_dp60"] = _desvio(x, 60)
        out[f"{p}_amp60"] = w60.max(axis=1) - w60.min(axis=1)
        out[f"{p}_inclinacao15"] = _inclinacao(x, 15)
        out[f"{p}_margem_sup"] = lim_sup - x
        out[f"{p}_margem_inf"] = x - lim_inf
    horas = hora_local(serie.index.to_numpy())
    out["hora_sin"] = np.sin(2 * np.pi * horas / 24)
    out["hora_cos"] = np.cos(2 * np.pi * horas / 24)
    out["etapa_estoque"] = estoque
    feats = pd.DataFrame(out, index=serie.index)[FEATURES]
    return arredondar(feats)


def arredondar(valores):
    """Arredonda para 1e-9. NumPy e JavaScript somam em ordens diferentes e usam
    bibliotecas de seno/cosseno diferentes; isso muda o último bit do resultado.
    Arredondar nos dois lados (mesma conta: floor(x*1e9 + 0.5)/1e9) garante que
    treino e produção entreguem exatamente o mesmo vetor ao modelo."""
    return np.floor(valores * 1e9 + 0.5) / 1e9


def fora_da_faixa(valor, etapa_estoque, variavel: str):
    """Máscara booleana: valor fora da faixa ideal da etapa."""
    valor = np.asarray(valor, dtype=float)
    estoque = np.asarray(etapa_estoque) == 1
    lim_inf = np.where(estoque, FAIXAS["estoque"][variavel][0], FAIXAS["pomar"][variavel][0])
    lim_sup = np.where(estoque, FAIXAS["estoque"][variavel][1], FAIXAS["pomar"][variavel][1])
    return (valor < lim_inf) | (valor > lim_sup)


def montar_dataset(leituras: pd.DataFrame, horizonte: int = HORIZONTE_MIN) -> pd.DataFrame:
    """Gera uma linha por minuto observado com features, alvos e metadados.

    Alvo: variação Δ = valor(t + horizonte) - valor(t). Prever a variação, e não
    o nível, permite que o mesmo modelo sirva ao pomar (~27 °C) e à câmara fria
    (~11 °C) sem extrapolar níveis nunca vistos.
    Só entram minutos em que t e t + horizonte têm leitura real (não interpolada)
    e cuja janela não atravessa uma troca de etapa.
    """
    partes = []
    for dispositivo, grupo in leituras.groupby("device_id", sort=True):
        serie = preparar_serie(grupo)
        if serie.empty:
            continue
        if "etapa" in serie.columns:
            etapa = serie["etapa"].fillna("pomar").to_numpy()
        else:
            etapa = np.where(serie["temp"].rolling(60, min_periods=1).mean() < 18, "estoque", "pomar")
        feats = calcular_features(serie, etapa)
        codigo = (np.asarray(etapa) == "estoque").astype(float)
        janela_etapa = _janelas(codigo, JANELA_MIN + 1)
        etapa_estavel = janela_etapa.max(axis=1) == janela_etapa.min(axis=1)   # NaN no início -> False
        futuro_codigo = np.append(codigo[horizonte:], [np.nan] * horizonte)
        etapa_estavel &= futuro_codigo == codigo

        df = feats.copy()
        df["device_id"] = dispositivo
        df["minuto"] = serie.index.to_numpy()
        df["timestamp"] = pd.to_datetime(df["minuto"] * 60, unit="s", utc=True)
        df["observado"] = serie["observado"].to_numpy()
        obs_futuro = np.append(serie["observado"].to_numpy()[horizonte:], [False] * horizonte)
        for nome, coluna in (("temperatura", "temp"), ("umidade", "umid")):
            x = serie[coluna].to_numpy(dtype=float)
            futuro = np.append(x[horizonte:], [np.nan] * horizonte)
            df[f"{nome}_futura"] = futuro
            df[f"alvo_{nome}"] = futuro - x
        if "evento" in grupo.columns:
            ev = grupo.assign(minuto=epoch_ms(grupo["timestamp"]) // 60000).groupby("minuto")["evento"].last()
            df["evento"] = ev.reindex(serie.index).ffill().to_numpy()
            df["evento_futuro"] = np.append(df["evento"].to_numpy()[horizonte:], [None] * horizonte)
        valido = df["observado"].to_numpy() & obs_futuro & etapa_estavel
        valido &= np.isfinite(df[FEATURES].to_numpy()).all(axis=1)
        partes.append(df[valido])
    dataset = pd.concat(partes, ignore_index=True)
    return dataset.sort_values(["minuto", "device_id"]).reset_index(drop=True)
