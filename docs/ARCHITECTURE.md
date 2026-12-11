# Architecture — FireRadar

> **Дата на последна актуализация:** TODO (попълни при следваща проверка)
>
> Таблиците по-долу разграничават **реално внедреното** (работи в Docker Compose или е верифицирано с тест) от **планираното** (описано в код/документация, но не стартирано срещу продукция).
>
> Регулаторни / правни защити са описани като **технически ограничения**; те изискват ръчна правна проверка преди оперативна употреба.

---

## Компоненти — Реално внедрено vs. Планирано

| Компонент | Реално внедрено | Планирано / Не верифицирано |
|---|---|---|
| **База данни** | PostgreSQL 16 + PostGIS 3.4 (Docker image `postgis/postgis:16-3.4`; schema.sql + 12 версионни миграции) | — |
| **API** | Fastify 5.x, Node.js 22 LTS; всички route файлове компилират и тестовете минават | Хоризонтално мащабиране (повече от 1 replica) — не е тествано; `InProcessRealtimeBus` не поддържа multi-instance |
| **Realtime (WebSocket)** | `InProcessRealtimeBus` (Node.js EventEmitter); `/ws/public` и `/ws/ops`; heartbeat 30 s; JWT expiry close | Redis Pub/Sub за multi-process fan-out — не е внедрено |
| **ML модел** | LightGBM → ONNX (opset 12); зареден при стартиране на API; inference при `/risk/cells`; 1 358 клетки, 20 признака | Периодично преобучение (cron/CI pipeline) — не е автоматизирано |
| **FIRMS импорт** | Почасова задача `importRecentFires` (последните 2 дни, NRT); исторически импорт `importFires` (2018–2025 CSV) | Real-time FIRMS stream (не VIIRS NRT polling) |
| **Push нотификации** | Expo SDK; `notifySubscribersNear` с ST_DWithin; `push_subscriptions` таблица с GiST | iOS/Android delivery rate — не е измерена; зависи от Expo инфраструктура |
| **Дронове** | Симулирано движение (60 стъпки в Node.js setInterval); `FOR UPDATE SKIP LOCKED` при dispatch; `drone_missions` одит | Реален MAVLink полет — само при `ALLOW_REAL_HARDWARE=true` в bridge; не тестван срещу реален хардуер |
| **Hardware Bridge** | Python сервис; MAVLink + MQTT; ArduPilot SITL профил (`docker compose --profile sim`) | Интеграция с реален дрон хардуер — изисква `ALLOW_REAL_HARDWARE=true` и физически дрон |
| **Въздушно пространство** | `airspace_zones` таблица; `checkDispatchAirspace` блокира `NOTAM_ACTIVE` / `GVA_RESTRICTED`; предупреждение за `NATURA2000` | Автоматично синхронизиране с реална NOTAM/SUA база данни — не е внедрено |
| **Сигурност** | bcrypt, JWT httpOnly cookies, CSRF double-submit, Turnstile (опционален), rate limits, sensor API key SHA-256 | SOC2/ISO27001 одит — не е извършван |
| **Докер инфраструктура** | Caddy reverse proxy, Cloudflare Tunnel (профил `tunnel`), Mosquitto MQTT | Kubernetes / auto-scaling — не е разглеждан |

---

## Регулаторни защити — като технически ограничения

> Следните механизми са внедрени като технически ограничения в кода. **Те не заместват правна проверка** за съответния регулаторен режим.

| Механизъм | Техническо изпълнение | Изисква правна проверка |
|---|---|---|
| Блокиране на dispatch в NOTAM/GVA зони | `checkDispatchAirspace` → HTTP 409 при `NOTAM_ACTIVE` / `GVA_RESTRICTED` зони в `airspace_zones`; запис в `audit_log` | Да — зоните трябва да се зареждат от официален NOTAM/SUAS доставчик; ръчно попълнената таблица не е еквивалент |
| NATURA2000 предупреждение | Dispatch продължава с предупреждение в отговора; не блокира | Да — полетите над Натура 2000 може да изискват разрешение по националното законодателство |
| Граница на България (координатна проверка) | `ST_Intersects` срещу GADM граница при POST /sensors/tower-alert и dispatch | Частично — гарантира само геометрична принадлежност; не заместват разрешение за полет |
| Одит лог | `audit_log` таблица; записва actor, action, target, details (JSONB); не може да се изтрива чрез API | Да — за съответствие с GDPR и оперативни изисквания трябва да се дефинира retention policy |
| Сензорни API ключове | SHA-256 хеш в DB; суровият ключ само при създаване | Да — физическата сигурност на сензорните устройства е извън обхвата на кода |

---

## ML модел

Метаданните в `ml/model_meta.json` описват модел за относителен риск върху клетки с резолюция 0.1 градуса; броят клетки е 1358. Резултатът е относителен риск, а не калибрирана вероятност за пожар.

### Признаци

Моделът използва 20 признака, в реда от метаданните:

1. `temp`
2. `humidity`
3. `wind_speed`
4. `precip`
5. `fwi`
6. `ffmc`
7. `dmc`
8. `dc`
9. `isi`
10. `bui`
11. `veg_type`
12. `fwi_lag1`
13. `fwi_lag2`
14. `fwi_lag3`
15. `temp_lag1`
16. `temp_lag2`
17. `temp_lag3`
18. `precip_lag1`
19. `precip_lag2`
20. `precip_lag3`

### Прагове и оценка

| Ниво | Праг от `risk_thresholds` |
| --- | ---: |
| Умерен (`moderate`) | 0.14838048935866474 |
| Висок (`high`) | 0.24602598292389816 |
| Екстремен (`extreme`) | 0.3473144930240087 |

Bootstrap доверителният интервал за AUC е 0.632–0.723 (`bootstrap_ci_auc.lo`–`bootstrap_ci_auc.hi`).

Версията на данните е `firms_bulgaria_2018_2025.csv:be1745a7, firms_forest_mask.npy:8228009e`.

### Зареждане в API и Docker

`apps/api/src/services/model.ts` избира `/app/ml`, когато там съществува `fire_risk.onnx`; иначе използва `ml` спрямо директорията на модула. От избраната директория API чете `model_meta.json`.

`apps/api/Dockerfile.compose` копира `ml/fire_risk.onnx` и `ml/model_meta.json` в `/app/ml/`.

---

## ML модел (детайли)

### Признаци

Моделът използва 20 признака, в реда от метаданните:

1. `temp`
2. `humidity`
3. `wind_speed`
4. `precip`
5. `fwi`
6. `ffmc`
7. `dmc`
8. `dc`
9. `isi`
10. `bui`
11. `veg_type`
12. `fwi_lag1`
13. `fwi_lag2`
14. `fwi_lag3`
15. `temp_lag1`
16. `temp_lag2`
17. `temp_lag3`
18. `precip_lag1`
19. `precip_lag2`
20. `precip_lag3`

### Прагове и оценка

| Ниво | Праг от `risk_thresholds` |
| --- | ---: |
| Умерен (`moderate`) | 0.14838048935866474 |
| Висок (`high`) | 0.24602598292389816 |
| Екстремен (`extreme`) | 0.3473144930240087 |

Bootstrap доверителният интервал за AUC е 0.632–0.723 (`bootstrap_ci_auc.lo`–`bootstrap_ci_auc.hi`).

Версията на данните е `firms_bulgaria_2018_2025.csv:be1745a7, firms_forest_mask.npy:8228009e`.

### Зареждане в API и Docker

`apps/api/src/services/model.ts` избира `/app/ml`, когато там съществува `fire_risk.onnx`; иначе използва `ml` спрямо директорията на модула. От избраната директория API чете `model_meta.json`.

`apps/api/Dockerfile.compose` копира `ml/fire_risk.onnx` и `ml/model_meta.json` в `/app/ml/`.
