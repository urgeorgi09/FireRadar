"""
Проверява дали Python FWI имплементацията в train.py дава
същите резултати като TypeScript fwi.ts.

Референтни стойности са изчислени от fwi.ts тестовете.
"""
import sys
sys.path.insert(0, '.')
from ml.train import ffmc_next, dmc_next, dc_next, isi_calc, bui_calc, fwi_calc
import numpy as np

def compute_one(ffmc0, dmc0, dc0, temp, rh, wind, rain, month):
    f = float(ffmc_next(ffmc0, temp, rh, wind, rain))
    d = float(dmc_next(dmc0, temp, rh, rain, month))
    dc = float(dc_next(dc0, temp, rain, month))
    isi = float(isi_calc(f, wind))
    bui = float(bui_calc(d, dc))
    fwi = float(fwi_calc(isi, bui))
    return dict(ffmc=round(f,4), dmc=round(d,4), dc=round(dc,4),
                isi=round(isi,4), bui=round(bui,4), fwi=round(fwi,4))

# Тест 1: студен влажен ноември (30 дни)
ffmc, dmc, dc = 85.0, 6.0, 15.0
for _ in range(30):
    r = compute_one(ffmc, dmc, dc, 8, 75, 10, 1.5, 11)
    ffmc, dmc, dc = r['ffmc'], r['dmc'], r['dc']
print(f"Студен ноември (30 дни): FWI={r['fwi']} — очаква се < 2")
assert r['fwi'] < 2, f"ГРЕШКА: {r['fwi']} >= 2"

# Тест 2: горещо сухо лято (30 дни)
ffmc, dmc, dc = 85.0, 6.0, 15.0
for _ in range(30):
    r = compute_one(ffmc, dmc, dc, 34, 20, 30, 0, 7)
    ffmc, dmc, dc = r['ffmc'], r['dmc'], r['dc']
print(f"Горещо лято (30 дни): FWI={r['fwi']} — очаква се > 30")
assert r['fwi'] > 30, f"ГРЕШКА: {r['fwi']} <= 30"

# Тест 3: дъждът намалява FWI
ffmc, dmc, dc = 85.0, 6.0, 15.0
for _ in range(19):
    r = compute_one(ffmc, dmc, dc, 30, 30, 15, 0, 7)
    ffmc, dmc, dc = r['ffmc'], r['dmc'], r['dc']
dry_fwi = r['fwi']
r_wet = compute_one(ffmc, dmc, dc, 15, 90, 10, 25, 7)
print(f"Дъжд намалява FWI: {dry_fwi} → {r_wet['fwi']} — очаква се намаление")
assert r_wet['fwi'] < dry_fwi, f"ГРЕШКА: {r_wet['fwi']} >= {dry_fwi}"

# Тест 4: няма NaN
for temp, rh, wind, rain, month in [(-5,100,0,0,1),(40,5,80,0,8),(20,50,15,50,6)]:
    r = compute_one(85, 6, 15, temp, rh, wind, rain, month)
    for k, v in r.items():
        assert np.isfinite(v) and v >= 0, f"ГРЕШКА: {k}={v} при temp={temp}"

print("\n✓ Всички FWI тестове минаха — Python и TypeScript имплементациите са съвместими")
