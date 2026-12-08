"""
Инспекция на CLC GeoJSON и тест на point-in-polygon за FIRMS точки.
"""
import json, sys
from pathlib import Path
from collections import Counter

print("Зареждам CLC GeoJSON...")
with open("data/clc2018_bgr.geojson", encoding="utf-8") as f:
    gj = json.load(f)
feats = gj["features"]
print(f"Features: {len(feats)}")
print(f"Sample props: {feats[0]['properties']}")
print(f"Geom type: {feats[0]['geometry']['type']}")
codes = Counter(f["properties"].get("Code_18", "") for f in feats)
print("Top codes:", codes.most_common(15))
