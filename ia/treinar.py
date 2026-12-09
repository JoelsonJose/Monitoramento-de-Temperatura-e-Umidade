"""Treino, avaliação e exportação do modelo de alerta antecipado do Manga Trace.

Etapas (todas automatizadas, na ordem):
  1. carregar leituras (simuladas por padrão; ou CSV real exportado da API);
  2. preparar série de 1 min e calcular features (comum.py);
  3. dividir no tempo: 2/3 iniciais para desenvolvimento, 1/3 final para teste;
  4. validação cruzada temporal (5 blocos, janela expansível) comparando
     persistência, tendência linear, Ridge, Random Forest, HistGradientBoosting e MLP;
  5. medir o impacto da engenharia de features;
  6. otimizar hiperparâmetros (busca aleatória com a mesma validação temporal);
  7. ajustar a margem de alerta (classe "vai sair da faixa" é minoritária);
  8. avaliar no teste: erro, alertas, episódios antecipados, análise de erros;
  9. exportar o modelo para o backend Node.js (JSON) + vetores de referência.

Uso:
    python treinar.py                     # dados simulados (gerados se não existirem)
    python treinar.py --dados leituras_reais.csv
    python treinar.py --rapido            # sem Random Forest/MLP e com busca curta
"""
from __future__ import annotations

import argparse
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import matplotlib
import matplotlib.dates
import numpy as np
import pandas as pd

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from sklearn.base import clone  # noqa: E402
from sklearn.ensemble import HistGradientBoostingRegressor, RandomForestRegressor  # noqa: E402
from sklearn.inspection import permutation_importance  # noqa: E402
from sklearn.linear_model import Ridge  # noqa: E402
from sklearn.model_selection import GridSearchCV, RandomizedSearchCV  # noqa: E402
from sklearn.neural_network import MLPRegressor  # noqa: E402
from sklearn.pipeline import Pipeline  # noqa: E402
from sklearn.preprocessing import StandardScaler  # noqa: E402

import comum as C  # noqa: E402

RAIZ = Path(__file__).resolve().parent
REPO = RAIZ.parent
DADOS_PADRAO = RAIZ / "dados" / "leituras_simuladas.csv.gz"
RESULTADOS = RAIZ / "resultados"
FIGURAS = RESULTADOS / "figuras"
DESTINO_MODELO = REPO / "backend" / "src" / "ia" / "modelo_previsao.json"
DESTINO_VETORES = REPO / "backend" / "src" / "ia" / "vetores_referencia.json"
VERSAO_MODELO = "1.0.0"
SEED = 2026

ALVOS = ["temperatura", "umidade"]
PREFIXO = {"temperatura": "t", "umidade": "u"}
UNIDADE = {"temperatura": "°C", "umidade": "p.p."}
GRADE_MARGEM = {"temperatura": np.round(np.arange(-0.5, 1.51, 0.1), 2),
                "umidade": np.round(np.arange(-2.0, 5.01, 0.5), 2)}

# Paleta (ordem categórica fixa; vermelho de status reservado para limites/alertas)
COR = {"azul": "#257de0", "laranja": "#f47230", "aqua": "#00b894", "amarelo": "#f2a600",
       "magenta": "#ee7fac", "verde": "#008a17", "violeta": "#6a4ce2"}
CRITICO, TINTA, TINTA2, GRADE, EIXO = "#dc3c3d", "#191919", "#666666", "#e7e7e7", "#c2c2c2"
COR_MODELO = {"Persistência": "#9c9c9c", "Tendência linear": COR["amarelo"], "Ridge": COR["azul"],
              "Random Forest": COR["aqua"], "HistGradientBoosting": COR["laranja"], "Rede neural (MLP)": COR["violeta"]}

PARAMETROS_HGB = {
    "learning_rate": [0.03, 0.05, 0.1, 0.2],
    "max_iter": [100, 200, 300],
    "max_leaf_nodes": [15, 31, 63],
    "min_samples_leaf": [20, 50, 100, 200],
    "l2_regularization": [0.0, 0.1, 1.0],
    "max_features": [0.5, 1.0],
}


# ==========================================================================
# Utilidades
# ==========================================================================
def mae(y, p):
    return float(np.mean(np.abs(np.asarray(y) - np.asarray(p))))


def rmse(y, p):
    return float(np.sqrt(np.mean((np.asarray(y) - np.asarray(p)) ** 2)))


def limites(etapa_estoque, alvo):
    est = np.asarray(etapa_estoque) == 1
    return (np.where(est, C.FAIXAS["estoque"][alvo][0], C.FAIXAS["pomar"][alvo][0]),
            np.where(est, C.FAIXAS["estoque"][alvo][1], C.FAIXAS["pomar"][alvo][1]))


def r(x, casas=3):
    return None if x is None or (isinstance(x, float) and np.isnan(x)) else round(float(x), casas)


def estilo():
    plt.rcParams.update({
        "font.family": ["Segoe UI", "DejaVu Sans", "sans-serif"], "font.size": 10,
        "axes.edgecolor": EIXO, "axes.labelcolor": TINTA2, "axes.titlecolor": TINTA,
        "axes.titlesize": 11, "axes.titleweight": "bold", "axes.grid": True, "grid.color": GRADE,
        "grid.linewidth": 0.6, "axes.spines.top": False, "axes.spines.right": False,
        "xtick.color": TINTA2, "ytick.color": TINTA2, "legend.frameon": False,
        "figure.dpi": 110, "savefig.dpi": 150, "savefig.bbox": "tight", "lines.linewidth": 1.6,
    })


def salvar(fig, nome):
    FIGURAS.mkdir(parents=True, exist_ok=True)
    fig.savefig(FIGURAS / nome)
    plt.close(fig)


# ==========================================================================
# 1-3. Dados, preparação e divisão temporal
# ==========================================================================
def carregar_leituras(caminho: Path) -> pd.DataFrame:
    if not caminho.exists():
        if caminho.resolve() != DADOS_PADRAO.resolve():
            raise SystemExit(f"Arquivo não encontrado: {caminho}")
        import simulador
        print("Gerando dados simulados (seed 2026)...")
        caminho.parent.mkdir(parents=True, exist_ok=True)
        simulador.gerar().to_csv(caminho, index=False)
    return pd.read_csv(caminho)


def dividir(ds, horizonte=C.HORIZONTE_MIN, frac=2 / 3):
    """Desenvolvimento = início; teste = fim. Amostras de desenvolvimento cujo
    alvo (t + horizonte) cairia no período de teste são descartadas."""
    t0, t1 = ds["minuto"].min(), ds["minuto"].max()
    corte = int(t0 + (t1 - t0) * frac)
    dev = ds[ds["minuto"] + horizonte < corte].reset_index(drop=True)
    teste = ds[ds["minuto"] >= corte].reset_index(drop=True)
    return dev, teste, corte


def folds_temporais(dev, n_folds=5, horizonte=C.HORIZONTE_MIN):
    """Janela expansível: o desenvolvimento é cortado em n_folds+1 blocos; o fold k
    treina nos blocos 0..k-1 e valida no bloco k (nunca com dados do futuro)."""
    limites_ = np.linspace(dev["minuto"].min(), dev["minuto"].max() + 1, n_folds + 2)
    minutos = dev["minuto"].to_numpy()
    folds = []
    for k in range(1, n_folds + 1):
        treino = np.where(minutos + horizonte < limites_[k])[0]
        val = np.where((minutos >= limites_[k]) & (minutos < limites_[k + 1]))[0]
        folds.append((treino, val))
    return folds


# ==========================================================================
# 4. Modelos candidatos e validação cruzada
# ==========================================================================
def candidatos(rapido=False):
    modelos = {
        "Persistência": "persistencia",
        "Tendência linear": "tendencia",
        "Ridge": Pipeline([("padronizar", StandardScaler()), ("modelo", Ridge(alpha=1.0))]),
        "HistGradientBoosting": HistGradientBoostingRegressor(early_stopping=False, random_state=SEED),
    }
    if not rapido:
        modelos["Random Forest"] = RandomForestRegressor(
            n_estimators=150, min_samples_leaf=10, max_features=0.5, n_jobs=-1, random_state=SEED)
        modelos["Rede neural (MLP)"] = Pipeline([
            ("padronizar", StandardScaler()),
            ("modelo", MLPRegressor(hidden_layer_sizes=(64, 32), alpha=1e-3, max_iter=300,
                                    early_stopping=True, n_iter_no_change=10, random_state=SEED)),
        ])
    return modelos


def prever_regra(regra, df, alvo, horizonte=C.HORIZONTE_MIN):
    if regra == "persistencia":
        return np.zeros(len(df))
    return df[f"{PREFIXO[alvo]}_inclinacao15"].to_numpy() * horizonte


def validar_cruzado(modelo, dev, folds, feats, alvo, horizonte=C.HORIZONTE_MIN):
    y = dev[f"alvo_{alvo}"].to_numpy()
    X = dev[feats].to_numpy()
    oof = np.full(len(dev), np.nan)
    linhas = []
    for k, (tr, va) in enumerate(folds, 1):
        inicio = time.perf_counter()
        if isinstance(modelo, str):
            p_tr = prever_regra(modelo, dev.iloc[tr], alvo, horizonte)
            p_va = prever_regra(modelo, dev.iloc[va], alvo, horizonte)
            segundos = 0.0
        else:
            ajustado = clone(modelo).fit(X[tr], y[tr])
            segundos = time.perf_counter() - inicio
            p_tr, p_va = ajustado.predict(X[tr]), ajustado.predict(X[va])
        oof[va] = p_va
        linhas.append({"fold": k, "dias_treino": round(dev["minuto"].iloc[tr].nunique() / 1440, 1),
                       "mae_treino": mae(y[tr], p_tr), "mae_validacao": mae(y[va], p_va), "segundos_treino": segundos})
    return pd.DataFrame(linhas), oof


def resumir_cv(tabela):
    return {"mae_validacao_media": r(tabela["mae_validacao"].mean(), 4),
            "mae_validacao_dp": r(tabela["mae_validacao"].std(ddof=0), 4),
            "mae_treino_media": r(tabela["mae_treino"].mean(), 4),
            "segundos_treino_medio": r(tabela["segundos_treino"].mean(), 2),
            "mae_por_fold": [r(v, 4) for v in tabela["mae_validacao"]]}


# ==========================================================================
# 7. Alertas: classe minoritária, margem e episódios
# ==========================================================================
TAXA_ALERTA_MAX = 0.20   # restrição operacional: alerta ativo em no máximo 20% do tempo dentro da faixa


def margem_por_linha(df, margem):
    """`margem` pode ser um número ou {'pomar': m, 'estoque': m}."""
    if isinstance(margem, dict):
        return np.where(df["etapa_estoque"].to_numpy() == 1, margem["estoque"], margem["pomar"])
    return np.full(len(df), float(margem))


def sinal_alerta(df, delta, alvo, margem):
    p = PREFIXO[alvo]
    atual = df[f"{p}_atual"].to_numpy()
    est = df["etapa_estoque"].to_numpy()
    lim_inf, lim_sup = limites(est, alvo)
    previsto = atual + np.asarray(delta)
    dentro = ~C.fora_da_faixa(atual, est, alvo)
    m = margem_por_linha(df, margem)
    alerta = (previsto < lim_inf + m) | (previsto > lim_sup - m)
    return dentro, alerta


def metricas_alerta(df, delta, alvo, margem=0.0):
    """Avaliado só onde o valor ATUAL está dentro da faixa: é aí que antecipar
    importa (fora da faixa a regra atual do sistema já mostra o problema)."""
    dentro, alerta = sinal_alerta(df, delta, alvo, margem)
    real = C.fora_da_faixa(df[f"{alvo}_futura"].to_numpy(), df["etapa_estoque"].to_numpy(), alvo)
    m = dentro & np.isfinite(np.asarray(delta, dtype=float))
    rr, aa = real[m], alerta[m]
    vp, fp = int((rr & aa).sum()), int((~rr & aa).sum())
    fn, vn = int((rr & ~aa).sum()), int((~rr & ~aa).sum())
    prec = vp / (vp + fp) if vp + fp else 0.0
    rec = vp / (vp + fn) if vp + fn else 0.0
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    f2 = 5 * prec * rec / (4 * prec + rec) if prec + rec else 0.0
    return {"margem": margem if isinstance(margem, dict) else r(margem, 2), "amostras": int(m.sum()), "positivos": vp + fn,
            "taxa_positivos": r((vp + fn) / max(1, m.sum()), 4), "vp": vp, "fp": fp, "fn": fn, "vn": vn,
            "precisao": r(prec), "recall": r(rec), "f1": r(f1), "f2": r(f2),
            "acuracia": r((vp + vn) / max(1, m.sum())), "taxa_alerta": r((vp + fp) / max(1, m.sum()), 4)}


def ajustar_margem(df, delta, alvo):
    """Uma margem por etapa: maior F2 (recall pesa 2x: perder uma excursão custa
    mais que um alarme falso) entre as margens que deixam o alerta ativo em no
    máximo 20% do tempo — acima disso o alerta vira ruído e é ignorado."""
    delta = np.asarray(delta)
    margens, curvas = {}, []
    for etapa, cod in (("pomar", 0), ("estoque", 1)):
        m = df["etapa_estoque"].to_numpy() == cod
        curva = [metricas_alerta(df[m], delta[m], alvo, mg) | {"etapa": etapa} for mg in GRADE_MARGEM[alvo]]
        viaveis = [c for c in curva if c["taxa_alerta"] <= TAXA_ALERTA_MAX]
        if viaveis:
            melhor = max(viaveis, key=lambda c: (c["f2"], -abs(c["margem"])))
        else:
            melhor = min(curva, key=lambda c: c["taxa_alerta"])
        margens[etapa] = melhor["margem"]
        curvas += curva
    return margens, pd.DataFrame(curvas)


def analisar_episodios(df, delta, alvo, margem, duracao_min=5, antecedencia=C.HORIZONTE_MIN):
    """Episódio = saída da faixa que dura >= 5 min depois de >= 30 min dentro.
    Antecipado = houve alerta nos 30 min anteriores ao início."""
    trabalho = df.assign(_delta=np.asarray(delta))
    episodios, falsos, dias = [], 0, 0.0
    minutos_alerta, minutos_dentro = 0, 0
    for dispositivo, g in trabalho.groupby("device_id"):
        g = g.sort_values("minuto")
        minutos = g["minuto"].to_numpy()
        dentro, alerta = sinal_alerta(g, g["_delta"].to_numpy(), alvo, margem)
        fora = ~dentro
        alerta = alerta & dentro
        minutos_alerta += int(alerta.sum())
        minutos_dentro += int(dentro.sum())
        pos = {int(m): i for i, m in enumerate(minutos)}
        i = 0
        while i < len(minutos):
            if not fora[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(minutos) and fora[j + 1] and minutos[j + 1] == minutos[j] + 1:
                j += 1
            inicio, duracao = int(minutos[i]), int(minutos[j] - minutos[i] + 1)
            antes = [pos[m] for m in range(inicio - antecedencia, inicio) if m in pos]
            novo = len(antes) >= 0.8 * antecedencia and not fora[antes].any() if antes else False
            if duracao >= duracao_min and novo:
                com_alerta = [int(minutos[k]) for k in antes if alerta[k]]
                episodios.append({
                    "device_id": dispositivo, "inicio_minuto": inicio, "duracao_min": duracao,
                    "etapa": "estoque" if g["etapa_estoque"].iloc[i] == 1 else "pomar",
                    "evento": g["evento"].iloc[i] if "evento" in g.columns else None,
                    "antecipado": bool(com_alerta),
                    "antecedencia_min": inicio - min(com_alerta) if com_alerta else 0,
                })
            i = j + 1
        inicios = np.where(alerta & ~np.r_[False, alerta[:-1]])[0]
        for k in inicios:
            t = int(minutos[k])
            if not any(fora[pos[m]] for m in range(t + 1, t + 46) if m in pos):
                falsos += 1
        dias += (minutos.max() - minutos.min() + 1) / 1440
    ep = pd.DataFrame(episodios)
    resumo = {"episodios": len(ep), "antecipados": int(ep["antecipado"].sum()) if len(ep) else 0,
              "taxa_antecipacao": r(ep["antecipado"].mean()) if len(ep) else None,
              "antecedencia_media_min": r(ep.loc[ep["antecipado"], "antecedencia_min"].mean(), 1) if len(ep) and ep["antecipado"].any() else 0,
              "alarmes_falsos_por_dia_dispositivo": r(falsos / dias, 2) if dias else None,
              "percentual_tempo_em_alerta": r(minutos_alerta / max(1, minutos_dentro), 3)}
    if len(ep) and ep["evento"].notna().any():
        resumo["por_evento"] = {ev: {"episodios": len(sub), "antecipados": int(sub["antecipado"].sum())}
                                for ev, sub in ep.groupby("evento")}
    return ep, resumo


# ==========================================================================
# 9. Exportação para o backend (Node.js)
# ==========================================================================
def exportar_hgb(modelo: HistGradientBoostingRegressor):
    arvores = []
    for (pred,) in modelo._predictors:
        nos = pred.nodes
        folha = nos["is_leaf"].astype(bool)
        arvores.append({
            "f": np.where(folha, -1, nos["feature_idx"]).astype(int).tolist(),
            "t": [0.0 if fl else float(v) for fl, v in zip(folha, nos["num_threshold"])],
            "l": nos["left"].astype(int).tolist(),
            "r": nos["right"].astype(int).tolist(),
            "v": [float(v) if fl else 0.0 for fl, v in zip(folha, nos["value"])],
        })
    return {"tipo": "arvores", "base": float(np.ravel(modelo._baseline_prediction)[0]), "arvores": arvores}


def exportar_linear(pipe: Pipeline):
    esc, rid = pipe.named_steps["padronizar"], pipe.named_steps["modelo"]
    coef = rid.coef_ / esc.scale_
    return {"tipo": "linear", "intercepto": float(rid.intercept_ - np.sum(coef * esc.mean_)),
            "coeficientes": coef.tolist()}


def prever_exportado(alvo_json, X):
    """Reimplementação simples da inferência do JSON (a mesma do previsao.js)."""
    X = np.asarray(X, dtype=float)
    if alvo_json["tipo"] == "linear":
        return alvo_json["intercepto"] + X @ np.asarray(alvo_json["coeficientes"])
    saida = np.full(len(X), alvo_json["base"])
    for arv in alvo_json["arvores"]:
        f, t, esq, dir_, v = arv["f"], arv["t"], arv["l"], arv["r"], arv["v"]
        for i, x in enumerate(X):
            no = 0
            while f[no] != -1:
                no = esq[no] if x[f[no]] <= t[no] else dir_[no]
            saida[i] += v[no]
    return saida


def vetores_referencia(leituras, teste, modelo_json, quantidade=150):
    """Casos que o teste do Node usa para provar que a produção calcula igual ao treino."""
    rng = np.random.default_rng(SEED)
    idx = rng.choice(len(teste), size=min(quantidade, len(teste)), replace=False)
    X = teste.iloc[idx][C.FEATURES].to_numpy()
    casos_modelo = [{"x": [float(v) for v in linha],
                     "temperatura": float(pt), "umidade": float(pu)}
                    for linha, pt, pu in zip(X, prever_exportado(modelo_json["alvos"]["temperatura"], X),
                                             prever_exportado(modelo_json["alvos"]["umidade"], X))]

    janelas = []
    especificacao = _janelas_exemplo(leituras, teste)
    for nome, dispositivo, fim, etapa, remover in especificacao:
        g = leituras[leituras["device_id"] == dispositivo]
        ms = C.epoch_ms(g["timestamp"])
        fim_ms = int(pd.Timestamp(fim).value // 10**6)
        sel = (ms > fim_ms - C.BUSCA_JANELA_MIN * 60000) & (ms <= fim_ms)
        if remover:
            sel &= ~((ms > fim_ms - remover[0] * 60000) & (ms <= fim_ms - remover[1] * 60000))
        janela = g[sel]
        serie = C.preparar_serie(janela[["timestamp", "temperature_c", "humidity_percent"]])
        feats = C.calcular_features(serie, etapa).iloc[[-1]]
        x = feats.to_numpy()
        janelas.append({
            "nome": nome, "etapa": etapa,
            "leituras": {"timestamp": janela["timestamp"].tolist(),
                         "temperature_c": janela["temperature_c"].astype(float).tolist(),
                         "humidity_percent": janela["humidity_percent"].astype(float).tolist()},
            "minuto_referencia": int(serie.index[-1]),
            "features": [float(v) for v in x[0]],
            "temperatura": float(prever_exportado(modelo_json["alvos"]["temperatura"], x)[0]),
            "umidade": float(prever_exportado(modelo_json["alvos"]["umidade"], x)[0]),
        })
    return {"features": C.FEATURES, "casos_modelo": casos_modelo, "janelas": janelas}


def _janelas_exemplo(leituras, teste):
    """Escolhe três janelas do teste: subida na câmara, tarde no pomar e câmara
    normal com uma lacuna curta (para exercitar a interpolação)."""
    def fim_de(minuto):
        return pd.Timestamp(int(minuto) * 60, unit="s", tz="UTC").isoformat() .replace("+00:00", "Z")

    escolhas = []
    camara = teste[teste["etapa_estoque"] == 1]
    pomar = teste[teste["etapa_estoque"] == 0]
    subida = camara[(camara["t_d15"] > 0.6) & (camara["t_atual"] < 13)]
    if len(subida):
        escolhas.append(("camara_subida", subida["device_id"].iloc[0], fim_de(subida["minuto"].iloc[0]) , "estoque", None))
    tarde = pomar[(pomar["t_atual"].between(28.5, 29.8)) & (pomar["t_d30"] > 0.4)]
    if len(tarde):
        escolhas.append(("pomar_tarde", tarde["device_id"].iloc[0], fim_de(tarde["minuto"].iloc[0]), "pomar", None))
    normal = camara[(camara["t_dp60"] < 0.6) & (camara["u_dp60"] < 1.2)]
    if len(normal):
        linha = normal.iloc[len(normal) // 2]
        escolhas.append(("camara_lacuna_curta", linha["device_id"], fim_de(linha["minuto"]), "estoque", (40, 37)))
    return escolhas


# ==========================================================================
# Figuras
# ==========================================================================
def fig_preparacao(leituras):
    g = leituras[leituras["device_id"] == leituras["device_id"].iloc[-1]].copy()
    g["ms"] = C.epoch_ms(g["timestamp"])
    # procura uma hora com pico espúrio para mostrar o efeito da mediana
    serie_bruta = g["temperature_c"].to_numpy()
    salto = np.abs(np.diff(serie_bruta, prepend=serie_bruta[0]))
    centro = int(np.argmax(np.where(salto > 4, 1, 0))) or len(g) // 2
    ini_ms = g["ms"].iloc[centro] - 30 * 60000
    trecho = g[(g["ms"] >= ini_ms) & (g["ms"] < ini_ms + 60 * 60000)]
    serie = C.preparar_serie(trecho)
    fig, ax = plt.subplots(figsize=(9, 3.4))
    ax.plot((trecho["ms"] - ini_ms) / 60000, trecho["temperature_c"], ".", ms=2.5, color="#9c9c9c", label="Leituras brutas (~4 s)")
    ax.plot((serie.index.to_numpy() * 60000 - ini_ms) / 60000 + 0.5, serie["temp"], color=COR["azul"], label="Série preparada (mediana por minuto)")
    ax.set_xlabel("minutos"); ax.set_ylabel("temperatura (°C)")
    ax.set_title("Preparação: a mediana por minuto remove picos espúrios do DHT11")
    ax.legend(loc="upper left")
    salvar(fig, "01_preparacao.png")


def fig_classes(dist):
    fig, axes = plt.subplots(1, 2, figsize=(9, 3.2))
    for ax, alvo in zip(axes, ALVOS):
        d = dist[alvo]
        ax.bar(["permanece dentro", "sai da faixa\nem 30 min"], [d["negativos"], d["positivos"]],
               color=[COR["azul"], CRITICO], width=0.55)
        for x, v in enumerate([d["negativos"], d["positivos"]]):
            ax.text(x, v, f"{v:,}".replace(",", ".") + f"\n({v / (d['negativos'] + d['positivos']):.1%})",
                    ha="center", va="bottom", color=TINTA, fontsize=9)
        ax.set_title(alvo.capitalize()); ax.set_ylim(0, max(d["negativos"], d["positivos"]) * 1.25)
        ax.set_ylabel("amostras (atual dentro da faixa)")
    fig.suptitle("Distribuição das classes no desenvolvimento", fontweight="bold", color=TINTA)
    fig.tight_layout()
    salvar(fig, "02_distribuicao_classes.png")


def fig_comparacao(resumo):
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.8))
    for ax, alvo in zip(axes, ALVOS):
        nomes = [n for n in COR_MODELO if (n, alvo) in resumo]
        medias = [resumo[(n, alvo)]["mae_validacao_media"] for n in nomes]
        dps = [resumo[(n, alvo)]["mae_validacao_dp"] for n in nomes]
        ax.barh(nomes, medias, xerr=dps, color=[COR_MODELO[n] for n in nomes], height=0.6,
                error_kw={"ecolor": TINTA2, "elinewidth": 1, "capsize": 3})
        for y, (v, dp) in enumerate(zip(medias, dps)):
            ax.text(v + dp, y, f"  {v:.3f}", va="center", ha="left", color=TINTA, fontsize=9)
        ax.invert_yaxis(); ax.set_xlabel(f"MAE na validação ({UNIDADE[alvo]}) — menor é melhor")
        ax.set_title(f"Δ {alvo} em 30 min"); ax.set_xlim(0, max(m + d for m, d in zip(medias, dps)) * 1.25)
        ax.grid(axis="y", visible=False)
    fig.suptitle("Comparação de abordagens (validação cruzada temporal, 5 folds; barra = desvio entre folds)",
                 fontweight="bold", color=TINTA, fontsize=10)
    fig.tight_layout()
    salvar(fig, "03_comparacao_modelos.png")


def fig_folds(tabelas):
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.6))
    for ax, alvo in zip(axes, ALVOS):
        for nome in ["Persistência", "Tendência linear", "Ridge", "HistGradientBoosting"]:
            t = tabelas.get((nome, alvo))
            if t is None:
                continue
            ax.plot(t["dias_treino"], t["mae_validacao"], marker="o", ms=5, color=COR_MODELO[nome], label=nome)
        ax.set_xlabel("dias de histórico no treino (por dispositivo)"); ax.set_ylabel(f"MAE validação ({UNIDADE[alvo]})")
        ax.set_title(f"Δ {alvo}: erro por fold")
    axes[0].legend(fontsize=8)
    fig.tight_layout()
    salvar(fig, "04_folds_curva_aprendizado.png")


def fig_margem(curvas, margens):
    fig, axes = plt.subplots(2, 2, figsize=(10, 6.2))
    for i, alvo in enumerate(ALVOS):
        for j, etapa in enumerate(("pomar", "estoque")):
            ax = axes[i, j]
            c = curvas[alvo][curvas[alvo]["etapa"] == etapa]
            ax.plot(c["margem"], c["recall"], color=COR["azul"], label="recall")
            ax.plot(c["margem"], c["precisao"], color=COR["laranja"], label="precisão")
            ax.plot(c["margem"], c["f2"], color=COR["aqua"], label="F2")
            ax.plot(c["margem"], c["taxa_alerta"], color="#9c9c9c", ls=":", label="tempo em alerta")
            ax.axhline(TAXA_ALERTA_MAX, color="#9c9c9c", lw=0.8)
            escolhida = margens[alvo][etapa]
            ax.axvline(escolhida, color=TINTA2, ls="--", lw=1)
            ax.text(escolhida, 0.93, f" escolhida = {escolhida:g}", color=TINTA, fontsize=8,
                    bbox=dict(facecolor="white", edgecolor="none", pad=1.5), zorder=4)
            ax.set_ylim(0, 1.02)
            ax.set_xlabel(f"margem de alerta ({UNIDADE[alvo]})")
            ax.set_title(f"{alvo.capitalize()} · {'câmara fria' if etapa == 'estoque' else 'pomar'}")
    alcas, rotulos = axes[0, 0].get_legend_handles_labels()
    fig.legend(alcas, rotulos, loc="upper center", ncol=4, fontsize=9, bbox_to_anchor=(0.5, 0.95))
    fig.suptitle("Ajuste do limiar de alerta (previsões fora da amostra, desenvolvimento; linha cinza = limite de 20% do tempo em alerta)",
                 fontweight="bold", color=TINTA, fontsize=10)
    fig.tight_layout(rect=[0, 0, 1, 0.92])
    salvar(fig, "05_ajuste_margem.png")


def fig_exemplo(teste, pred, alvo, margem, nome_arquivo, titulo, filtro):
    p = PREFIXO[alvo]
    g = teste[filtro(teste)].sort_values("minuto")
    if g.empty:
        return
    idx = g.index.to_numpy()
    tempo = pd.to_datetime((g["minuto"] + C.FUSO_OFFSET_MIN) * 60, unit="s")
    est = g["etapa_estoque"].iloc[0]
    lim_inf, lim_sup = C.FAIXAS["estoque" if est == 1 else "pomar"][alvo]
    atual = g[f"{p}_atual"].to_numpy()
    previsto = atual + pred[idx]
    dentro, alerta = sinal_alerta(g, pred[idx], alvo, margem)
    fig, ax = plt.subplots(figsize=(10, 4.4))
    ax.axhspan(lim_inf, lim_sup, color="#e5f2f1", zorder=0, label="faixa ideal da etapa")
    ax.plot(tempo, atual, color=COR["azul"], label="medido (mediana do minuto)")
    ax.plot(tempo + pd.Timedelta(minutes=C.HORIZONTE_MIN), previsto, color=COR["laranja"],
            label="previsto pelo modelo (desenhado no instante-alvo, t+30)")
    marcas = alerta & dentro
    ax.scatter(tempo[marcas], atual[marcas], s=14, color=CRITICO, zorder=3, label="alerta emitido (ainda dentro da faixa)")
    ax.set_ylabel(f"{alvo} ({'°C' if alvo == 'temperatura' else '%'})"); ax.set_title(titulo)
    ax.set_xlabel("horário local (UTC-3)")
    ax.xaxis.set_major_formatter(matplotlib.dates.DateFormatter("%d/%m %H:%M"))
    ax.legend(fontsize=8, loc="upper center", bbox_to_anchor=(0.5, -0.2), ncol=4, frameon=False)
    fig.tight_layout()
    salvar(fig, nome_arquivo)


def fig_importancia(importancias):
    fig, axes = plt.subplots(1, 2, figsize=(10, 4))
    for ax, alvo in zip(axes, ALVOS):
        imp = importancias[alvo].head(10)[::-1]
        ax.barh(imp.index, imp.values, color=COR["azul"], height=0.6)
        ax.set_xlabel(f"aumento do MAE ao embaralhar ({UNIDADE[alvo]})"); ax.set_title(f"Δ {alvo}: 10 features mais úteis")
        ax.grid(axis="y", visible=False)
    fig.tight_layout()
    salvar(fig, "07_importancia_features.png")


def fig_erros_evento(erros):
    if erros is None or erros.empty:
        return
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.8))
    for ax, alvo in zip(axes, ALVOS):
        e = erros[erros["alvo"] == alvo].sort_values("mae_modelo")
        y = np.arange(len(e))
        ax.barh(y - 0.18, e["mae_persistencia"], height=0.34, color="#9c9c9c", label="Persistência")
        ax.barh(y + 0.18, e["mae_modelo"], height=0.34, color=COR["laranja"], label="Modelo final")
        ax.set_yticks(y, e["evento"]); ax.set_xlabel(f"MAE no teste ({UNIDADE[alvo]})")
        ax.set_title(f"Δ {alvo}: erro por situação"); ax.grid(axis="y", visible=False)
    axes[0].legend(fontsize=8, loc="lower right")
    fig.tight_layout()
    salvar(fig, "08_erro_por_evento.png")


def fig_horizonte(horizontes):
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.4))
    for ax, alvo in zip(axes, ALVOS):
        h = [x for x in horizontes if x["alvo"] == alvo]
        hs = [x["horizonte_min"] for x in h]
        for chave, nome in (("mae_persistencia", "Persistência"), ("mae_tendencia", "Tendência linear"), ("mae_modelo", "HistGradientBoosting")):
            ax.plot(hs, [x[chave] for x in h], marker="o", ms=5, color=COR_MODELO[nome], label=nome)
        ax.set_xticks(hs); ax.set_xlabel("horizonte da previsão (min)"); ax.set_ylabel(f"MAE no teste ({UNIDADE[alvo]})")
        ax.set_title(f"Δ {alvo}: quanto mais longe, maior o erro")
    axes[0].legend(fontsize=8)
    fig.tight_layout()
    salvar(fig, "09_horizonte.png")


# ==========================================================================
# Execução
# ==========================================================================
def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dados", default=str(DADOS_PADRAO))
    parser.add_argument("--rapido", action="store_true")
    parser.add_argument("--iteracoes-busca", type=int, default=20)
    parser.add_argument("--sem-exportar", action="store_true", help="não sobrescreve o modelo do backend")
    args = parser.parse_args(argv)
    estilo()
    t_inicio = time.perf_counter()
    RESULTADOS.mkdir(parents=True, exist_ok=True)

    # ---------------------------------------------------------------- dados
    leituras = carregar_leituras(Path(args.dados))
    origem = "simulados" if "evento" in leituras.columns else "reais"
    print(f"[1] {len(leituras):,} leituras ({origem}) de {leituras['device_id'].nunique()} dispositivo(s)")
    ds = C.montar_dataset(leituras)
    dev, teste, corte = dividir(ds)
    folds = folds_temporais(dev)
    fig_preparacao(leituras)
    print(f"[2] {len(ds):,} amostras de 1 min | desenvolvimento {len(dev):,} | teste {len(teste):,}")

    resumo_dados = {
        "origem": origem,
        "arquivo": Path(args.dados).name,
        "leituras_brutas": int(len(leituras)),
        "dispositivos": sorted(leituras["device_id"].unique().tolist()),
        "inicio": str(leituras["timestamp"].min()), "fim": str(leituras["timestamp"].max()),
        "amostras_1min": int(len(ds)), "amostras_desenvolvimento": int(len(dev)), "amostras_teste": int(len(teste)),
        "corte_teste_utc": pd.Timestamp(corte * 60, unit="s", tz="UTC").isoformat(),
        "dias_desenvolvimento": r((dev["minuto"].max() - dev["minuto"].min()) / 1440, 1),
        "dias_teste": r((teste["minuto"].max() - teste["minuto"].min()) / 1440, 1),
        "minutos_sem_leitura_pct": r(100 * (1 - C.preparar_serie(leituras[leituras["device_id"] == leituras["device_id"].iloc[0]])["observado"].mean()), 2),
        "features": C.FEATURES,
    }

    # Distribuição das classes (atual dentro -> sai da faixa em 30 min)
    dist = {}
    for alvo in ALVOS:
        m = metricas_alerta(dev, np.zeros(len(dev)), alvo, 0.0)
        dist[alvo] = {"positivos": m["positivos"], "negativos": m["amostras"] - m["positivos"],
                      "taxa_positivos": m["taxa_positivos"],
                      "acuracia_de_nunca_alertar": r(1 - m["taxa_positivos"])}
        for etapa, cod in (("pomar", 0), ("estoque", 1)):
            me = metricas_alerta(dev[dev["etapa_estoque"] == cod], np.zeros((dev["etapa_estoque"] == cod).sum()), alvo, 0.0)
            dist[alvo][f"taxa_positivos_{etapa}"] = me["taxa_positivos"]
    fig_classes(dist)

    # ---------------------------------------------------- comparação (CV)
    print("[3] Validação cruzada temporal dos candidatos...")
    tabelas, oofs, resumo_cv = {}, {}, {}
    for alvo in ALVOS:
        for nome, modelo in candidatos(args.rapido).items():
            tab, oof = validar_cruzado(modelo, dev, folds, C.FEATURES, alvo)
            tabelas[(nome, alvo)], oofs[(nome, alvo)] = tab, oof
            resumo_cv[(nome, alvo)] = resumir_cv(tab)
            val = ~np.isnan(oof)
            resumo_cv[(nome, alvo)]["alerta_margem0"] = metricas_alerta(dev[val], oof[val], alvo, 0.0)
            print(f"    {alvo:11s} {nome:22s} MAE val {resumo_cv[(nome, alvo)]['mae_validacao_media']:.4f} "
                  f"± {resumo_cv[(nome, alvo)]['mae_validacao_dp']:.4f} | treino {resumo_cv[(nome, alvo)]['mae_treino_media']:.4f}")
    fig_comparacao(resumo_cv)
    fig_folds(tabelas)
    pd.concat([t.assign(modelo=n, alvo=a) for (n, a), t in tabelas.items()]).to_csv(
        RESULTADOS / "cv_por_fold.csv", index=False, lineterminator="\n")

    # ------------------------------------------- impacto das features (CV)
    print("[4] Impacto da engenharia de features...")
    impacto_fe = []
    base_hgb = HistGradientBoostingRegressor(early_stopping=False, random_state=SEED)
    base_ridge = Pipeline([("padronizar", StandardScaler()), ("modelo", Ridge(alpha=1.0))])
    for alvo in ALVOS:
        for nome, modelo in (("Ridge", base_ridge), ("HistGradientBoosting", base_hgb)):
            for conjunto, feats in (("brutas (5)", C.FEATURES_BRUTAS), (f"engenheiradas ({len(C.FEATURES)})", C.FEATURES)):
                tab, oof = validar_cruzado(modelo, dev, folds, feats, alvo)
                val = ~np.isnan(oof)
                al = metricas_alerta(dev[val], oof[val], alvo, 0.0)
                impacto_fe.append({"alvo": alvo, "modelo": nome, "features": conjunto,
                                   "mae_validacao": r(tab["mae_validacao"].mean(), 4),
                                   "recall_alerta": al["recall"], "precisao_alerta": al["precisao"]})
    pd.DataFrame(impacto_fe).to_csv(RESULTADOS / "impacto_features.csv", index=False, lineterminator="\n")

    # --------------------------------------------------------- otimização
    print("[5] Otimização de hiperparâmetros (busca aleatória + CV temporal)...")
    n_iter = 4 if args.rapido else args.iteracoes_busca
    melhores, otimizacao = {}, {}
    for alvo in ALVOS:
        X, y = dev[C.FEATURES].to_numpy(), dev[f"alvo_{alvo}"].to_numpy()
        busca = RandomizedSearchCV(HistGradientBoostingRegressor(early_stopping=False, random_state=SEED),
                                   PARAMETROS_HGB, n_iter=n_iter, scoring="neg_mean_absolute_error",
                                   cv=folds, random_state=SEED, n_jobs=1, refit=False, return_train_score=True)
        busca.fit(X, y)
        res = pd.DataFrame(busca.cv_results_)
        res.to_csv(RESULTADOS / f"busca_hgb_{alvo}.csv", index=False, lineterminator="\n")
        melhores[alvo] = busca.best_params_
        melhor = res.loc[busca.best_index_]
        grade_ridge = GridSearchCV(base_ridge, {"modelo__alpha": [0.01, 0.1, 1, 10, 100]}, cv=folds,
                                   scoring="neg_mean_absolute_error").fit(X, y)
        otimizacao[alvo] = {
            "parametros_avaliados": {k: v for k, v in PARAMETROS_HGB.items()},
            "estrategia": f"RandomizedSearchCV, {n_iter} combinações × 5 folds temporais",
            "padrao_mae_cv": resumo_cv[("HistGradientBoosting", alvo)]["mae_validacao_media"],
            "padrao_dp_cv": resumo_cv[("HistGradientBoosting", alvo)]["mae_validacao_dp"],
            "otimizado_mae_cv": r(-melhor["mean_test_score"], 4),
            "otimizado_dp_cv": r(melhor["std_test_score"], 4),
            "otimizado_mae_treino": r(-melhor["mean_train_score"], 4),
            "melhores_parametros": {k: (float(v) if isinstance(v, (float, np.floating)) else int(v)) for k, v in busca.best_params_.items()},
            "ridge_melhor_alpha": float(grade_ridge.best_params_["modelo__alpha"]),
            "ridge_mae_cv": r(-grade_ridge.best_score_, 4),
        }
        print(f"    {alvo}: padrão {otimizacao[alvo]['padrao_mae_cv']} -> otimizado {otimizacao[alvo]['otimizado_mae_cv']} {busca.best_params_}")

    # --------------------------------- modelo final: OOF, margem e intervalo
    print("[6] Margem de alerta, intervalos e avaliação no teste...")
    finais, margens, curvas, intervalos, oof_final = {}, {}, {}, {}, {}
    regras = {}
    for alvo in ALVOS:
        modelo = HistGradientBoostingRegressor(early_stopping=False, random_state=SEED, **melhores[alvo])
        tab, oof = validar_cruzado(modelo, dev, folds, C.FEATURES, alvo)
        oof_final[alvo] = oof
        val = ~np.isnan(oof)
        margens[alvo], curvas[alvo] = ajustar_margem(dev[val], oof[val], alvo)
        # margens das alternativas simples, ajustadas pelo mesmo critério (justo)
        regras[alvo] = {}
        for nome, regra in (("Persistência", "persistencia"), ("Tendência linear", "tendencia")):
            delta = prever_regra(regra, dev[val], alvo)
            regras[alvo][nome] = ajustar_margem(dev[val], delta, alvo)[0]
        res = dev.loc[val, f"alvo_{alvo}"].to_numpy() - oof[val]
        intervalos[alvo] = {}
        for etapa, cod in (("pomar", 0), ("estoque", 1)):
            m = dev.loc[val, "etapa_estoque"].to_numpy() == cod
            intervalos[alvo][etapa] = [r(np.quantile(res[m], 0.05), 4), r(np.quantile(res[m], 0.95), 4)]
        finais[alvo] = modelo.fit(dev[C.FEATURES].to_numpy(), dev[f"alvo_{alvo}"].to_numpy())
    fig_margem(curvas, margens)

    # ------------------------------------------------------------ teste
    avaliacao, pred_teste, episodios_teste = {}, {}, []
    modelos_teste, complexidade = {}, {}
    for alvo in ALVOS:
        y = teste[f"alvo_{alvo}"].to_numpy()
        X = teste[C.FEATURES].to_numpy()
        X_dev, y_dev = dev[C.FEATURES].to_numpy(), dev[f"alvo_{alvo}"].to_numpy()
        ajustados = {
            "Ridge": clone(base_ridge).set_params(modelo__alpha=otimizacao[alvo]["ridge_melhor_alpha"]).fit(X_dev, y_dev),
            "HistGradientBoosting (padrão)": clone(base_hgb).fit(X_dev, y_dev),
            "HistGradientBoosting (otimizado)": finais[alvo],
        }
        if not args.rapido:
            extras = candidatos()
            ajustados["Random Forest"] = clone(extras["Random Forest"]).fit(X_dev, y_dev)
            ajustados["Rede neural (MLP)"] = clone(extras["Rede neural (MLP)"]).fit(X_dev, y_dev)
        modelos_teste[alvo] = {
            "Persistência": prever_regra("persistencia", teste, alvo),
            "Tendência linear": prever_regra("tendencia", teste, alvo),
        }
        complexidade[alvo] = {}
        for nome, modelo in ajustados.items():
            inicio = time.perf_counter()
            modelos_teste[alvo][nome] = modelo.predict(X)
            info = {"microssegundos_por_previsao": r((time.perf_counter() - inicio) / len(X) * 1e6, 2)}
            if isinstance(modelo, HistGradientBoostingRegressor):
                info |= {"arvores": len(modelo._predictors), "nos": int(sum(p[0].nodes.shape[0] for p in modelo._predictors))}
            elif isinstance(modelo, RandomForestRegressor):
                info |= {"arvores": len(modelo.estimators_), "nos": int(sum(e.tree_.node_count for e in modelo.estimators_))}
            else:
                final = modelo.named_steps["modelo"]
                if isinstance(final, MLPRegressor):
                    info["parametros"] = int(sum(c.size for c in final.coefs_) + sum(b.size for b in final.intercepts_))
                else:
                    info["parametros"] = int(final.coef_.size + 1)
            complexidade[alvo][nome] = info
        pred = modelos_teste[alvo]["HistGradientBoosting (otimizado)"]
        pred_teste[alvo] = pred
        linhas = {}
        for nome, p in modelos_teste[alvo].items():
            linha = {"mae": r(mae(y, p), 4), "rmse": r(rmse(y, p), 4)}
            for etapa, cod in (("pomar", 0), ("estoque", 1)):
                m = teste["etapa_estoque"].to_numpy() == cod
                linha[f"mae_{etapa}"] = r(mae(y[m], p[m]), 4)
            linhas[nome] = linha
        persist = linhas["Persistência"]["mae"]
        for linha in linhas.values():
            linha["ganho_vs_persistencia"] = r(1 - linha["mae"] / persist, 3)

        alertas = {
            "Regra atual (reativa)": {"amostras": None, "recall": 0.0, "precisao": None,
                                       "nota": "só sinaliza depois que a leitura já saiu da faixa"},
            "Proximidade do limite (persistência + margem)": metricas_alerta(teste, modelos_teste[alvo]["Persistência"], alvo, regras[alvo]["Persistência"]),
            "Tendência linear + margem": metricas_alerta(teste, modelos_teste[alvo]["Tendência linear"], alvo, regras[alvo]["Tendência linear"]),
            "Modelo sem ajuste de margem": metricas_alerta(teste, pred, alvo, 0.0),
            "Modelo com margem ajustada": metricas_alerta(teste, pred, alvo, margens[alvo]),
        }
        episodios = {}
        for nome, delta, margem in (
            ("Proximidade do limite (persistência + margem)", modelos_teste[alvo]["Persistência"], regras[alvo]["Persistência"]),
            ("Tendência linear + margem", modelos_teste[alvo]["Tendência linear"], regras[alvo]["Tendência linear"]),
            ("Modelo com margem ajustada", pred, margens[alvo]),
        ):
            ep, resumo_ep = analisar_episodios(teste, delta, alvo, margem)
            por_etapa = {}
            if len(ep):
                for etapa, sub in ep.groupby("etapa"):
                    por_etapa[etapa] = {"episodios": len(sub), "antecipados": int(sub["antecipado"].sum()),
                                        "antecedencia_media_min": r(sub.loc[sub["antecipado"], "antecedencia_min"].mean(), 1) if sub["antecipado"].any() else 0}
            resumo_ep["por_etapa"] = por_etapa
            episodios[nome] = resumo_ep
            if nome == "Modelo com margem ajustada" and len(ep):
                episodios_teste.append(ep.assign(alvo=alvo))

        res_teste = y - pred
        cobertura = {}
        for etapa, cod in (("pomar", 0), ("estoque", 1)):
            m = teste["etapa_estoque"].to_numpy() == cod
            lo, hi = intervalos[alvo][etapa]
            cobertura[etapa] = r(np.mean((res_teste[m] >= lo) & (res_teste[m] <= hi)))
        avaliacao[alvo] = {"regressao": linhas, "alertas": alertas, "episodios": episodios,
                           "intervalo_90": intervalos[alvo], "cobertura_intervalo_teste": cobertura,
                           "margem_alerta": margens[alvo], "margens_alternativas": regras[alvo]}
        print(f"    {alvo}: MAE teste modelo {linhas['HistGradientBoosting (otimizado)']['mae']} vs persistência {persist} | "
              f"recall {alertas['Modelo com margem ajustada']['recall']} precisão {alertas['Modelo com margem ajustada']['precisao']}")

    episodios_df = pd.concat(episodios_teste) if episodios_teste else pd.DataFrame()
    if len(episodios_df):
        episodios_df.to_csv(RESULTADOS / "episodios_teste.csv", index=False, lineterminator="\n")

    # ----------------------------------------------- análise de erros
    erros_evento, maiores_erros = None, []
    if "evento_futuro" in teste.columns:
        linhas = []
        for alvo in ALVOS:
            y = teste[f"alvo_{alvo}"].to_numpy()
            for evento, sub in teste.groupby("evento_futuro"):
                idx = sub.index.to_numpy()
                if len(idx) < 30:
                    continue
                linhas.append({"alvo": alvo, "evento": evento, "amostras": len(idx),
                               "mae_persistencia": r(mae(y[idx], 0), 4), "mae_modelo": r(mae(y[idx], pred_teste[alvo][idx]), 4)})
        erros_evento = pd.DataFrame(linhas)
        erros_evento.to_csv(RESULTADOS / "erro_por_evento.csv", index=False, lineterminator="\n")
    for alvo in ALVOS:
        erro = np.abs(teste[f"alvo_{alvo}"].to_numpy() - pred_teste[alvo])
        for i in np.argsort(erro)[::-1][:5]:
            linha = teste.iloc[i]
            maiores_erros.append({
                "alvo": alvo, "device_id": linha["device_id"],
                "hora_local": str(pd.Timestamp((linha["minuto"] + C.FUSO_OFFSET_MIN) * 60, unit="s")),
                "evento_no_alvo": linha.get("evento_futuro"), "delta_real": r(linha[f"alvo_{alvo}"], 2),
                "delta_previsto": r(pred_teste[alvo][i], 2)})
    hora = (np.mod(teste["minuto"].to_numpy() + C.FUSO_OFFSET_MIN, 1440) // 60).astype(int)
    erro_hora = {alvo: {int(h): r(mae(teste[f"alvo_{alvo}"].to_numpy()[hora == h], pred_teste[alvo][hora == h]), 4)
                        for h in range(24) if (hora == h).any()} for alvo in ALVOS}

    importancias = {}
    for alvo in ALVOS:
        imp = permutation_importance(finais[alvo], teste[C.FEATURES].to_numpy(), teste[f"alvo_{alvo}"].to_numpy(),
                                     scoring="neg_mean_absolute_error", n_repeats=5, random_state=SEED)
        importancias[alvo] = pd.Series(imp.importances_mean, index=C.FEATURES).sort_values(ascending=False)
    fig_importancia(importancias)
    fig_erros_evento(erros_evento)

    # Figuras de exemplo (episódios reais do teste)
    camara = teste["etapa_estoque"] == 1
    if "evento_futuro" in teste.columns:
        falhas = teste[camara & (teste["evento_futuro"] == "falha_compressor")]
        if len(falhas):
            m0 = falhas["minuto"].min()
            fig_exemplo(teste, pred_teste["temperatura"], "temperatura", margens["temperatura"], "06a_exemplo_falha_compressor.png",
                        "Câmara fria (teste): falha de compressor — o alerta aparece antes de passar de 13 °C",
                        lambda d, m0=m0: (d["etapa_estoque"] == 1) & d["minuto"].between(m0 - 120, m0 + 150))
        umid = teste[camara & (teste["evento_futuro"] == "falha_umidificador")]
        if len(umid):
            m0 = umid["minuto"].min()
            fig_exemplo(teste, pred_teste["umidade"], "umidade", margens["umidade"], "06b_exemplo_umidificador.png",
                        "Câmara fria (teste): umidificador parado — a queda NÃO foi antecipada (limite do DHT11)",
                        lambda d, m0=m0: (d["etapa_estoque"] == 1) & d["minuto"].between(m0 - 120, m0 + 300))
    pomar_teste = teste[teste["etapa_estoque"] == 0]
    if len(pomar_teste):
        m0 = pomar_teste["minuto"].min() + 1440 + 6 * 60
        fig_exemplo(teste, pred_teste["temperatura"], "temperatura", margens["temperatura"], "06c_exemplo_pomar.png",
                    "Pomar (teste): um dia completo — alertas antes de passar de 30 °C pela manhã",
                    lambda d, m0=m0: (d["etapa_estoque"] == 0) & d["minuto"].between(m0, m0 + 1440))

    # --------------------------------------------- horizonte da previsão
    print("[7] Sensibilidade ao horizonte...")
    horizontes = []
    for h in (10, 30, 60):
        ds_h = C.montar_dataset(leituras, horizonte=h)
        dev_h, teste_h, _ = dividir(ds_h, horizonte=h)
        for alvo in ALVOS:
            y = teste_h[f"alvo_{alvo}"].to_numpy()
            m = HistGradientBoostingRegressor(early_stopping=False, random_state=SEED, **melhores[alvo]).fit(
                dev_h[C.FEATURES].to_numpy(), dev_h[f"alvo_{alvo}"].to_numpy())
            horizontes.append({"horizonte_min": h, "alvo": alvo, "mae_persistencia": r(mae(y, 0), 4),
                               "mae_tendencia": r(mae(y, prever_regra("tendencia", teste_h, alvo, h)), 4),
                               "mae_modelo": r(mae(y, m.predict(teste_h[C.FEATURES].to_numpy())), 4)})
    fig_horizonte(horizontes)

    # -------------------------------------- modelo de produção e exportação
    print("[8] Exportando modelo de produção...")
    modelo_json = {
        "formato": "manga-trace-previsao/1",
        "versao": VERSAO_MODELO,
        "gerado_em": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "algoritmo": "HistGradientBoostingRegressor (scikit-learn), um modelo por variável",
        "horizonte_min": C.HORIZONTE_MIN, "janela_min": C.JANELA_MIN, "busca_janela_min": C.BUSCA_JANELA_MIN,
        "max_lacuna_min": C.MAX_LACUNA_MIN, "fuso_offset_min": C.FUSO_OFFSET_MIN,
        "limites_fisicos": {k: list(v) for k, v in C.LIMITES_FISICOS.items()},
        "faixas": {e: {v: list(f) for v, f in d.items()} for e, d in C.FAIXAS.items()},
        "features": C.FEATURES,
        "dados_treino": {k: resumo_dados[k] for k in ("origem", "arquivo", "inicio", "fim", "dispositivos")} | {
            "amostras": int(len(ds)),
            "observacao": "Modelo de produção re-treinado com desenvolvimento + teste após a avaliação; métricas abaixo são do teste (dados não vistos)."},
        "alvos": {},
    }
    for alvo in ALVOS:
        producao = HistGradientBoostingRegressor(early_stopping=False, random_state=SEED, **melhores[alvo]).fit(
            ds[C.FEATURES].to_numpy(), ds[f"alvo_{alvo}"].to_numpy())
        exportado = exportar_hgb(producao)
        amostra = ds[C.FEATURES].to_numpy()[:: max(1, len(ds) // 400)]
        diferenca = np.max(np.abs(prever_exportado(exportado, amostra) - producao.predict(amostra)))
        assert diferenca < 1e-9, f"exportação divergente ({diferenca})"
        alerta_teste = avaliacao[alvo]["alertas"]["Modelo com margem ajustada"]
        exportado.update({
            "intervalo_90": intervalos[alvo], "margem_alerta": margens[alvo],
            "metricas_teste": {"mae": avaliacao[alvo]["regressao"]["HistGradientBoosting (otimizado)"]["mae"],
                               "mae_persistencia": avaliacao[alvo]["regressao"]["Persistência"]["mae"],
                               "recall_alerta": alerta_teste["recall"], "precisao_alerta": alerta_teste["precisao"]},
        })
        modelo_json["alvos"][alvo] = exportado
    if not args.sem_exportar:
        DESTINO_MODELO.parent.mkdir(parents=True, exist_ok=True)
        DESTINO_MODELO.write_text(json.dumps(modelo_json, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        vetores = vetores_referencia(leituras, teste, modelo_json)
        DESTINO_VETORES.write_text(json.dumps(vetores, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"    {DESTINO_MODELO.relative_to(REPO)} ({DESTINO_MODELO.stat().st_size / 1024:.0f} KB), "
              f"{len(vetores['janelas'])} janelas de referência")

    # ------------------------------------------------------- relatório
    metricas = {
        "gerado_em": modelo_json["gerado_em"], "versao_modelo": VERSAO_MODELO,
        "dados": resumo_dados, "distribuicao_classes": dist,
        "comparacao_cv": {f"{a}|{n}": v for (n, a), v in resumo_cv.items()},
        "impacto_features": impacto_fe, "otimizacao": otimizacao, "avaliacao_teste": avaliacao,
        "complexidade": complexidade,
        "horizontes": horizontes, "maiores_erros": maiores_erros, "erro_por_hora_local": erro_hora,
        "erro_por_evento": erros_evento.to_dict(orient="records") if erros_evento is not None else None,
        "importancia_features": {a: {k: r(v, 4) for k, v in importancias[a].head(12).items()} for a in ALVOS},
        "tempo_execucao_s": r(time.perf_counter() - t_inicio, 1),
    }
    (RESULTADOS / "metricas.json").write_text(json.dumps(metricas, ensure_ascii=False, indent=2) + "\n",
                                             encoding="utf-8", newline="\n")
    print(f"[ok] resultados em {RESULTADOS.relative_to(REPO)} ({metricas['tempo_execucao_s']} s)")
    return metricas


if __name__ == "__main__":
    main()
