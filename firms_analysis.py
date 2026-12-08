"""
Анализ на ефекта на филтрите върху FIRMS данните.
Изпълни: python firms_analysis.py
"""
import json, sys, numpy as np, pandas as pd
from pathlib import Path
from collections import Counter

DATA = Path("data")

# ── 1. Зареждане ──────────────────────────────────────────────────────────────
df = pd.read_csv(DATA / "firms_bulgaria_2018_2025.csv")
df["acq_date"] = pd.to_datetime(df["acq_date"])
df = df[df["acq_date"] < "2025-01-01"]
print(f"Общо точки (до 2025): {len(df)}")

# ── 2. type + confidence ──────────────────────────────────────────────────────
s1 = df[(df["type"] == 0) & (df["confidence"] != "l")].copy()
print(f"След type=0 + conf!=l: {len(s1)} (изключени: {len(df)-len(s1)}, {(len(df)-len(s1))/len(df)*100:.1f}%)")

# ── 3. CORINE proximity (bbox centroid lookup) ────────────────────────────────
clc_data = json.loads((DATA / "clc_polygon_centroids.json").read_text())
centroids = clc_data["centroids"]
forest = np.array([(x[0], x[1]) for x in centroids if x[2] in (1, 2)], dtype=np.float32)
print(f"CORINE гора+храсти центроиди: {len(forest)}")

# Nearest-neighbor без scipy - използваме numpy broadcasting на batch-ове
pts = s1[["latitude", "longitude"]].values.astype(np.float32)
BATCH = 5000
min_dists = np.full(len(pts), np.inf, dtype=np.float32)
for i in range(0, len(forest), BATCH):
    chunk = forest[i:i+BATCH]
    d = np.sqrt(
        np.square(pts[:, 0:1] - chunk[:, 0]).min(axis=1) ** 0 *  # trick
        0 + np.min(
            np.square(pts[:, None, 0] - chunk[:, 0]) +
            np.square(pts[:, None, 1] - chunk[:, 1]),
            axis=1
        )
    )
    min_dists = np.minimum(min_dists, d)

print("\nРазпределение на разстоянията до най-близък гора/храсти центроид:")
for t_m in [200, 400, 600, 900, 1800]:
    t_deg = t_m / 111000
    n = (min_dists <= t_deg).sum()
    print(f"  <= {t_m}м ({t_deg:.5f}°): {n}/{len(s1)} ({n/len(s1)*100:.1f}%)")

# Избираме 400м
CORINE_THRESH = 400 / 111000
s2 = s1[min_dists <= CORINE_THRESH].copy()
print(f"\nСлед CORINE 400м: {len(s2)} (изключени: {len(s1)-len(s2)}, {(len(s1)-len(s2))/len(s1)*100:.1f}%)")
print("По години:")
print(s2.groupby(s2["acq_date"].dt.year).size().to_string())
