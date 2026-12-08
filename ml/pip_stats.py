import pandas as pd, numpy as np
from pathlib import Path

df = pd.read_csv(Path("data/firms_bulgaria_2018_2025.csv"), parse_dates=["acq_date"])
df = df[(df["acq_date"] < "2025-01-01") & (df["type"]==0) & (df["confidence"]!="l")]
mask = np.load(Path("data/firms_forest_mask.npy"))
df_forest = df[mask].copy()
print(f"След PIP: {len(df_forest)} точки")

print("Месечно:")
print(df_forest["acq_date"].dt.month.value_counts().sort_index().to_dict())

print("FRP:")
print(df_forest["frp"].describe().round(2))

CELL_STEP = 0.1
CELL_MIN_LAT = 41.24
CELL_MIN_LON = 22.36
df_forest["row"] = ((df_forest["latitude"] - CELL_MIN_LAT) / CELL_STEP).astype(int)
df_forest["col"] = ((df_forest["longitude"] - CELL_MIN_LON) / CELL_STEP).astype(int)
df_forest["date_str"] = df_forest["acq_date"].dt.strftime("%Y-%m-%d")
cd = df_forest.groupby(["row","col","date_str"]).agg(
    n_pts=("frp","count"), max_frp=("frp","max"), sum_frp=("frp","sum")
).reset_index()
print(f"Уникални клетка-дни след PIP: {len(cd)}")
print(f"  2024: {len(cd[cd['date_str'] >= '2024-01-01'])}")
print(f"  2018-2021: {len(cd[cd['date_str'] < '2022-01-01'])}")

# Разпределение по n_pts и max_frp
print("\nn_pts разпределение:")
print(cd["n_pts"].value_counts().sort_index().head(10).to_dict())
print("max_frp percentiles:")
for p in [25,50,75,90,95]:
    print(f"  p{p}: {cd['max_frp'].quantile(p/100):.1f}")
