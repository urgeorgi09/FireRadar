import pandas as pd
from pathlib import Path

df = pd.read_csv(Path("data/firms_bulgaria_2018_2025.csv"), parse_dates=["acq_date"])

print(f"=== СУРОВ CSV: {len(df)} точки ===")
print("satellite:", df["satellite"].value_counts().to_dict())
print("instrument:", df["instrument"].value_counts().to_dict())
print("version:", df["version"].value_counts().to_dict())
print()
print("=== ДАТИ ===")
print(f"мин: {df['acq_date'].min()}  макс: {df['acq_date'].max()}")
print(f"след 2024-12-31: {len(df[df['acq_date'] > '2024-12-31'])}")
print(f"до 2025-01-01:   {len(df[df['acq_date'] < '2025-01-01'])}")
print()
print("=== type ===")
print(df["type"].value_counts().to_dict())
print()
print("=== confidence ===")
print(df["confidence"].value_counts().to_dict())
print()
print("=== СТЪПКИ ===")
n0 = len(df)
print(f"Суров:              {n0}")
d1 = df[df["acq_date"] < "2025-01-01"]
print(f"< 2025-01-01:       {len(d1)}  (изключени {n0-len(d1)})")
d2 = d1[d1["type"] == 0]
print(f"type=0:             {len(d2)}  (изключени {len(d1)-len(d2)})")
d3 = d2[d2["confidence"] != "l"]
print(f"conf!=l:            {len(d3)}  (изключени {len(d2)-len(d3)})")
print()
print("=== FRP ===")
print(d3["frp"].describe().round(2))
