"""
Измерва дела на FIRMS точките в гора/храсти (CLC 311-313, 321-324, 333)
чрез Shapely PIP с STRtree в UTM 35N (EPSG:32635), буфер 300 м.
"""
import json, time
from pathlib import Path
import numpy as np
import pandas as pd
from shapely.geometry import shape, Point, box
from shapely.strtree import STRtree
from shapely.ops import transform
from pyproj import Transformer

DATA = Path("data")
BUFFER_M = 300

def clc_code_to_veg(code):
    try:
        c = int(str(code)[:3])
    except:
        return 4
    if c in (311, 312, 313):           return 1
    if c in (321, 322, 323, 324, 333): return 2
    if 200 <= c <= 244:                return 3
    return 4

to_utm   = Transformer.from_crs("EPSG:4326", "EPSG:32635", always_xy=True)

print("Зареждам CLC полигони и трансформирам в UTM...")
t0 = time.time()
raw = json.loads((DATA / "clc2018_bgr.geojson").read_text(encoding="utf-8"))

forest_geoms_utm = []
for feat in raw["features"]:
    try:
        vt = clc_code_to_veg(feat["properties"].get("Code_18", ""))
        if vt not in (1, 2):
            continue
        g_wgs = shape(feat["geometry"])
        g_utm = transform(to_utm.transform, g_wgs)
        forest_geoms_utm.append(g_utm)
    except:
        continue

print(f"  Горски полигони в UTM: {len(forest_geoms_utm)} ({time.time()-t0:.1f}s)")

tree = STRtree(forest_geoms_utm)
print(f"  STRtree построен ({time.time()-t0:.1f}s)")

# FIRMS
df = pd.read_csv(DATA / "firms_bulgaria_2018_2025.csv", parse_dates=["acq_date"])
df = df[(df["acq_date"] < "2025-01-01") & (df["type"] == 0) & (df["confidence"] != "l")]
print(f"\nFIRMS точки: {len(df)}")

# Конвертираме всички точки в UTM наведнъж
lons = df["longitude"].to_numpy()
lats = df["latitude"].to_numpy()
xs, ys = to_utm.transform(lons, lats)

print(f"PIP с буфер {BUFFER_M} м (STRtree)...")
t2 = time.time()

# За всяка точка: буфер → query → intersects
hits = np.zeros(len(df), dtype=bool)
for i in range(len(df)):
    pt_buf = Point(xs[i], ys[i]).buffer(BUFFER_M)
    candidates = tree.query(pt_buf)
    for idx in candidates:
        if forest_geoms_utm[idx].intersects(pt_buf):
            hits[i] = True
            break
    if (i+1) % 5000 == 0:
        elapsed = time.time() - t2
        rate = (i+1) / elapsed
        eta = (len(df) - i - 1) / rate
        print(f"  {i+1}/{len(df)}  hits={hits[:i+1].sum()}  ETA={eta:.0f}s")

n_hit = hits.sum()
print(f"\n=== РЕЗУЛТАТ ===")
print(f"В гора/храсти (буфер {BUFFER_M}м): {n_hit} / {len(df)} = {n_hit/len(df)*100:.1f}%")
print(f"Изключени: {len(df)-n_hit} ({(len(df)-n_hit)/len(df)*100:.1f}%)")
print(f"Общо: {time.time()-t0:.1f}s")

# Запазваме маската за следващата стъпка
np.save(DATA / "firms_forest_mask.npy", hits)
print("Маска записана: data/firms_forest_mask.npy")
