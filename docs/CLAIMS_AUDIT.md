# FireRadar — Одит на числови твърдения (CLAIMS_AUDIT)

> Цел: всяко числово твърдение в документацията да има проверима команда зад него или да бъде маркирано за замяна/премахване.
>
> **Правила:** Не се правят промени по .docx/.pdf/.pptx. Таблицата описва само какво трябва да се провери или поправи в .md файловете и кода.
>
> Статус ключ:
> - ✅ **Потвърди** — командата и изходният файл са посочени; числото може да се верифицира без предположения.
> - ⚠ **Замени** — числото е от по-стара версия или противоречи на друго място; трябва да се актуализира след изпълнение на посочената команда.
> - ❌ **Премахни** — числото е от невалидна или оттеглена версия и не може да бъде верифицирано.
> - 🔲 **TODO** — не е измерено; попълни след изпълнение на съответния benchmark/тест.

---

## Данни — FIRMS засичания

| Твърдение | Файл | Команда / Изходен файл | Има ли измерване | Действие |
|---|---|---|---|---|
| **46 578** точки (VIIRS NOAA-20, satellite=N, version=2) | `DONEWORK.md`, `PROJECT_GUIDE.md` | `python firms_analysis.py` → отпечатва броя при зареждане | ✅ — `load_firms_v2()` брои реално | Потвърди след `python firms_analysis.py` |
| **45 812** след филтър < 2025-01-01 | `DONEWORK.md` | `python firms_analysis.py` | ✅ | Потвърди |
| **40 496** след filtr type=0 | `DONEWORK.md` | `python firms_analysis.py` | ✅ | Потвърди |
| **37 853** след filtr conf!='l' | `DONEWORK.md` | `python firms_analysis.py` | ✅ | Потвърди |
| **7 398** след PIP (19.5% от 37 853) | `DONEWORK.md` | `python firms_analysis.py` | ✅ | Потвърди |
| **3 694** уникални клетка-дни след PIP | `DONEWORK.md` | `python firms_analysis.py` | ✅ | Потвърди |
| **65 929** засичания | `DONEWORK.md` (Блок 1, checkbox) | — | ❌ — изрично отбелязано като „по-стара версия"; текущият CSV има 46 578 | Замени с 46 578 в чекбокса на Блок 1 |

---

## ML модел — брой клетки и редове

| Твърдение | Файл | Команда / Изходен файл | Има ли измерване | Действие |
|---|---|---|---|---|
| **1 358** клетки (0.1°, изрязани по GADM) | `README.md`, `PROJECT_GUIDE.md`, `results.md`, `docs/ARCHITECTURE.md` | `SELECT COUNT(*) FROM cells;` (след generateCells) или `python ml/train.py` → header | ✅ — `results.md` и `model_meta.json` | Потвърди с `SELECT COUNT(*) FROM cells;` |
| **78** метеорологични точки (0.5° мрежа) | `PROJECT_GUIDE.md` | `python -c "import numpy as np; ..."` или header в `ml/train.py` | ✅ — изчислимо от bbox/step | Потвърди |
| **2 971 304** обучителни реда | `PROJECT_GUIDE.md` | `python ml/train.py` → отпечатва train size | 🔲 — не е верифицирано независимо от train изпълнение | TODO: изпълни `python ml/train.py` и запиши |
| **497 028** тестови реда | `PROJECT_GUIDE.md` | `python ml/train.py` | 🔲 | TODO |
| **496 967** usable тестови реда | `results.md` | `python ml/train.py` | ✅ — от последното обучение | Потвърди при следващо обучение |
| π **~0.36%** (PROJECT_GUIDE) | `PROJECT_GUIDE.md` | `python ml/train.py` → `prevalence` | ⚠ — `results.md` казва 0.0235%; несъответствие | Замени: `results.md` е по-актуален (0.0235%) |
| π **0.0235%** | `results.md` | `python ml/train.py` | ✅ — от последното обучение | Потвърди |

---

## ML модел — метрики

| Твърдение | Файл | Команда / Изходен файл | Има ли измерване | Действие |
|---|---|---|---|---|
| AUC FWI baseline **0.689** | `PROJECT_GUIDE.md`, `README.md` | `python ml/train.py` | ⚠ — `results.md` дава 0.756 за FWI baseline; несъответствие | Замени в `README.md` и `PROJECT_GUIDE.md` с 0.756 (от `results.md`) |
| AUC LightGBM **0.706** | `PROJECT_GUIDE.md`, `README.md` | `python ml/train.py` | ⚠ — `results.md` дава 0.677; несъответствие | Замени с 0.677 (от `results.md`) |
| AUC CI **0.632–0.723** | `docs/ARCHITECTURE.md`, `PROJECT_GUIDE.md` | `python ml/train.py` → bootstrap CI | ✅ — от `results.md` LightGBM CI | Потвърди (отговаря на [0.632, 0.723] в `results.md`) |
| Recall при 85-и пр. **37.8% (LightGBM) / 53.4% (FWI)** | `PROJECT_GUIDE.md` | `python ml/train.py` | ⚠ — `results.md` дава Recall 0.410 (LightGBM) / 0.538 (FWI); стойностите са несъответстващи | Замени с данни от `results.md` |
| Precision при 85-и пр. **~80% / ~60%** | `PROJECT_GUIDE.md` | `python ml/train.py` | ⚠ — `results.md` дава precision ~0.001 при реална честота; не ~80%; `~80%` вероятно е на изкуствена извадка | Уточни контекст или премахни |
| Прагове (Moderate 0.14838…, High 0.24602…, Extreme 0.34731…) | `docs/ARCHITECTURE.md`, `results.md` | `cat ml/model_meta.json \| python -m json.tool` | ✅ — директно от `model_meta.json` | Потвърди с `cat ml/model_meta.json` |
| Топ-5 признака: dc(130), ffmc(98), temp_lag3(90), humidity(83), temp(68) | `results.md` | `python ml/train.py` → feature importance | ✅ — от последното обучение | Потвърди при следващо обучение |

---

## Тестове

| Твърдение | Файл | Команда | Има ли измерване | Действие |
|---|---|---|---|---|
| **66** API unit/route теста | `PROJECT_GUIDE.md`, `DONEWORK.md`, `docs/PLAN.md` | `cd apps/api && pnpm test 2>&1 \| tail -5` | 🔲 — броят е от последно изпълнение; трябва реална проверка | TODO: изпълни и запиши изхода в `docs/measurements.md` |
| **1** DB integration тест | `PROJECT_GUIDE.md` | `cd apps/api && pnpm test 2>&1 \| grep integration` | 🔲 | TODO |
| **9** shared теста | `PROJECT_GUIDE.md` | `cd packages/shared && pnpm test 2>&1 \| tail -5` | 🔲 | TODO |
| **12** Python ML unit теста | `PROJECT_GUIDE.md` | `cd ml && python -m pytest test_train.py -v 2>&1 \| tail -5` | 🔲 | TODO |
| „all 67 API tests passed" | `docs/PLAN.md` | `cd apps/api && pnpm test` | ⚠ — `PROJECT_GUIDE.md` казва 66; несъответствие с 67 в PLAN.md | Замени в `PLAN.md` след реално изпълнение |

---

## Инфраструктура и данни

| Твърдение | Файл | Команда / Изходен файл | Има ли измерване | Действие |
|---|---|---|---|---|
| **8** наблюдателни кули | `DONEWORK.md` | `SELECT COUNT(*) FROM watch_towers;` | 🔲 | TODO: изпълни срещу dev DB |
| **4** recon, **4** tanker дрона | `DONEWORK.md` | `SELECT type, COUNT(*) FROM drones GROUP BY type;` | 🔲 | TODO |
| **1 358** клетки на картата (`/risk/cells` → `1358`) | `DONEWORK.md` | `curl http://localhost:3000/risk/cells \| jq 'length'` | 🔲 | TODO |
| PostgreSQL **16** + PostGIS **3.4** | `PROJECT_GUIDE.md` | `docker compose exec db psql -U fireradar -c "SELECT PostGIS_Full_Version();"` | ✅ — от `docker-compose.yml` (`postgis/postgis:16-3.4`) | Потвърди с горната команда |
| Node.js **22 LTS** | `PROJECT_GUIDE.md` | `node --version` | ✅ — от `Dockerfile` | Потвърди |
| JWT access живот **15 мин** | `PROJECT_GUIDE.md` | `grep -r "expiresIn\|15m\|900" apps/api/src/routes/auth.ts` | ✅ — от код в `auth.ts` | Потвърди |
| bcrypt **10 рунди** | `PROJECT_GUIDE.md` | `grep -r "bcrypt\|saltRounds\|10" apps/api/src/routes/auth.ts` | ✅ — от код | Потвърди |
| Rate limit вход **10 / 15 мин** | `PROJECT_GUIDE.md`, `README.md` | `grep -r "rateLimit\|max.*10\|timeWindow" apps/api/src/routes/auth.ts` | ✅ — от код | Потвърди |
| Rate limit сигнали **5 / час** | `PROJECT_GUIDE.md` | `grep -r "rateLimit" apps/api/src/routes/alerts.ts` | ✅ — от код | Потвърди |
| CORINE GeoJSON **~399 MB** | `PROJECT_GUIDE.md` | `ls -lh data/clc2018_bgr.geojson` | 🔲 | TODO: изпълни ако файлът е наличен |
| pool max **10** | `PROJECT_GUIDE.md` | `grep -r "max.*10\|pool" apps/api/src/db/client.ts` | 🔲 | TODO: провери `client.ts` |
| **250 000 точки** | Навсякъде (PDF/PPTX) | — | ❌ — не присъства в .md; ако е в бинарни файлове, не се обработва тук | Провери ръчно в PDF/PPTX; вероятно оттеглено твърдение |

---

## Несъответствия между файлове (обобщение)

| Параметър | `README.md` / `PROJECT_GUIDE.md` | `results.md` | Препоръка |
|---|---|---|---|
| AUC FWI baseline | 0.689 | 0.756 | Използвай 0.756 (по-актуален файл) |
| AUC LightGBM | 0.706 | 0.677 | Използвай 0.677 |
| π (честота на пожари) | ~0.36% | 0.0235% | Използвай 0.0235%; 0.36% вероятно е от изкуствена извадка |
| Recall LightGBM | 37.8% | 41.0% (Recall 0.410) | Уточни контекст (праг 85-и пр. или matched-recall) |
| Брой API тестове | 66 | — | 67 в PLAN.md; провери реално |

---

*Последна проверка: попълни при изпълнение на командите.*
