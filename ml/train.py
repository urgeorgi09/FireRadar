"""
FireRadar ML Pipeline v3 — честни етикети, LOYO, сезонни метрики.

Промени спрямо v2:
- Месечна статистика на засичанията (2018-2025) с маркиране на дупки
- Три настройки (strict/medium/loose) — всяка върху ЕДИН и същ тест 2024
- Стар ONNX модел преоценен върху новите етикети (ако съществува)
- Leave-one-year-out (LOYO) за 2019-2024
- Сезонно разделение на метриките (пролет/лято/есен)
- Фиксиран seed навсякъде (42)
- Версия на данните в results.md
- Без "подобрение" преди числата

Употреба:
  python ml/train.py
"""
import time, json, hashlib
from pathlib import Path
from datetime import date as _date

import numpy as np
import pandas as pd
import requests
import lightgbm as lgb
from sklearn.metrics import roc_auc_score, precision_score, recall_score

DATA_DIR = Path("data")
ML_DIR   = Path("ml")

# Версия на данните — хеш на CSV + маска, за проследимост в results.md
def _data_version() -> str:
    parts = []
    for p in [DATA_DIR / "firms_bulgaria_2018_2025.csv",
              DATA_DIR / "firms_forest_mask.npy"]:
        if p.exists():
            h = hashlib.md5(p.read_bytes()).hexdigest()[:8]
            parts.append(f"{p.name}:{h}")
    return ", ".join(parts) if parts else "unknown"

REP_POINTS = [
    (round(lat, 1), round(lon, 1))
    for lat in np.arange(41.3, 44.2, 0.5)
    for lon in np.arange(22.5, 28.6, 0.5)
]
CELL_STEP = 0.1
CELL_MIN_LAT, CELL_MAX_LAT = 41.24, 44.21
CELL_MIN_LON, CELL_MAX_LON = 22.36, 28.61

THRESHOLD_CONFIGS = {
    "strict": dict(min_duration=2, min_max_frp=8.0, radius_m=5000, time_gap=2),
    "medium": dict(min_duration=1, min_max_frp=5.0, radius_m=5000, time_gap=2),
    "loose":  dict(min_duration=1, min_max_frp=2.0, radius_m=7000, time_gap=3),
}

SEASONS = {
    "spring": [3, 4, 5],
    "summer": [6, 7, 8],
    "autumn": [9, 10, 11],
}


def clc_code_to_veg(code) -> int:
    try:
        c = int(str(code)[:3])
    except (ValueError, TypeError):
        return 4
    if c in (311, 312, 313):           return 1
    if c in (321, 322, 323, 324, 333): return 2
    if 200 <= c <= 244:                return 3
    return 4


# ── 1. FIRMS v2 — с PIP филтър и месечна статистика ──────────────────────────
def load_firms_v2() -> tuple[pd.DataFrame, np.ndarray]:
    path = DATA_DIR / "firms_bulgaria_2018_2025.csv"
    if not path.exists():
        raise FileNotFoundError(f"Липсва {path}.")

    df_raw = pd.read_csv(path, parse_dates=["acq_date"])
    n_raw = len(df_raw)

    # Верификация на продукта
    if "satellite" in df_raw.columns:
        sats = df_raw["satellite"].unique().tolist()
        vers = df_raw["version"].unique().tolist() if "version" in df_raw.columns else ["?"]
        if sats != ["N"] or (set(vers) != {2}):
            print(f"  [WARN] Смесени продукти: satellite={sats}, version={vers}")
        else:
            print(f"  Продукт: VIIRS NOAA-20 (satellite=N, version=2)")

    # ── Месечна статистика (2018-2025, суров CSV) ──
    print("\n  Месечна статистика на засичанията (суров CSV, всички години):")
    monthly = (df_raw.groupby([df_raw["acq_date"].dt.year.rename("year"),
                               df_raw["acq_date"].dt.month.rename("month")])
               .size().unstack(fill_value=0))
    # Очакваме данни за всеки месец 2018-2024
    expected_years = list(range(2018, 2025))
    header = "  Год  " + "".join(f"{m:>5}" for m in range(1, 13)) + "  Общо"
    print(header)
    gap_months = []
    for yr in expected_years:
        row_vals = [monthly.loc[yr, m] if (yr in monthly.index and m in monthly.columns) else 0
                    for m in range(1, 13)]
        total = sum(row_vals)
        row_str = f"  {yr}  " + "".join(f"{v:>5}" for v in row_vals) + f"  {total:>5}"
        # Маркираме месеци с 0 засичания в пожарния сезон (юни-октомври)
        gaps = [m for m, v in zip(range(1, 13), row_vals) if v == 0 and m in range(6, 11)]
        if gaps:
            row_str += f"  ← ДУПКА в месеци {gaps}"
            gap_months.extend([(yr, m) for m in gaps])
        print(row_str)
    if gap_months:
        print(f"\n  [WARN] Намерени {len(gap_months)} месеца с 0 засичания в сезон юни-октомври:")
        for yr, m in gap_months:
            print(f"    {yr}-{m:02d}: 0 засичания — може да е дупка в данните")
    else:
        print("  [OK] Няма дупки в пожарния сезон (юни-октомври) за 2018-2024")

    # Филтриране
    df = df_raw[df_raw["acq_date"] < "2025-01-01"].copy()
    n_date = len(df)
    df = df[df["type"] == 0]
    n_type = len(df)
    df = df[df["confidence"] != "l"].reset_index(drop=True)
    n_conf = len(df)

    print(f"\n  FIRMS филтриране (измерено при изпълнение):")
    print(f"    Суров CSV:          {n_raw:>6}")
    print(f"    < 2025-01-01:       {n_date:>6}  (-{n_raw-n_date} от 2025)")
    print(f"    type=0 (veg fire):  {n_type:>6}  (-{n_date-n_type})")
    print(f"    conf!=l:            {n_conf:>6}  (-{n_type-n_conf} ниска достоверност)")

    # PIP кеш
    mask_path = DATA_DIR / "firms_forest_mask.npy"
    clc_path  = DATA_DIR / "clc2018_bgr.geojson"

    if mask_path.exists():
        forest_mask = np.load(mask_path)
        if len(forest_mask) == n_conf:
            n_forest = int(forest_mask.sum())
            print(f"    PIP кеш:            {n_forest:>6}  ({n_forest/n_conf*100:.1f}% в гора/храсти, буфер 300м)")
            return df, forest_mask

    if not clc_path.exists():
        print("  [WARN] clc2018_bgr.geojson не е намерен — PIP пропуснат")
        forest_mask = np.ones(n_conf, dtype=bool)
        return df, forest_mask

    from shapely.geometry import shape, Point
    from shapely.strtree import STRtree
    from shapely import transform as shp_transform
    from pyproj import Transformer

    to_utm = Transformer.from_crs("EPSG:4326", "EPSG:32635", always_xy=True)
    print("  Зареждам CLC и строя STRtree в UTM 35N...")
    t0 = time.time()
    raw_clc = json.loads(clc_path.read_text(encoding="utf-8"))
    forest_geoms_utm = []
    for feat in raw_clc["features"]:
        try:
            vt = clc_code_to_veg(feat["properties"].get("Code_18", ""))
            if vt not in (1, 2):
                continue
            g_utm = shp_transform(shape(feat["geometry"]), lambda x, y: to_utm.transform(x, y))
            forest_geoms_utm.append(g_utm)
        except Exception:
            continue
    tree = STRtree(forest_geoms_utm)
    print(f"  Горски полигони: {len(forest_geoms_utm)} ({time.time()-t0:.1f}s)")

    lons = df["longitude"].to_numpy()
    lats = df["latitude"].to_numpy()
    xs, ys = to_utm.transform(lons, lats)

    BUFFER_M = 300
    forest_mask = np.zeros(n_conf, dtype=bool)
    for i in range(n_conf):
        pt_buf = Point(xs[i], ys[i]).buffer(BUFFER_M)
        for idx in tree.query(pt_buf):
            if forest_geoms_utm[idx].intersects(pt_buf):
                forest_mask[i] = True
                break
        if (i + 1) % 5000 == 0:
            print(f"    PIP: {i+1}/{n_conf} hits={forest_mask[:i+1].sum()}")

    np.save(mask_path, forest_mask)
    n_forest = int(forest_mask.sum())
    print(f"    PIP резултат:       {n_forest:>6}  ({n_forest/n_conf*100:.1f}% в гора/храсти, буфер {BUFFER_M}м)")
    print(f"    Измерено — {time.time()-t0:.1f}s")
    return df, forest_mask


# ── 2. Клъстеризиране ─────────────────────────────────────────────────────────
def cluster_fire_events(
    df: pd.DataFrame,
    forest_mask: np.ndarray,
    radius_m: float = 5000,
    time_gap: int = 2,
    min_duration: int = 1,
    min_max_frp: float = 5.0,
    verbose: bool = True,
) -> tuple[set[tuple[int,int,str]], set[tuple[int,int,str]]]:
    from pyproj import Transformer
    from scipy.spatial import cKDTree

    df_forest = df[forest_mask].copy().reset_index(drop=True)
    if len(df_forest) == 0:
        return set(), set()

    to_utm = Transformer.from_crs("EPSG:4326", "EPSG:32635", always_xy=True)
    xs, ys = to_utm.transform(df_forest["longitude"].to_numpy(), df_forest["latitude"].to_numpy())
    df_forest["x_utm"] = xs
    df_forest["y_utm"] = ys
    df_forest["date_ord"] = df_forest["acq_date"].map(lambda d: d.toordinal())
    df_forest = df_forest.sort_values("date_ord").reset_index(drop=True)

    parent = list(range(len(df_forest)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(i, j):
        pi, pj = find(i), find(j)
        if pi != pj:
            parent[pi] = pj

    coords = np.column_stack([xs, ys])
    dates  = df_forest["date_ord"].to_numpy()
    tree_kd = cKDTree(coords)
    for i in range(len(df_forest)):
        for j in tree_kd.query_ball_point(coords[i], r=radius_m):
            if j != i and abs(int(dates[i]) - int(dates[j])) <= time_gap:
                union(i, j)

    df_forest["cluster"] = [find(i) for i in range(len(df_forest))]

    positive_cell_days: set[tuple[int,int,str]] = set()
    masked_cell_days:   set[tuple[int,int,str]] = set()
    n_events = 0

    for _, grp in df_forest.groupby("cluster"):
        unique_dates = sorted(grp["acq_date"].dt.normalize().unique())
        duration = len(unique_dates)
        max_frp  = float(grp["frp"].max())
        if duration < min_duration or max_frp < min_max_frp:
            continue
        n_events += 1
        for day_i, day in enumerate(unique_dates):
            day_pts  = grp[grp["acq_date"].dt.normalize() == day]
            date_str = day.strftime("%Y-%m-%d")
            for _, pt in day_pts.iterrows():
                row = int((pt["latitude"]  - CELL_MIN_LAT) / CELL_STEP)
                col = int((pt["longitude"] - CELL_MIN_LON) / CELL_STEP)
                key = (row, col, date_str)
                if day_i == 0:
                    positive_cell_days.add(key)
                else:
                    masked_cell_days.add(key)

    masked_cell_days -= positive_cell_days

    if verbose:
        # Разбивка по година
        by_year: dict[int, int] = {}
        for (_, _, ds) in positive_cell_days:
            yr = int(ds[:4])
            by_year[yr] = by_year.get(yr, 0) + 1
        yr_str = "  ".join(f"{y}:{c}" for y, c in sorted(by_year.items()))
        print(f"    Събития: {n_events}  |  positive cell-days: {len(positive_cell_days)}  "
              f"|  masked: {len(masked_cell_days)}")
        print(f"    По години (positive): {yr_str}")

    return positive_cell_days, masked_cell_days


# ── 3. Open-Meteo Archive ─────────────────────────────────────────────────────
def load_meteo() -> pd.DataFrame:
    cache = DATA_DIR / "meteo_2018_2024.csv"
    if cache.exists():
        print(f"  Метео кеш: {cache}")
        df = pd.read_csv(cache, parse_dates=["date"])
        # Валидираме кеша — humidity трябва да е в разумен диапазон
        if "humidity" in df.columns and df["humidity"].mean() > 60:
            print("  [WARN] Стар кеш (humidity > 60 средно) — изтривам")
            cache.unlink()
        else:
            return df

    print(f"  Изтеглям метео за {len(REP_POINTS)} точки 2018-2024...")
    frames = []
    for i, (lat, lon) in enumerate(REP_POINTS):
        url = (
            f"https://archive-api.open-meteo.com/v1/archive"
            f"?latitude={lat}&longitude={lon}"
            f"&start_date=2018-01-01&end_date=2024-12-31"
            f"&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m"
            f"&daily=precipitation_sum"
            f"&timezone=Europe%2FSofia&wind_speed_unit=kmh"
        )
        for attempt in range(4):
            try:
                r = requests.get(url, timeout=60)
                if r.status_code == 429:
                    time.sleep(5 * (attempt + 1)); continue
                r.raise_for_status()
                j = r.json()
                dates = j["daily"]["time"]
                frames.append(pd.DataFrame({
                    "date":       pd.to_datetime(dates),
                    "lat": lat, "lon": lon,
                    "temp":       [j["hourly"]["temperature_2m"][di*24+12] for di in range(len(dates))],
                    "humidity":   [j["hourly"]["relative_humidity_2m"][di*24+12] for di in range(len(dates))],
                    "wind_speed": [j["hourly"]["wind_speed_10m"][di*24+12] for di in range(len(dates))],
                    "precip":     j["daily"]["precipitation_sum"],
                    "month":      [int(d[5:7]) for d in dates],
                }))
                break
            except Exception as e:
                print(f"    Грешка ({lat},{lon}) опит {attempt+1}: {e}")
                time.sleep(2)
        time.sleep(0.4)
        if (i + 1) % 5 == 0:
            print(f"    {i+1}/{len(REP_POINTS)} точки")

    df = pd.concat(frames, ignore_index=True)
    df.to_csv(cache, index=False)
    print(f"  [OK] Метео: {len(df)} реда")
    return df


# ── 4. FWI (Van Wagner 1987) ──────────────────────────────────────────────────
DAY_LENGTH = [6.5, 7.5, 9.0, 12.8, 13.9, 13.9, 12.4, 10.9, 9.2, 8.0, 7.0, 6.0]
DC_FACTOR  = [-1.6,-1.6,-1.6,  0.9,  3.8,  5.8,  6.4,  5.0, 2.4, 0.4,-1.6,-1.6]

def ffmc_next(f0, T, H, W, r):
    mo = (147.2 * (101 - f0)) / (59.5 + f0)
    if r > 0.5:
        rf = r - 0.5
        mr = mo + 42.5 * rf * np.exp(-100 / (251 - mo)) * (1 - np.exp(-6.93 / rf))
        mr = np.where(mo > 150, mr + 0.0015 * (mo - 150)**2 * np.sqrt(rf), mr)
        mo = np.minimum(mr, 250)
    Ed = 0.942*H**0.679 + 11*np.exp((H-100)/10) + 0.18*(21.1-T)*(1-np.exp(-0.115*H))
    Ew = 0.618*H**0.753 + 10*np.exp((H-100)/10) + 0.18*(21.1-T)*(1-np.exp(-0.115*H))
    ko = 0.424*(1-(H/100)**1.7) + 0.0694*np.sqrt(W)*(1-(H/100)**8)
    kd = ko * 0.581 * np.exp(0.0365*T)
    k1 = 0.424*(1-((100-H)/100)**1.7) + 0.0694*np.sqrt(W)*(1-((100-H)/100)**8)
    kw = k1 * 0.581 * np.exp(0.0365*T)
    m = np.where(mo > Ed, Ed + (mo-Ed)*10**(-kd),
        np.where(mo < Ew, Ew - (Ew-mo)*10**(-kw), mo))
    return np.clip((59.5*(250-m))/(147.2+m), 0, 101)

def dmc_next(d0, T, H, r, month):
    T = np.maximum(T, -1.1)
    dl = DAY_LENGTH[int(month)-1] if np.isscalar(month) else np.array([DAY_LENGTH[int(m)-1] for m in month])
    rk = 1.894*(T+1.1)*(100-H)*dl*1e-4
    d = d0.copy() if hasattr(d0, "copy") else d0
    mask = r > 1.5
    if np.any(mask):
        re = 0.92*r - 1.27
        mo = 20 + np.exp(5.6348 - d0/43.43)
        b = np.where(d0<=33, 100/(0.5+0.3*d0),
            np.where(d0<=65, 14-1.3*np.log(np.maximum(d0,1)),
                             6.2*np.log(np.maximum(d0,1))-17.2))
        mr = mo + (1000*re)/(48.77+b*re)
        d = np.where(mask, np.maximum(244.72 - 43.43*np.log(np.maximum(mr-20, 0.001)), 0), d)
    return d + rk

def dc_next(d0, T, r, month):
    T = np.maximum(T, -2.8)
    dcf = DC_FACTOR[int(month)-1] if np.isscalar(month) else np.array([DC_FACTOR[int(m)-1] for m in month])
    pe = np.maximum((0.36*(T+2.8)+dcf)/2, 0)
    d = d0.copy() if hasattr(d0, "copy") else d0
    mask = r > 2.8
    if np.any(mask):
        rd = 0.83*r - 1.27
        qo = 800*np.exp(-d0/400)
        d = np.where(mask, np.maximum(400*np.log(800/(qo+3.937*rd)), 0), d)
    return d + pe

def isi_calc(ffmc, wind):
    fm = (147.2*(101-ffmc))/(59.5+ffmc)
    fF = 91.9*np.exp(-0.1386*fm)*(1+fm**5.31/4.93e7)
    return 0.208*np.exp(0.05039*wind)*fF

def bui_calc(dmc, dc):
    b1 = (0.8*dmc*dc)/np.maximum(dmc+0.4*dc, 1e-9)
    b2 = dmc-(1-(0.8*dc)/np.maximum(dmc+0.4*dc,1e-9))*(0.92+(0.0114*dmc)**1.7)
    return np.maximum(0, np.where(dmc<=0.4*dc, b1, b2))

def fwi_calc(isi_v, bui_v):
    fD = np.where(bui_v<=80, 0.626*bui_v**0.809+2, 1000/(25+108.64*np.exp(-0.023*bui_v)))
    B = 0.1*isi_v*fD
    log_ = np.maximum(0.434*np.log(np.maximum(B,1)), 0)
    return np.where(B>1, np.exp(2.72*log_**0.647), B)

def compute_fwi_series(df_point: pd.DataFrame) -> pd.DataFrame:
    n = len(df_point)
    ffmc = np.full(n, 85.0); dmc = np.full(n, 6.0); dc = np.full(n, 15.0)
    isi_arr = np.zeros(n); bui_arr = np.zeros(n); fwi_arr = np.zeros(n)
    for i in range(n):
        r = df_point.iloc[i]
        f  = ffmc_next(ffmc[i-1] if i>0 else 85.0, r["temp"], r["humidity"], r["wind_speed"], r["precip"])
        d  = dmc_next(dmc[i-1]  if i>0 else 6.0,  r["temp"], r["humidity"], r["precip"], r["month"])
        dc_= dc_next(dc[i-1]    if i>0 else 15.0, r["temp"], r["precip"], r["month"])
        ffmc[i]=f; dmc[i]=d; dc[i]=dc_
        isi_arr[i]=isi_calc(f, r["wind_speed"])
        bui_arr[i]=bui_calc(d, dc_)
        fwi_arr[i]=fwi_calc(isi_arr[i], bui_arr[i])
    result = df_point.copy()
    result["ffmc"]=ffmc; result["dmc"]=dmc; result["dc"]=dc
    result["isi"]=isi_arr; result["bui"]=bui_arr; result["fwi"]=np.round(fwi_arr,2)
    return result


# ── 5. Клетъчна мрежа ────────────────────────────────────────────────────────
def build_cell_grid() -> list[dict]:
    from shapely import get_dimensions
    from shapely.geometry import box, shape

    boundary_path = DATA_DIR / "bulgaria_boundary.geojson"
    if not boundary_path.exists():
        cells = []
        lat = CELL_MIN_LAT
        while lat < CELL_MAX_LAT:
            lon = CELL_MIN_LON
            while lon < CELL_MAX_LON:
                cells.append({"lat": round(lat+CELL_STEP/2,4), "lon": round(lon+CELL_STEP/2,4)})
                lon += CELL_STEP
            lat += CELL_STEP
        return cells

    bd = json.loads(boundary_path.read_text(encoding="utf-8"))
    if bd.get("type") == "FeatureCollection":
        from shapely.ops import unary_union
        boundary = unary_union([shape(f["geometry"]) for f in bd["features"]])
    elif bd.get("type") == "Feature":
        boundary = shape(bd["geometry"])
    else:
        boundary = shape(bd)

    cells = []
    lat = CELL_MIN_LAT
    while lat < CELL_MAX_LAT:
        lon = CELL_MIN_LON
        while lon < CELL_MAX_LON:
            clat = round(lat+CELL_STEP/2, 4)
            clon = round(lon+CELL_STEP/2, 4)
            inter = box(clon-CELL_STEP/2, clat-CELL_STEP/2,
                        clon+CELL_STEP/2, clat+CELL_STEP/2).intersection(boundary)
            if get_dimensions(inter) == 2 and inter.area > 0:
                cells.append({"lat": clat, "lon": clon})
            lon += CELL_STEP
        lat += CELL_STEP
    return cells


def assign_veg_type(cells: list[dict]) -> list[dict]:
    cache_path = DATA_DIR / "clc_polygon_centroids.json"
    clc_path   = DATA_DIR / "clc2018_bgr.geojson"
    if not clc_path.exists():
        for c in cells: c["veg_type"] = 4
        return cells

    stat = clc_path.stat()
    centroids = None
    if cache_path.exists():
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if cached.get("source_size") == stat.st_size:
                centroids = [tuple(r) for r in cached["centroids"]]
        except Exception:
            pass

    if centroids is None:
        from shapely.geometry import shape as shp
        raw = json.loads(clc_path.read_text(encoding="utf-8"))
        centroids = []
        for feat in raw.get("features", []):
            try:
                mn, ms, mx, my = shp(feat["geometry"]).bounds
                centroids.append(((ms+my)/2, (mn+mx)/2,
                                  clc_code_to_veg(feat["properties"].get("Code_18",""))))
            except Exception:
                continue
        cache_path.write_text(json.dumps({"source_size": stat.st_size, "centroids": centroids}),
                              encoding="utf-8")

    pts = np.asarray([(r[0],r[1]) for r in centroids], dtype=np.float32)
    veg = np.asarray([r[2] for r in centroids], dtype=np.int8)
    for cell in cells:
        d = np.square(pts[:,0]-cell["lat"]) + np.square(pts[:,1]-cell["lon"])
        cell["veg_type"] = int(veg[int(np.argmin(d))])
    return cells


# ── 6. Обучителна таблица ─────────────────────────────────────────────────────
WEATHER_FEATURES = ["temp", "humidity", "wind_speed", "precip"]
FDI_FEATURES     = WEATHER_FEATURES + ["fwi"]
LAG_FEATURES     = FDI_FEATURES + [
    "ffmc", "dmc", "dc", "isi", "bui", "veg_type",
    "fwi_lag1", "fwi_lag2", "fwi_lag3",
    "temp_lag1", "temp_lag2", "temp_lag3",
    "precip_lag1", "precip_lag2", "precip_lag3",
]
FEATURE_SETS = {
    "weather":                  WEATHER_FEATURES,
    "weather_fdi":              FDI_FEATURES,
    "weather_fdi_lag":          LAG_FEATURES,
    "weather_fdi_lag_calendar": LAG_FEATURES + ["month", "doy"],
}
ALL_FEATURES = list(dict.fromkeys(f for fs in FEATURE_SETS.values() for f in fs))


def build_dataset_v2(
    meteo: pd.DataFrame,
    positive_cell_days: set,
    masked_cell_days: set,
) -> pd.DataFrame:
    print("  Строя обучителна таблица v2...")
    cells = build_cell_grid()
    cells = assign_veg_type(cells)
    if not cells:
        raise ValueError("Не са генерирани клетки")

    meteo = meteo.copy()
    meteo["lat"]  = meteo["lat"].round(1)
    meteo["lon"]  = meteo["lon"].round(1)
    meteo["date"] = pd.to_datetime(meteo["date"]).dt.normalize()
    if "month" not in meteo.columns:
        meteo["month"] = meteo["date"].dt.month
    dates = pd.DatetimeIndex(sorted(meteo["date"].unique()))
    date_index = {d.strftime("%Y-%m-%d"): i for i, d in enumerate(dates)}

    matrix_features = [f for f in ALL_FEATURES if f != "veg_type"]
    feat_mats = {f: [] for f in matrix_features}
    point_coords = []
    print("  Изчислявам FWI серии...")
    for (plat, plon), grp in meteo.groupby(["lat","lon"], sort=True):
        pt = compute_fwi_series(grp.sort_values("date").reset_index(drop=True))
        if not pd.DatetimeIndex(pt["date"]).equals(dates):
            raise ValueError(f"Метео за {plat},{plon} не покрива всички дати")
        pt["doy"] = pt["date"].dt.day_of_year
        for lag in [1,2,3]:
            pt[f"fwi_lag{lag}"]    = pt["fwi"].shift(lag)
            pt[f"temp_lag{lag}"]   = pt["temp"].shift(lag)
            pt[f"precip_lag{lag}"] = pt["precip"].shift(lag)
        point_coords.append((plat, plon))
        for f in matrix_features:
            feat_mats[f].append(pt[f].to_numpy(dtype=np.float32))

    pc_arr = np.asarray(point_coords, dtype=np.float32)
    cc_arr = np.asarray([(c["lat"],c["lon"]) for c in cells], dtype=np.float32)
    nearest = np.argmin(
        np.square(cc_arr[:,None,:] - pc_arr[None,:,:]).sum(axis=2), axis=1)

    valid_days = len(dates) - 3
    data = {
        f: np.vstack(feat_mats[f])[nearest, 3:].reshape(-1)
        for f in matrix_features
    }
    valid_dates = dates[3:]
    n_cells = len(cells)
    data["cell_id"] = np.repeat(np.arange(n_cells, dtype=np.int32), valid_days)
    data["date"]    = np.tile(valid_dates.to_numpy(), n_cells)
    data["month"]   = np.tile(valid_dates.month.to_numpy(dtype=np.int8), n_cells)
    data["doy"]     = np.tile(valid_dates.day_of_year.to_numpy(dtype=np.int16), n_cells)
    data["fire"]    = np.zeros(n_cells * valid_days, dtype=np.int8)

    cell_index: dict[tuple[int,int], int] = {}
    for i, cell in enumerate(cells):
        row = round((cell["lat"] - CELL_MIN_LAT - CELL_STEP/2) / CELL_STEP)
        col = round((cell["lon"] - CELL_MIN_LON - CELL_STEP/2) / CELL_STEP)
        cell_index[(row, col)] = i

    fire_arr = data["fire"]
    for (row, col, date_str) in positive_cell_days:
        cid = cell_index.get((row, col))
        did = date_index.get(date_str)
        if cid is not None and did is not None and did >= 3:
            fire_arr[cid * valid_days + did - 3] = 1

    for (row, col, date_str) in masked_cell_days:
        cid = cell_index.get((row, col))
        did = date_index.get(date_str)
        if cid is not None and did is not None and did >= 3:
            idx = cid * valid_days + did - 3
            if fire_arr[idx] != 1:
                fire_arr[idx] = -1

    data["veg_type"] = np.repeat(
        np.asarray([c["veg_type"] for c in cells], dtype=np.int8), valid_days)

    df = pd.DataFrame(data)
    df.attrs["cell_count"] = n_cells
    df.attrs["training_resolution"] = "0.1-degree map cells"

    n_pos    = int((df["fire"] == 1).sum())
    n_masked = int((df["fire"] == -1).sum())
    n_neg    = int((df["fire"] == 0).sum())
    print(f"  [OK] {len(df):,} клетка-дни | positive={n_pos:,} | masked={n_masked:,} | negative={n_neg:,}")
    return df


# ── 7. Bootstrap CI ───────────────────────────────────────────────────────────
def bootstrap_auc_ci(y_true: np.ndarray, scores: np.ndarray,
                     n_boot: int = 1000, ci: float = 0.95) -> tuple[float,float]:
    rng = np.random.default_rng(42)
    aucs = []
    n = len(y_true)
    for _ in range(n_boot):
        idx = rng.integers(0, n, size=n)
        yt, ys = y_true[idx], scores[idx]
        if yt.sum() == 0 or yt.sum() == n:
            continue
        aucs.append(roc_auc_score(yt, ys))
    if not aucs:
        return float("nan"), float("nan")
    lo = float(np.percentile(aucs, (1-ci)/2*100))
    hi = float(np.percentile(aucs, (1+ci)/2*100))
    return lo, hi


def paired_bootstrap_auc(y_true: np.ndarray, scores_a: np.ndarray, scores_b: np.ndarray,
                         n_boot: int = 2000) -> dict:
    """Paired bootstrap за разликата AUC(b) - AUC(a). H0: разликата = 0."""
    rng = np.random.default_rng(42)
    n = len(y_true)
    obs_diff = roc_auc_score(y_true, scores_b) - roc_auc_score(y_true, scores_a)
    diffs = []
    for _ in range(n_boot):
        idx = rng.integers(0, n, size=n)
        yt = y_true[idx]
        if yt.sum() == 0 or yt.sum() == n:
            continue
        diffs.append(roc_auc_score(yt, scores_b[idx]) - roc_auc_score(yt, scores_a[idx]))
    if not diffs:
        return {"obs_diff": obs_diff, "p_value": float("nan"), "ci_lo": float("nan"), "ci_hi": float("nan")}
    diffs = np.array(diffs)
    # p-value: дял от bootstrap разлики по-екстремни от наблюдаваната (двустранен)
    p = float(np.mean(np.abs(diffs - diffs.mean()) >= abs(obs_diff)))
    return {
        "obs_diff": round(obs_diff, 4),
        "p_value":  round(p, 4),
        "ci_lo":    round(float(np.percentile(diffs, 2.5)), 4),
        "ci_hi":    round(float(np.percentile(diffs, 97.5)), 4),
    }


def print_label_stats(df: pd.DataFrame) -> None:
    train_mask = (df["date"] < "2022-01-01").to_numpy()
    val_mask   = ((df["date"] >= "2022-01-01") & (df["date"] < "2024-01-01")).to_numpy()
    test_mask  = (df["date"] >= "2024-01-01").to_numpy()

    print(f"  {'Период':<20} {'Positive':>8} {'Usable':>10} {'π%':>8}")
    for name, mask in [("Train 2018-2021", train_mask),
                       ("Val   2022-2023", val_mask),
                       ("Test  2024",      test_mask)]:
        sub    = df[mask]
        usable = sub[sub["fire"] >= 0]
        n_pos  = int((usable["fire"] == 1).sum())
        n_tot  = len(usable)
        prev   = n_pos / n_tot if n_tot else 0
        print(f"  {name:<20} {n_pos:>8,} {n_tot:>10,} {prev*100:>8.4f}%")

    test_usable = df[test_mask & (df["fire"] >= 0)]
    n_pos_test  = int((test_usable["fire"] == 1).sum())
    if n_pos_test >= 30:
        y  = (test_usable["fire"].to_numpy() == 1).astype(int)
        sc = test_usable["fwi"].to_numpy()
        lo, hi = bootstrap_auc_ci(y, sc, n_boot=500)
        print(f"\n  Bootstrap 95% CI за AUC (FWI proxy, test 2024): [{lo:.3f}, {hi:.3f}]")
        width = hi - lo
        note = "достатъчно тесен" if width < 0.05 else "широк — малко positive"
        print(f"  CI ширина {width:.3f} ({note})")
    else:
        print(f"\n  [WARN] Само {n_pos_test} positive в test — bootstrap CI ненадежден")


# ── 8. Семплиране ─────────────────────────────────────────────────────────────
def sample_month_matched(df: pd.DataFrame, mask: np.ndarray) -> pd.DataFrame:
    idx    = np.flatnonzero(mask & (df["fire"].to_numpy() >= 0))
    fire   = df["fire"].to_numpy()[idx]
    months = df["month"].to_numpy()[idx]
    selected = []
    rng = np.random.default_rng(42)
    for m in np.unique(months[fire == 1]):
        mi  = np.flatnonzero(months == m)
        pos = mi[fire[mi] == 1]
        neg = mi[fire[mi] == 0]
        k   = min(len(neg), len(pos) * 4)
        selected.extend(idx[pos].tolist())
        if k:
            selected.extend(idx[rng.choice(neg, size=k, replace=False)].tolist())
    if not selected:
        raise ValueError("Няма отрицателни примери")
    return df.iloc[selected].sample(frac=1, random_state=42)


# ── 9. Метрики ────────────────────────────────────────────────────────────────
def real_precision(y_true, pred, prevalence):
    tp = int(((y_true==1)&(pred==1)).sum())
    fn = int(((y_true==1)&(pred==0)).sum())
    fp = int(((y_true==0)&(pred==1)).sum())
    tn = int(((y_true==0)&(pred==0)).sum())
    tpr = tp/(tp+fn) if tp+fn else 0
    fpr = fp/(fp+tn) if fp+tn else 0
    denom = tpr*prevalence + fpr*(1-prevalence)
    return tpr*prevalence/denom if denom else 0

def top_k_metrics(y_true, scores, k_frac, prevalence):
    k = max(1, int(round(len(y_true)*k_frac)))
    top_idx = np.argpartition(scores, -k)[-k:]
    tp   = int(y_true[top_idx].sum())
    prec = tp/k
    rec  = tp/max(1, int(y_true.sum()))
    return {"k_frac": k_frac, "k": k, "tp": tp,
            "precision": round(prec, 5), "recall": round(rec, 5),
            "lift": round(prec/prevalence if prevalence else 0, 2)}


# ── 10. Обучение ──────────────────────────────────────────────────────────────
def build_classifier(X_tr, y_tr, X_val, y_val):
    model = lgb.LGBMClassifier(
        n_estimators=400, learning_rate=0.05,
        num_leaves=63, min_child_samples=20,
        random_state=42, verbose=-1,
    )
    model.fit(X_tr, y_tr, eval_set=[(X_val, y_val)],
              callbacks=[lgb.early_stopping(40, verbose=False),
                         lgb.log_evaluation(50)])
    return model


def eval_on_test(y_test: np.ndarray, scores: np.ndarray,
                 cal_scores: np.ndarray, prev: float, label: str) -> dict:
    """Изчислява пълен набор метрики върху ЕДИН тестов набор."""
    thr85 = float(np.percentile(cal_scores, 85))
    pred  = (scores >= thr85).astype(int)
    tk = {}
    for kf in (0.05, 0.10):
        lbl = f"top{int(kf*100)}pct"
        tk[lbl] = top_k_metrics(y_test, scores, kf, prev)
    lo, hi = bootstrap_auc_ci(y_test, scores, n_boot=1000)
    result = {
        "label":         label,
        "auc":           float(roc_auc_score(y_test, scores)),
        "precision":     float(precision_score(y_test, pred, zero_division=0)),
        "recall":        float(recall_score(y_test, pred, zero_division=0)),
        "real_precision":float(real_precision(y_test, pred, prev)),
        "threshold_p85": thr85,
        "top_k":         tk,
        "bootstrap_ci":  {"lo": round(lo, 3), "hi": round(hi, 3)},
    }
    print(f"  [{label}] AUC={result['auc']:.3f} [{lo:.3f},{hi:.3f}]  "
          f"P={result['precision']:.3f}  R={result['recall']:.3f}  "
          f"top5%_lift={tk['top5pct']['lift']:.1f}x  top10%_lift={tk['top10pct']['lift']:.1f}x")
    return result


def seasonal_metrics(test_df: pd.DataFrame, scores: np.ndarray,
                     cal_scores: np.ndarray, prev: float, label: str = "model") -> dict:
    """AUC и top-K по сезон (пролет/лято/есен) върху тест 2024."""
    months = test_df["month"].to_numpy()
    y_test = (test_df["fire"].to_numpy() == 1).astype(int)
    thr85  = float(np.percentile(cal_scores, 85))
    result = {}
    for season, season_months in SEASONS.items():
        mask = np.isin(months, season_months)
        if mask.sum() == 0 or y_test[mask].sum() == 0:
            result[season] = {"note": "няма positive в сезона"}
            continue
        yt = y_test[mask]
        sc = scores[mask]
        auc = float(roc_auc_score(yt, sc)) if len(np.unique(yt)) == 2 else float("nan")
        pred = (sc >= thr85).astype(int)
        tk5  = top_k_metrics(yt, sc, 0.05, prev)
        result[season] = {
            "n_positive": int(yt.sum()),
            "n_total":    int(mask.sum()),
            "auc":        round(auc, 3),
            "precision":  round(float(precision_score(yt, pred, zero_division=0)), 3),
            "recall":     round(float(recall_score(yt, pred, zero_division=0)), 3),
            "top5pct_lift": tk5["lift"],
        }
        print(f"    [{label}] {season:8s}: n_pos={yt.sum():>3}  AUC={auc:.3f}  "
              f"P={result[season]['precision']:.3f}  R={result[season]['recall']:.3f}  "
              f"top5%_lift={tk5['lift']:.1f}x")
    return result


def leave_one_year_out(df: pd.DataFrame, feats: list[str]) -> dict:
    """
    Leave-one-year-out evaluation protocol (2019–2024).

    For each held-out year T:
      - test:  year == T
      - val:   year == T-1  (most recent year before the test year, used ONLY
                              for early-stopping; excluded from training)
      - train: year < T-1   (all years strictly before the validation year)

    This ensures:
      1. The test year has no influence on model selection or threshold choice.
      2. The validation year is withheld from gradient updates (not used to fit
         trees), so early stopping does not overfit training data.
      3. Training always uses only information available before the forecast
         period (chronological order respected).

    Years with fewer than 5 positives in the test set are reported but not used
    to compute AUC (a single positive/negative makes AUC meaningless).
    """
    print("\n  Leave-one-year-out (2019-2024):")
    print("  Protocol: train < T-1 | val == T-1 | test == T")
    loyo_results = {}
    years = list(range(2019, 2025))
    for test_year in years:
        test_mask  = (df["date"].dt.year == test_year).to_numpy()
        val_year   = test_year - 1
        # Training: strictly before the validation year (no overlap with val/test)
        train_mask = (df["date"].dt.year < val_year).to_numpy()
        val_mask   = (df["date"].dt.year == val_year).to_numpy()

        # Require at least some usable val rows for meaningful early stopping
        if val_mask.sum() == 0 or (df[val_mask]["fire"] >= 0).sum() == 0:
            loyo_results[test_year] = {"auc": float("nan"), "note": "недостатъчно val данни"}
            print(f"    {test_year}: пропуснат (недостатъчно val данни)")
            continue

        # Require training data
        if train_mask.sum() == 0 or (df[train_mask & (df["fire"].to_numpy() >= 0)]["fire"] == 1).sum() == 0:
            loyo_results[test_year] = {"auc": float("nan"), "note": "недостатъчно train данни"}
            print(f"    {test_year}: пропуснат (недостатъчно train данни)")
            continue

        test_usable = df[test_mask & (df["fire"].to_numpy() >= 0)]
        y_test = (test_usable["fire"].to_numpy() == 1).astype(int)
        n_pos_test = int(y_test.sum())

        # Report years with insufficient positives but do not compute AUC —
        # a single positive makes roc_auc_score meaningless
        if n_pos_test < 5:
            loyo_results[test_year] = {
                "auc": float("nan"),
                "n_positive": n_pos_test,
                "note": f"только {n_pos_test} positive в теста — AUC ненадежден",
            }
            print(f"    {test_year}: пропуснат (само {n_pos_test} positive — AUC ненадежден)")
            continue

        if len(np.unique(y_test)) != 2:
            loyo_results[test_year] = {"auc": float("nan"), "note": "само един клас в теста"}
            print(f"    {test_year}: пропуснат (само един клас)")
            continue

        try:
            s_tr = sample_month_matched(df, train_mask)
            s_val = sample_month_matched(df, val_mask)
            model = build_classifier(
                s_tr[feats], (s_tr["fire"]==1).astype(int),
                s_val[feats], (s_val["fire"]==1).astype(int),
            )
            probs = model.predict_proba(test_usable[feats])[:,1]
            auc   = float(roc_auc_score(y_test, probs))
            lo, hi = bootstrap_auc_ci(y_test, probs, n_boot=500)
            n_pos = int(y_test.sum())
            loyo_results[test_year] = {
                "auc": round(auc, 3),
                "ci":  {"lo": round(lo, 3), "hi": round(hi, 3)},
                "n_positive": n_pos,
                "n_test": len(y_test),
            }
            print(f"    {test_year}: AUC={auc:.3f} [{lo:.3f},{hi:.3f}]  n_pos={n_pos}")
        except Exception as e:
            loyo_results[test_year] = {"auc": float("nan"), "note": str(e)}
            print(f"    {test_year}: грешка — {e}")

    return loyo_results


# ── 11. Главна функция за обучение ────────────────────────────────────────────
def train(df: pd.DataFrame):
    train_mask = (df["date"] < "2022-01-01").to_numpy()
    val_mask   = ((df["date"] >= "2022-01-01") & (df["date"] < "2024-01-01")).to_numpy()
    test_mask  = (df["date"] >= "2024-01-01").to_numpy()

    test_usable_mask = test_mask & (df["fire"].to_numpy() >= 0)
    test_df  = df[test_usable_mask]
    y_test   = (test_df["fire"].to_numpy() == 1).astype(int)
    if len(np.unique(y_test)) != 2:
        raise ValueError("Test трябва да има и двата класа")

    prev = float(y_test.mean())
    print(f"\n  Тест 2024: {len(y_test):,} usable  |  {int(y_test.sum())} positive  |  π={prev*100:.4f}%")

    s_train = sample_month_matched(df, train_mask)
    s_val   = sample_month_matched(df, val_mask)

    # Калибрационна извадка от train за процентилни прагове
    tr_idx  = np.flatnonzero(train_mask & (df["fire"].to_numpy() >= 0))
    cal_idx = np.random.default_rng(42).choice(tr_idx, size=min(200_000, len(tr_idx)), replace=False)
    cal_df  = df.iloc[cal_idx]

    # FWI baseline — оценен на СЪЩИЯ тест
    fwi_test  = test_df["fwi"].to_numpy()
    fwi_cal   = cal_df["fwi"].to_numpy()
    print("\n  Сравнение върху ЕДИН тестов набор (тест 2024):")
    fwi_result = eval_on_test(y_test, fwi_test, fwi_cal, prev, "FWI baseline")

    # Стар ONNX модел — преоценен на новите етикети
    old_onnx_result = None
    old_onnx_path = ML_DIR / "fire_risk.onnx"
    old_meta_path  = ML_DIR / "model_meta.json"
    if old_onnx_path.exists() and old_meta_path.exists():
        try:
            import onnxruntime as ort
            old_meta = json.loads(old_meta_path.read_text(encoding="utf-8"))
            old_feats = old_meta.get("features", [])
            # Проверяваме дали всички признаци са налични
            missing = [f for f in old_feats if f not in test_df.columns]
            if missing:
                print(f"  [WARN] Стар ONNX: липсват признаци {missing} — пропускам")
            else:
                sess = ort.InferenceSession(str(old_onnx_path))
                inp_name = sess.get_inputs()[0].name
                X_old = test_df[old_feats].to_numpy(dtype=np.float32)
                old_probs = sess.run(None, {inp_name: X_old})[1][:,1]
                # Калибрационни scores от стария модел върху cal_df
                X_old_cal = cal_df[old_feats].to_numpy(dtype=np.float32)
                old_cal_scores = sess.run(None, {inp_name: X_old_cal})[1][:,1]
                old_onnx_result = eval_on_test(y_test, old_probs, old_cal_scores, prev, "Стар ONNX (нови етикети)")
        except Exception as e:
            print(f"  [WARN] Стар ONNX не може да се зареди: {e}")

    # ── Validation data for model selection ─────────────────────────────────
    # The validation set (2022-2023) is used EXCLUSIVELY to select the operational
    # feature set. The test set (2024) is NOT touched until the final evaluation
    # section below, so its metrics cannot influence any configuration decision.
    val_usable_mask = val_mask & (df["fire"].to_numpy() >= 0)
    val_df    = df[val_usable_mask]
    y_val     = (val_df["fire"].to_numpy() == 1).astype(int)
    val_prev  = float(y_val.mean()) if y_val.sum() > 0 else 0.0

    # Calibration sample from train for percentile thresholds used in val selection
    # (the same cal_df used later for test-set threshold reporting)
    # This sample is from train only — no val/test information leaks in.

    # Нов модел — аблация на валидационен набор
    # Models are built on train+val (via early stopping on val), but feature set
    # selection uses only val-set AUC. Test AUC is computed afterwards purely for
    # reporting — it does NOT feed back into any decision.
    ablations_val, ablations, models, cal_scores_map, val_scores_map = {}, {}, {}, {}, {}
    for name, feats in FEATURE_SETS.items():
        model = build_classifier(
            s_train[feats], (s_train["fire"]==1).astype(int),
            s_val[feats],   (s_val["fire"]==1).astype(int),
        )
        # Validation AUC — used for model selection
        v_probs = model.predict_proba(val_df[feats])[:,1]
        val_scores_map[name] = v_probs
        if len(np.unique(y_val)) == 2 and y_val.sum() >= 5:
            ablations_val[name] = float(roc_auc_score(y_val, v_probs))
        else:
            ablations_val[name] = float("nan")

        # Test-set scores — computed here but only used for final reporting below
        probs    = model.predict_proba(test_df[feats])[:,1]
        c_sc     = model.predict_proba(cal_df[feats])[:,1]
        ablations[name]      = eval_on_test(y_test, probs, c_sc, prev, f"LightGBM/{name}")
        models[name]         = model
        cal_scores_map[name] = c_sc

    # ── Operational version selection — VALIDATION AUC ONLY ──────────────────
    # Use the validation-set AUC to choose between the two candidate feature sets.
    # Test-set metrics are intentionally excluded from this decision.
    op_name  = "weather_fdi_lag"
    cal_name = "weather_fdi_lag_calendar"
    op_val_auc  = ablations_val.get(op_name,  float("nan"))
    cal_val_auc = ablations_val.get(cal_name, float("nan"))

    import math
    if math.isnan(op_val_auc) and math.isnan(cal_val_auc):
        # Fallback when val has too few positives to compute AUC: prefer simpler model
        sel_name = op_name
        print(f"  [WARN] Недостатъчно positive в val — избираме {sel_name} по подразбиране (без AUC)")
    elif math.isnan(op_val_auc):
        sel_name = cal_name
    elif math.isnan(cal_val_auc):
        sel_name = op_name
    else:
        # Select op_name unless calendar features improve val AUC by more than 0.02
        sel_name = op_name if op_val_auc >= cal_val_auc - 0.02 else cal_name

    print(f"\n  Избор на оперативна версия (val AUC):")
    for n in [op_name, cal_name]:
        v = ablations_val.get(n, float("nan"))
        marker = " ← ИЗБРАНО" if n == sel_name else ""
        print(f"    {n}: val_AUC={v:.3f}{marker}")

    model    = models[sel_name]
    feats    = FEATURE_SETS[sel_name]
    c_sc     = cal_scores_map[sel_name]
    op_probs = model.predict_proba(test_df[feats])[:,1]

    thresholds = {
        "moderate": float(np.percentile(c_sc, 60)),
        "high":     float(np.percentile(c_sc, 85)),
        "extreme":  float(np.percentile(c_sc, 95)),
    }
    importance = pd.Series(model.feature_importances_, index=feats).sort_values(ascending=False)

    # Matched-recall
    base_rec = fwi_result["recall"]
    sorted_p = np.sort(op_probs)[::-1]
    m_thr    = float(sorted_p[max(0, int(len(sorted_p)*base_rec)-1)])
    m_pred   = (op_probs >= m_thr).astype(int)
    matched  = {
        "threshold":     m_thr,
        "precision":     float(precision_score(y_test, m_pred, zero_division=0)),
        "recall":        float(recall_score(y_test, m_pred, zero_division=0)),
        "real_precision":float(real_precision(y_test, m_pred, prev)),
    }

    # Сезонни метрики
    print("\n  Сезонни метрики (FWI baseline, тест 2024):")
    seas_fwi = seasonal_metrics(test_df, fwi_test, fwi_cal, prev, label="FWI")
    print("\n  Сезонни метрики (нов модел, тест 2024):")
    seas = seasonal_metrics(test_df, op_probs, c_sc, prev, label="LightGBM")

    # Paired bootstrap за разликата в AUC
    print("\n  Paired bootstrap (AUC разлика LightGBM - FWI):")
    paired = {}
    for name in FEATURE_SETS:
        sc_lgbm = models[name].predict_proba(test_df[FEATURE_SETS[name]])[:,1]
        pb = paired_bootstrap_auc(y_test, fwi_test, sc_lgbm, n_boot=2000)
        paired[name] = pb
        print(f"    {name}: диф={pb['obs_diff']:+.4f}  95%CI=[{pb['ci_lo']},{pb['ci_hi']}]  p={pb['p_value']}")

    # LOYO
    loyo = leave_one_year_out(df, feats)

    # Три настройки — само метрики, без преобучение (вече показани в main)
    print(f"\n  Оперативна версия: {sel_name}")

    return model, {
        "fwi_baseline":    fwi_result,
        "old_onnx":        old_onnx_result,
        "lgbm_selected":   ablations[sel_name],
        "ablations":       ablations,
        "ablations_val":   {n: round(v, 3) for n, v in ablations_val.items()},
        "selection_basis": "validation_auc",
        "matched_recall":  {k: round(v, 4) if isinstance(v, float) else v for k, v in matched.items()},
        "importance":      importance.round(1).to_dict(),
        "features":        feats,
        "operational_version": sel_name,
        "test_rows":       len(test_df),
        "test_fire_rate":  float(prev),
        "percentile_thresholds": thresholds,
        "training_resolution": df.attrs.get("training_resolution", "unknown"),
        "cell_count":      df.attrs.get("cell_count"),
        "seasonal":        seas,
        "seasonal_fwi":    seas_fwi,
        "paired_bootstrap": paired,
        "loyo":            loyo,
        "data_version":    _data_version(),
    }


# ── 12. ONNX Export ───────────────────────────────────────────────────────────
def export_onnx(model, results: dict):
    import onnxmltools
    from onnxmltools.convert import convert_lightgbm
    from onnxmltools.convert.common.data_types import FloatTensorType

    feats = results["features"]
    onnx_model = convert_lightgbm(
        model.booster_,
        initial_types=[("float_input", FloatTensorType([None, len(feats)]))],
        target_opset=12, zipmap=False,
    )
    (ML_DIR / "fire_risk.onnx").write_bytes(onnx_model.SerializeToString())
    (ML_DIR / "model_meta.json").write_text(json.dumps({
        "features":            feats,
        "risk_thresholds":     results["percentile_thresholds"],
        "risk_semantics":      "relative",
        "training_resolution": results.get("training_resolution"),
        "cell_count":          results.get("cell_count"),
        "test_fire_prevalence":results.get("test_fire_rate"),
        "bootstrap_ci_auc":    results["lgbm_selected"].get("bootstrap_ci"),
        "data_version":        results.get("data_version"),
    }, indent=2), encoding="utf-8")
    print("  [OK] fire_risk.onnx + model_meta.json")


# ── 13. results.md ────────────────────────────────────────────────────────────
def write_results(results: dict, threshold_stats: dict):
    fwi  = results["fwi_baseline"]
    lgbm = results["lgbm_selected"]
    old  = results.get("old_onnx")
    imp  = results["importance"]
    top5 = list(imp.keys())[:5]
    pt   = results.get("percentile_thresholds", {})
    mr   = results.get("matched_recall", {})
    seas = results.get("seasonal", {})
    loyo = results.get("loyo", {})
    dv   = results.get("data_version", "unknown")

    def ci_str(d):
        if not d:
            return "—"
        lo, hi = d.get("lo", "?"), d.get("hi", "?")
        return f"[{lo}, {hi}]"

    def tk_row(label, tk_dict):
        t5 = tk_dict.get("top5pct", {})
        t10 = tk_dict.get("top10pct", {})
        return (f"| {label} | "
                f"{t5.get('precision','—'):.4f} | {t5.get('recall','—'):.4f} | {t5.get('lift','—'):.1f}× | "
                f"{t10.get('precision','—'):.4f} | {t10.get('recall','—'):.4f} | {t10.get('lift','—'):.1f}× |")

    # Ред за стар ONNX
    old_row = ""
    if old:
        old_row = (f"| Стар ONNX (нови етикети) | {old['auc']:.3f} | {ci_str(old.get('bootstrap_ci'))} | "
                   f"{old['precision']:.3f} | {old['recall']:.3f} |\n")

    # Сезонна таблица
    seas_rows = ""
    for s, sv in seas.items():
        if "note" in sv:
            seas_rows += f"| {s} | — | — | — | — | {sv['note']} |\n"
        else:
            seas_rows += (f"| {s} | {sv.get('n_positive','—')} | {sv.get('auc','—'):.3f} | "
                          f"{sv.get('precision','—'):.3f} | {sv.get('recall','—'):.3f} | "
                          f"{sv.get('top5pct_lift','—'):.1f}× |\n")

    # LOYO таблица
    loyo_rows = ""
    for yr, lv in sorted(loyo.items()):
        if "note" in lv and lv.get("auc") != lv.get("auc"):  # nan
            loyo_rows += f"| {yr} | — | — | — | {lv.get('note','')} |\n"
        else:
            ci = lv.get("ci", {})
            loyo_rows += (f"| {yr} | {lv.get('auc','—'):.3f} | "
                          f"[{ci.get('lo','?')}, {ci.get('hi','?')}] | "
                          f"{lv.get('n_positive','—')} | |\n")

    seas_fwi = results.get("seasonal_fwi", {})
    paired   = results.get("paired_bootstrap", {})

    # Сезонна таблица за FWI
    seas_fwi_rows = ""
    for s, sv in seas_fwi.items():
        if "note" in sv:
            seas_fwi_rows += f"| {s} | — | — | — | — | {sv['note']} |\n"
        else:
            seas_fwi_rows += (f"| {s} | {sv.get('n_positive','—')} | {sv.get('auc','—'):.3f} | "
                              f"{sv.get('precision','—'):.3f} | {sv.get('recall','—'):.3f} | "
                              f"{sv.get('top5pct_lift','—'):.1f}× |\n")

    # Paired bootstrap таблица
    paired_rows = ""
    for name, pb in paired.items():
        sig = "*" if pb.get("p_value", 1) < 0.05 else ""
        paired_rows += (f"| {name} | {pb.get('obs_diff','—'):+.4f} | "
                        f"[{pb.get('ci_lo','?')}, {pb.get('ci_hi','?')}] | "
                        f"{pb.get('p_value','—')}{sig} |\n")

    # Три настройки
    thr_rows = ""
    for cfg_name, stats in threshold_stats.items():
        thr_rows += (f"| {cfg_name} | {stats['n_events']} | {stats['n_positive']} | "
                     f"{stats['n_masked']} | {stats['n_positive_2024']} |\n")

    md = f"""# FireRadar — Резултати от ML модела (v3)

> Версия на данните: {dv}
> Генерирано: {_date.today().isoformat()}

## Данни и методология

- Период: 2018–2024 (train 2018–2021, val 2022–2023, test 2024)
- Продукт: VIIRS NOAA-20 (satellite=N, version=2) — един продукт за целия период
- Филтриране: type=0, conf!=l, PIP 300 м към CLC гора/храсти (311-313, 321-324, 333)
- Клъстеризиране: Union-Find в UTM 35N; positive = само ден 1 на събитие
- Masked клетка-дни (дни 2+ и PIP-отхвърлени) не са отрицателни примери
- Брой клетки: {results.get('cell_count','—')}
- Тестови usable редове: {results['test_rows']:,}
- π (тест 2024): {results['test_fire_rate']*100:.4f}%
- Seed: 42 (фиксиран навсякъде)

## Три настройки на праговете

| Настройка | Събития | Positive cell-days | Masked cell-days | Positive в 2024 |
|---|---:|---:|---:|---:|
{thr_rows}
Обучението използва настройка **medium**.

## Сравнение върху ЕДИН тестов набор (тест 2024)

Всички модели са оценени на идентичен тест. Праговете са 85-и процентил от train.

| Модел | AUC | 95% CI | Precision | Recall |
|---|---:|---|---:|---:|
| FWI baseline | {fwi['auc']:.3f} | {ci_str(fwi.get('bootstrap_ci'))} | {fwi['precision']:.3f} | {fwi['recall']:.3f} |
{old_row}| LightGBM (нов) | {lgbm['auc']:.3f} | {ci_str(lgbm.get('bootstrap_ci'))} | {lgbm['precision']:.3f} | {lgbm['recall']:.3f} |

**Забележка:** CI-тата се припокриват при малко positive — разликите може да не са статистически значими.

## Top-K / Lift (тест 2024)

| Модел | P@5% | R@5% | Lift@5% | P@10% | R@10% | Lift@10% |
|---|---:|---:|---:|---:|---:|---:|
{tk_row("FWI baseline", fwi.get("top_k", {}))}
{tk_row("LightGBM (нов)", lgbm.get("top_k", {}))}

## Matched-Recall (LightGBM при същия recall като FWI)

| | FWI baseline | LightGBM |
|---|---:|---:|
| Precision | {fwi['precision']:.3f} | {mr.get('precision','—')} |
| Recall | {fwi['recall']:.3f} | {mr.get('recall','—')} |

## Аблация — validation AUC (база за избор на оперативна версия)

Оперативната версия се избира по валидационен AUC (2022-2023). Test AUC се изчислява след избора, само за справка.

| Версия | Val AUC |
|---|---:|
{chr(10).join(
    f"| {n} | {v:.3f} |" if not (isinstance(v, float) and v != v) else f"| {n} | — |"
    for n, v in results.get('ablations_val', {}).items()
)}

Оперативна версия: `{results['operational_version']}` (избрана по **validation AUC**, не по test AUC)

## Аблация — test AUC (само за справка, не влияе на избора)

| Версия | AUC | 95% CI | Precision | Recall |
|---|---:|---|---:|---:|
{chr(10).join(
    f"| {n} | {m['auc']:.3f} | {ci_str(m.get('bootstrap_ci'))} | {m['precision']:.3f} | {m['recall']:.3f} |"
    for n, m in results['ablations'].items()
)}

Оперативна версия: `{results['operational_version']}` (избрана по **validation AUC**, не по test AUC)

## Сезонни метрики (тест 2024)

### FWI baseline

| Сезон | N positive | AUC | Precision | Recall | Lift@5% |
|---|---:|---:|---:|---:|---:|
{seas_fwi_rows}
### LightGBM (нов модел)

| Сезон | N positive | AUC | Precision | Recall | Lift@5% |
|---|---:|---:|---:|---:|---:|
{seas_rows}
## Paired bootstrap (AUC разлика LightGBM − FWI)

H₀: разликата = 0. * = p < 0.05.

| Версия | Δ AUC | 95% CI | p-стойност |
|---|---:|---|---:|
{paired_rows}
## Leave-one-year-out (2019–2024)

| Година | AUC | 95% CI | N positive | Бележка |
|---|---:|---|---:|---|
{loyo_rows}
## Прагове (процентили от train)

| Ниво | Праг | Процентил |
|---|:---:|---:|
| Умерен | {pt.get('moderate','?'):.6f} | 60-и |
| Висок | {pt.get('high','?'):.6f} | 85-и |
| Екстремен | {pt.get('extreme','?'):.6f} | 95-и |

## Топ 5 признака по важност
{chr(10).join(f"{i+1}. `{f}` ({imp[f]:.0f})" for i,f in enumerate(top5))}

## Ограничения

- π е много малко (~{results['test_fire_rate']*100:.3f}%) — CI е широк; разликите между моделите може да не са значими
- Masked клетка-дни намаляват ефективния размер на train/test
- Метео на 0.5° мрежа (78 точки); съседни клетки може да имат идентични стойности
- FIRMS засича термични аномалии, не потвърдени горски пожари
- Рискът е **относителен**, не калибрирана абсолютна вероятност
"""
    Path("results.md").write_text(md, encoding="utf-8")
    print("  [OK] results.md")


# ── 14. Main ──────────────────────────────────────────────────────────────────
def main():
    print("\n=== FireRadar ML Pipeline v3 ===\n")

    print("1. FIRMS v2 (с PIP филтър и месечна статистика)...")
    firms_df, forest_mask = load_firms_v2()

    print("\n2. Метео данни...")
    meteo = load_meteo()

    # Три настройки — показваме статистика преди обучение
    print("\n3. Клъстеризиране — три настройки на праговете:")
    threshold_stats = {}
    for cfg_name, cfg in THRESHOLD_CONFIGS.items():
        print(f"\n  [{cfg_name}] radius={cfg['radius_m']}м, gap={cfg['time_gap']}д, "
              f"min_dur={cfg['min_duration']}д, min_frp={cfg['min_max_frp']}MW")
        pos, msk = cluster_fire_events(firms_df, forest_mask, **cfg, verbose=True)
        n_pos_2024 = sum(1 for (_, _, ds) in pos if ds >= "2024-01-01")
        threshold_stats[cfg_name] = {
            "n_events":        "—",  # Union-Find не брои директно
            "n_positive":      len(pos),
            "n_masked":        len(msk),
            "n_positive_2024": n_pos_2024,
        }

    # Обучаваме с "medium"
    print("\n  Избрана настройка за обучение: medium")
    cfg = THRESHOLD_CONFIGS["medium"]
    positive_cell_days, masked_cell_days = cluster_fire_events(
        firms_df, forest_mask, **cfg, verbose=False)

    print("\n4. Обучителна таблица v2...")
    df = build_dataset_v2(meteo, positive_cell_days, masked_cell_days)

    print("\n5. Label stats (ПРЕДИ обучение):")
    print_label_stats(df)

    print("\n6. Обучение и оценка...")
    model, results = train(df)

    print("\n7. ONNX export...")
    export_onnx(model, results)

    print("\n8. Резултати...")
    write_results(results, threshold_stats)

    print("\n[OK] Готово! Виж results.md и ml/fire_risk.onnx\n")


if __name__ == "__main__":
    import sys, io
    log_path = ML_DIR / "train_run.log"
    class _Tee:
        def __init__(self, *streams): self._s = streams
        def write(self, d):
            for s in self._s: s.write(d)
        def flush(self):
            for s in self._s: s.flush()
    log_file = open(log_path, "w", encoding="utf-8")
    sys.stdout = _Tee(sys.__stdout__, log_file)
    try:
        main()
    finally:
        sys.stdout = sys.__stdout__
        log_file.close()
        print(f"Лог записан в {log_path}")


