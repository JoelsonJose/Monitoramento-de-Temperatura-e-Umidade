"""Monta e executa o notebook de evidências (notebook_alerta_antecipado.ipynb).

    python gerar_notebook.py            # monta e executa (~8 min; roda o pipeline completo)
    python gerar_notebook.py --sem-executar
"""
import argparse
from pathlib import Path

import nbformat as nbf

RAIZ = Path(__file__).resolve().parent
SAIDA = RAIZ / "notebook_alerta_antecipado.ipynb"

CELULAS = [
    ("md", """# Manga Trace — Alerta antecipado de saída da faixa ideal

**Projeto Integrador · 2ª unidade (Inteligência Artificial)**

O sistema já calcula, depois do fato, quanto tempo cada lote ficou dentro das faixas ideais (regra dos 70% do Selo de
Qualidade). Esta etapa acrescenta uma IA que **prevê a temperatura e a umidade 30 minutos à frente** e avisa
**antes** de a leitura sair da faixa da etapa (pomar ou câmara fria), para que o produtor ou o responsável pela câmara
possa agir a tempo de proteger o lote e o selo.

* Abordagem: **aprendizado supervisionado (regressão)** com *feature engineering* temporal, *pipeline*, comparação de
  modelos, validação cruzada temporal, otimização de hiperparâmetros e tratamento da classe minoritária
  (ajuste do limiar de alerta).
* Modelo final: `HistGradientBoostingRegressor` (um por variável), exportado em JSON e executado dentro da API Node.js
  (`GET /api/v1/devices/:id/previsao`) e no painel React.
* **Dados simulados**: a coleta física da prévia tem 100 leituras (~8 min, sem nenhuma saída de faixa). O simulador
  reproduz a física do pomar e da câmara fria e as imperfeições do DHT11. Os números abaixo valem para esses dados; o
  mesmo pipeline roda com leituras reais (`exportar_leituras.py` → `treinar.py --dados ...`).

Documentação completa: `docs/ia/documentacao_tecnica_2a_unidade.md`."""),
    ("code", """import json, sys, warnings
from pathlib import Path
import numpy as np, pandas as pd
from IPython.display import Image, display, Markdown
warnings.filterwarnings("ignore")
sys.path.insert(0, str(Path.cwd()))
import comum as C, simulador, treinar
pd.set_option("display.width", 160); pd.set_option("display.max_columns", 30)
FIG = Path("resultados/figuras")
def mostrar(nome, largura=900):
    display(Image(filename=str(FIG / nome), width=largura))"""),
    ("md", """## 1. Dados utilizados

Mesmo formato da tabela `readings` (`device_id, sequence, timestamp, temperature_c, humidity_percent`), mais a `etapa`
(que no sistema vem do lote: antes da colheita = pomar; depois = câmara fria). A coluna `evento` é o rótulo verdadeiro
do cenário simulado e **só é usada na análise de erros** — não existe em produção e nunca entra no modelo.

Informações descartadas: `luminosity_lux` (o LDR não está em todas as placas e a regra de luz não é o foco do alerta),
`sequence`, `received_at` e `device_id` (identificadores, sem relação física com o futuro da série)."""),
    ("code", """caminho = treinar.DADOS_PADRAO
leituras = treinar.carregar_leituras(caminho)
print(f"{len(leituras):,} leituras de {leituras.device_id.nunique()} dispositivos, de {leituras.timestamp.min()} a {leituras.timestamp.max()}")
display(leituras.head())
display(leituras.groupby(["device_id", "evento"]).size().unstack(0).fillna(0).astype(int))"""),
    ("md", """## 2. Preparação

1. descarta leituras ausentes e fisicamente impossíveis;
2. agrega por minuto com a **mediana** (o DHT11 lê a cada 4 s; a mediana remove picos espúrios isolados);
3. cria os minutos sem leitura e **interpola lacunas de até 5 min** (quedas curtas de Wi-Fi). Lacunas maiores ficam
   vazias e as janelas que as contêm não geram previsão — a API responde "dados insuficientes" em vez de inventar."""),
    ("code", """for disp, g in leituras.groupby("device_id"):
    s = C.preparar_serie(g)
    print(f"{disp}: {len(g):,} leituras -> {len(s):,} minutos | sem leitura: {100*(1-s.observado.mean()):.2f}% | "
          f"ainda vazios após interpolar: {100*s.temp.isna().mean():.2f}%")
mostrar("01_preparacao.png")"""),
    ("md", """## 3. Feature engineering

Para cada minuto *t* são calculadas 29 features usando **somente** os minutos *t−60 … t* (nada do futuro):

| grupo | features (temperatura `t_*` e umidade `u_*`) | por que ajudam |
|---|---|---|
| nível | `atual` | ponto de partida |
| variação | `d5, d15, d30, d60` (atual − valor k min atrás) | velocidade de aquecimento/secagem |
| tendência | `inclinacao15` (reta de mínimos quadrados) | direção recente, robusta a ruído |
| contexto | `media15_rel, media60_rel, dp15, dp60, amp60` | ciclo do compressor, estabilidade, oscilação |
| regra de negócio | `margem_sup, margem_inf` (distância até os limites da etapa) | o quão perto está de perder conformidade |
| tempo | `hora_sin, hora_cos` | ciclo diário do pomar, degelo e expediente na câmara |
| etapa | `etapa_estoque` | faixas e dinâmicas diferentes |

**Alvo:** a variação Δ = valor(*t*+30) − valor(*t*). Prever a variação, e não o nível, deixa um único modelo servir ao
pomar (~27 °C) e à câmara (~11 °C) sem extrapolar níveis nunca vistos."""),
    ("code", """ds = C.montar_dataset(leituras)
dev, teste, corte = treinar.dividir(ds)
print(f"amostras: {len(ds):,} | desenvolvimento: {len(dev):,} | teste: {len(teste):,} | corte do teste: {pd.Timestamp(corte*60, unit='s', tz='UTC')}")
display(ds[C.FEATURES[:13] + ["alvo_temperatura"]].describe().T.round(3))"""),
    ("md", """## 4. Pipeline completo (treino, comparação, otimização, avaliação)

A célula abaixo executa `treinar.py` de ponta a ponta (sem sobrescrever o modelo do backend). Divisão temporal:
2/3 iniciais para desenvolvimento e 1/3 final para teste; validação cruzada em 5 blocos com janela expansível
(cada fold treina só no passado). Leva alguns minutos."""),
    ("code", """metricas = treinar.main(["--sem-exportar"])"""),
    ("md", """## 5. Distribuição das classes (dados desbalanceados)

Para o alerta, o que interessa é: *o valor está dentro da faixa agora e estará fora daqui a 30 min?* Essa classe é
minoritária. Um "modelo" que nunca alerta acertaria quase sempre e seria inútil — por isso a acurácia não é usada."""),
    ("code", """dist = pd.DataFrame(metricas["distribuicao_classes"]).T
display(dist)
mostrar("02_distribuicao_classes.png", 750)"""),
    ("md", """## 6. Comparação de modelos e validação cruzada temporal"""),
    ("code", """cv = pd.DataFrame({k: {"MAE validação (média)": v["mae_validacao_media"], "desvio entre folds": v["mae_validacao_dp"],
                      "MAE treino": v["mae_treino_media"], "s/treino": v["segundos_treino_medio"]}
                   for k, v in metricas["comparacao_cv"].items()}).T
cv.index = pd.MultiIndex.from_tuples([tuple(i.split("|")) for i in cv.index], names=["alvo", "modelo"])
display(cv)
mostrar("03_comparacao_modelos.png"); mostrar("04_folds_curva_aprendizado.png")"""),
    ("md", """**Leitura:** a persistência (baseline da prévia) é difícil de bater com regras simples — a tendência linear
extrapolada por 30 min amplifica o ruído e dobra o erro. Ridge melhora pouco: a relação é não linear (ciclo do
compressor, degelo em horários fixos, curva diária). Árvores (Random Forest e HistGradientBoosting) reduzem o erro de
forma consistente em todos os folds. A rede neural (MLP) tem o maior desvio entre folds — instável com este volume
de dados — e não se justifica. A distância entre MAE de treino e de validação nas árvores indica sobreajuste, que a
otimização reduz (seção 8). O erro cai à medida que os folds acumulam mais dias de histórico (curva de aprendizado)."""),
    ("md", """## 7. Impacto da engenharia de features"""),
    ("code", """display(pd.DataFrame(metricas["impacto_features"]))"""),
    ("md", """## 8. Otimização de hiperparâmetros"""),
    ("code", """otim = pd.DataFrame({a: {k: v for k, v in o.items() if k not in ("parametros_avaliados",)} for a, o in metricas["otimizacao"].items()}).T
display(otim)
print("Espaço de busca:", json.dumps(metricas["otimizacao"]["temperatura"]["parametros_avaliados"]))"""),
    ("md", """## 9. Avaliação no teste (dados nunca vistos)"""),
    ("code", """for alvo in ("temperatura", "umidade"):
    display(Markdown(f"**Δ {alvo} em 30 min**"))
    display(pd.DataFrame(metricas["avaliacao_teste"][alvo]["regressao"]).T)
display(Markdown("**Custo e tamanho de cada modelo (temperatura)**"))
display(pd.DataFrame(metricas["complexidade"]["temperatura"]).T)
for alvo in ("temperatura", "umidade"):
    a = metricas["avaliacao_teste"][alvo]
    print(alvo, "intervalo de 90% (resíduo P5–P95):", a["intervalo_90"], "| cobertura no teste:", a["cobertura_intervalo_teste"])"""),
    ("md", """## 10. Do número ao alerta: limiar, precisão e recall

Regra de alerta: com o valor atual dentro da faixa, alertar se o valor previsto passar de `limite − margem`. A margem
de cada etapa foi escolhida nas previsões fora da amostra do desenvolvimento, maximizando **F2** (recall pesa o dobro:
perder uma excursão custa mais que um alarme falso) com a restrição de o alerta ficar ativo em **no máximo 20% do
tempo** (acima disso o aviso vira ruído e é ignorado). As alternativas simples receberam o mesmo ajuste, para uma
comparação justa."""),
    ("code", """mostrar("05_ajuste_margem.png")
for alvo in ("temperatura", "umidade"):
    a = metricas["avaliacao_teste"][alvo]
    display(Markdown(f"**{alvo.capitalize()}** — margens escolhidas: {a['margem_alerta']}"))
    al = pd.DataFrame(a["alertas"]).T[["recall", "precisao", "f2", "taxa_alerta", "vp", "fp", "fn"]]
    display(al)
    ep = pd.DataFrame({k: {c: v.get(c) for c in ("episodios", "antecipados", "antecedencia_media_min", "alarmes_falsos_por_dia_dispositivo", "percentual_tempo_em_alerta")}
                       for k, v in a["episodios"].items()}).T
    display(ep)"""),
    ("md", """**Leitura (temperatura):** a regra de proximidade do limite antecipa todos os episódios, mas porque fica
alertando a cada pico normal do ciclo do compressor (muitos alarmes falsos por dia). O modelo aprendeu o ciclo:
antecipa a maioria dos episódios com antecedência média próxima de 20 min e com bem menos alarmes falsos. Os episódios
que ele perde são aberturas de porta (ação humana sem sinal prévio nos dados) e dois degelos curtos.

**Leitura (umidade):** no pomar o alerta funciona; na câmara fria a faixa ideal (85–90%) tem a mesma largura da
exatidão do DHT11 (±5% UR) e as saídas são oscilações curtas de 1–2 pontos. Nenhuma abordagem antecipa bem esses
episódios sem alertar o tempo todo — limitação do sensor, registrada na documentação."""),
    ("code", """mostrar("06a_exemplo_falha_compressor.png"); mostrar("06b_exemplo_umidificador.png"); mostrar("06c_exemplo_pomar.png")"""),
    ("md", """## 11. Análise de erros"""),
    ("code", """mostrar("08_erro_por_evento.png")
display(pd.DataFrame(metricas["maiores_erros"]))
mostrar("07_importancia_features.png")
mostrar("09_horizonte.png")
display(pd.DataFrame(metricas["horizontes"]))"""),
    ("md", """**Leitura:** o erro é baixo em operação normal e no degelo programado (o modelo aprende o horário), e alto
nos eventos de início imprevisível — porta esquecida aberta, chuva e nuvens. Os maiores erros são todos da mesma
abertura de porta de 20 min. A importância por permutação mostra que o modelo usa sobretudo o nível atual, a hora do dia
e a distância até o limite; as features de variação ajudam menos, mas melhoram o recall (seção 7). Com horizonte maior,
o ganho sobre a persistência diminui: 30 min é um compromisso entre antecedência útil e acerto."""),
    ("md", """## 12. Paridade com a produção (Node.js)

O modelo de produção é exportado para `backend/src/ia/modelo_previsao.json` e executado por
`backend/src/ia/previsao.js`. A verificação abaixo refaz, em Python, as previsões dos vetores de referência usados pelo
teste automatizado do backend (`node --test`)."""),
    ("code", """modelo = json.loads(Path("../backend/src/ia/modelo_previsao.json").read_text(encoding="utf-8"))
vet = json.loads(Path("../backend/src/ia/vetores_referencia.json").read_text(encoding="utf-8"))
X = np.array([c["x"] for c in vet["casos_modelo"]])
for alvo in ("temperatura", "umidade"):
    dif = np.abs(treinar.prever_exportado(modelo["alvos"][alvo], X) - np.array([c[alvo] for c in vet["casos_modelo"]])).max()
    print(f"{alvo}: {len(modelo['alvos'][alvo]['arvores'])} árvores | maior diferença Python×referência = {dif:.2e}")
print("margens de alerta:", {a: modelo["alvos"][a]["margem_alerta"] for a in modelo["alvos"]})
print("dados de treino:", modelo["dados_treino"]["origem"], "|", modelo["dados_treino"]["observacao"])"""),
    ("md", """## 13. Conclusão

* A IA resolve um problema real do produto: antecipar a perda de conformidade que hoje só aparece depois, na regra dos
  70%. Na temperatura o ganho é claro (erro ~45% menor que a persistência e alertas com ~20 min de antecedência e poucos
  alarmes falsos). Na umidade da câmara fria o limite é o sensor, não o modelo.
* O modelo escolhido não foi o de menor erro isolado: a Random Forest erra um pouco menos (0,386 contra 0,409 °C no
  teste), mas tem ~80 vezes mais nós (o JSON passaria de 20 MB) e é 3 vezes mais lenta por previsão; o
  HistGradientBoosting otimizado é o mais estável entre folds, cabe em ~330 KB e roda na própria API.
* Próximos passos: retreinar com ≥48 h de leituras reais, trocar o DHT11 por um sensor de ±2% UR, suprimir alertas
  durante o degelo programado e enviar notificação push pelo PWA."""),
]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sem-executar", action="store_true")
    args = parser.parse_args()
    nb = nbf.v4.new_notebook()
    nb.metadata["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
    nb.metadata["language_info"] = {"name": "python"}
    nb.cells = [nbf.v4.new_markdown_cell(t) if tipo == "md" else nbf.v4.new_code_cell(t) for tipo, t in CELULAS]
    if not args.sem_executar:
        from nbclient import NotebookClient
        NotebookClient(nb, timeout=1800, kernel_name="python3", resources={"metadata": {"path": str(RAIZ)}}).execute()
    with open(SAIDA, "w", encoding="utf-8", newline="\n") as arquivo:   # LF também no Windows
        nbf.write(nb, arquivo)
    print(f"notebook salvo em {SAIDA}")


if __name__ == "__main__":
    main()
