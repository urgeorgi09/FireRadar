# FireRadar — технически справочник на проекта

Документът описва кода и конфигурацията на проекта към 15 ноември 2026 г.: архитектурата, потока на данните, наличните функции, ограниченията и препоръчителните стъпки за работа. Системата е на живо на **https://fireradar-bg.org** (публична карта) и **https://admin.fireradar-bg.org** (екипен вход).

## 1. Какво представлява приложението

FireRadar е уеб приложение за наблюдение и демонстрация на пожарен риск в България. То комбинира:

- географски слой на България и CORINE Land Cover;
- исторически засичания от NASA FIRMS/VIIRS;
- метеорологични данни от Open-Meteo;
- FWI изчисление с памет между дните и отделен LightGBM модел, експортиран в ONNX;
- карта за публичен посетител;
- отделен интерфейс за диспечер и администратор;
- симулационни данни за кули, сигнали и дронове;
- PostgreSQL/PostGIS база, Fastify API и Docker Compose конфигурация.

Това е система за демонстрация и подпомагане на наблюдението. Рискът от ML модела е **относителен и некалибриран**, не е потвърдена абсолютна вероятност за пожар. Кулите, техните сигнали и дроновете в началните данни са демо/симулационни.

Кодът е под [AGPL-3.0-only](./LICENSE). Лицензът е посочен и в package metadata на API и web; основните entry point файлове съдържат copyright и SPDX заглавки.

## 1а. Ключови числа и метрики

Тази секция събира на едно място конкретните стойности, разпръснати из кода и документите, за да улесни техническата проверка.

### Данни и мрежа

| Параметър | Стойност | Бележка |
|---|---|---|
| Клетки на картата | **1 358** | 0,1° × 0,1°, изрязани по GADM граница на България |
| Метеорологични точки | **78** | 0,5° мрежа, Open-Meteo |
| IDW съседи | **4** | Обратен квадрат на разстоянието (1/d²) |
| FWI предистория | **60 дни** | За „затопляне" на FFMC/DMC/DC кодовете |
| Прогнози напред | **3 дни** | Записват се при всяко обновяване |
| FIRMS период | **2018–2025** | CSV; NRT за последните 2 дни при наличен ключ |
| Засичания в CSV | **46 578** | VIIRS NOAA-20 (satellite=N, version=2) — един продукт |
| CORINE клетки | ~399 MB GeoJSON | Четири vegetation типа (гора, храсти, земеделие, друго) |

### ML модел

| Параметър | Стойност |
|---|---|
| Обучителен период | 2018–2021 |
| Validation (early stopping) | 2022–2023 |
| Тестов период | 2024 |
| Обучителни редове | 2 971 304 |
| Тестови редове | 497 028 |
| Естествена честота на пожари (π) | ~0,024% (тест, medium настройка) |
| Признаци | 20 (метео + FWI + lag + land cover) |
| Формат | LightGBM → ONNX (opset 12) |
| AUC — FWI baseline | 0,756 |
| AUC — LightGBM | 0,677 |
| Recall при 85-и процентил | 41,0% (LightGBM) / 53,8% (FWI baseline) |
| Precision при 85-и процентил | 0,001 (и двата модела при medium настройка) |
| Топ-5 признака | dc, ffmc, temp_lag3, humidity, temp |

Праговете са тесни (0,215 / 0,222 / 0,229) — месечното семплиране 1:4 концентрира score-овете около медианата на обучителните данни.

### Тестове

| Пакет | Брой | Покритие |
|---|---|---|
| API unit + route тестове | **66** | FWI, ONNX, auth/cookies/CSRF, FIRMS, Open-Meteo, сигнали, кули, дронове, сензори, audit log |
| DB integration тест | **1** (пропуснат без DB) | Идемпотентност на миграциите върху изолирана PostgreSQL схема |
| Shared пакет | **9** | FWI класове и останалите общи модули |
| Python ML unit тестове | **12** | Клетъчна мрежа, PIP маска, клъстеризиране, masked/positive приоритет, bootstrap CI |

### Сигурност

| Мярка | Детайл |
|---|---|
| JWT живот | 15 минути (access) / 7 дни (refresh) |
| Носител на токена | httpOnly, SameSite=Lax бисквитки |
| CSRF защита | Double-submit: XSRF-TOKEN (readable) + X-CSRF-Token header |
| Пароли | bcrypt (10 рунди) |
| Sensor ключове | SHA-256 хеш в базата, суровият ключ само при създаване |
| Rate limit — вход | 10 опита / 15 мин на IP |
| Rate limit — сигнали | 5 / час на IP |
| Rate limit — replay | 10 / мин |
| Доверени прокси | 172.30.0.2 (Caddy) и 172.30.0.3 (nginx) |

### Инфраструктура

| Компонент | Версия / детайл |
|---|---|
| PostgreSQL | 16 + PostGIS 3.4 |
| Node.js | 22 LTS |
| Fastify | 5.x |
| React | 18 |
| Vite | 6 |
| MapLibre GL | 5.x |
| LightGBM | 4.x |
| ONNX Runtime Node | 1.x |

## 2. Системна схема

```text
Посетител
  ├─ fireradar-bg.org ─────────┐
  └─ admin.fireradar-bg.org ───┤
                               v
                       Cloudflare HTTPS / Tunnel
                               |
                               v
                       Caddy reverse proxy (:80)
                         ├─ /api/* -> Nginx
                         ├─ /docs* -> Swagger
                         └─ останалите пътища -> Nginx / React SPA
                                                   |
                                                   v
                                            Fastify API (/api/*)
                                                   |
                                                   v
                                            PostgreSQL + PostGIS

Fastify API
  ├─ FIRMS CSV -> fires
  ├─ геоданни -> cells
  ├─ Open-Meteo -> FWI + ONNX -> risk_forecasts
  └─ сигнали / кули / дронове / потребители / audit log

ML pipeline (ръчно стартиране)
  data/*.csv + data/*.geojson -> ml/train.py
                              -> ml/fire_risk.onnx
                              -> ml/model_meta.json
                              -> results.md
```

### Технологични граници

- **Web:** React, TypeScript, Vite, React Router, TanStack Query, MapLibre GL.
- **API:** Fastify, TypeScript, PostgreSQL клиента `postgres`, Zod за част от входните проверки, JWT за екипни сесии, bcrypt за пароли, ONNX Runtime за inference.
- **База:** PostgreSQL 16 с PostGIS 3.4.
- **ML/data:** Python, pandas, NumPy, LightGBM, scikit-learn, ONNX conversion, requests, Shapely.
- **Proxy:** Caddy зад незадължителния Cloudflare Tunnel; Caddy приема HTTP на вътрешен порт 80, nginx обслужва SPA и препраща `/api/*` и WebSocket upgrade към API.
- **Оркестрация:** Docker Compose.

## 3. Пътища, имена на домейни и състояние на публикуването

Планираните production адреси са:

- публична карта: `https://fireradar-bg.org` — **онлайн**;
- екипен вход: `https://admin.fireradar-bg.org` — **онлайн**;
- незадължителен alias: `https://www.fireradar-bg.org`.

Системата работи на Ubuntu сървър зад Cloudflare Tunnel. HTTPS се прекратява от Cloudflare, `cloudflared` се свързва навън, а Caddy слуша само вътрешно. Не са нужни отворени входящи портове.

Compose изисква `JWT_SECRET`, `POSTGRES_PASSWORD`, `MQTT_USERNAME` и `MQTT_PASSWORD` от root `.env`; `TUNNEL_TOKEN` е необходим само с профила `tunnel`. Не записвай реални стойности в Git или документацията. При вече създаден PostgreSQL volume смяната на `POSTGRES_PASSWORD` в `.env` не сменя автоматично паролата на ролята в базата.

## 4. Публичен потребител и екипен достъп

### Публична страна

- На основния hostname посетителят вижда картата и формата за сигнал без акаунт.
- При сигнал API проверява границата на България през PostGIS и изисква Cloudflare Turnstile.
- Rate limit-ът на endpoint-а за сигнал е 5 заявки на час на IP, когато адресът на клиента се отчита коректно през доверения proxy.
- Гражданският профил е спрян за login; текущият seed не създава потребителски акаунти. Provisioning-ът премахва legacy `citizen@fireradar.bg` акаунта от вече създадена база, като запазва свързаните сигнали.
- Ако Turnstile ключовете не са конфигурирани, формата показва предупреждение и API отказва подаването с `503` (fail closed).

### Екипна страна

- `admin.<hostname>` е отделният екипен интерфейс.
- Диспечерът има оперативен екран: граждански сигнали, сигнали от кули и дронове.
- Само `admin` има управление на потребители, статистика, audit log и управление/симулация на сензори.
- API повторно проверява правата по JWT роля; скриването на страница във frontend не е единствената защита.
- JWT access token и refresh token се носят в `httpOnly`, `SameSite=Lax` бисквитки — не са достъпни от JavaScript. При state-changing заявки се прилага CSRF double-submit (XSRF-TOKEN бисквитка + X-CSRF-Token header).

## 5. Поток на данните

### Подготовка на геоданните

1. `download_geodata.py` сваля административната граница и CLC 2018 GeoJSON.
2. `generateCells.ts` зарежда границата и CLC, генерира клетки и ги записва в PostGIS.
3. Клетките се филтрират/изрязват спрямо истинската геометрия на България, така че да не се показват извън границата.
4. CLC класификацията се пази в `veg_type` за ML входа.

### FIRMS засичания

1. `download_firms_full.py` е помощен скрипт за сваляне на VIIRS засичанията.
2. CSV се съхранява в `data/firms_bulgaria_2018_2025.csv`.
3. При стартиране API изпълнява `importFires.ts`, който пакетно импортира историческия CSV с уникален `source_id`.
4. При стартиране и на всеки час `importRecentFires.ts` изтегля последните два дни от NASA FIRMS VIIRS NRT за Suomi-NPP, NOAA-20 и NOAA-21. Изисква `FIRMS_MAP_KEY`, има 20-секунден timeout и до три опита за всеки продукт, пропуска невалидни/нискоуверени редове, филтрира по границата на България и дедупликира по стабилен `source_id`. Наличието на ключ не гарантира точки: endpoint-ът връща само реалните засичания за района и периода.
5. `GET /risk/fires/:date` връща историческите засичания, `GET /risk/fires/top-date` избира най-активната replay дата, а `GET /risk/fires/recent` връща последните 48 часа за живата карта.
6. Живият слой се обновява на всеки пет минути и е надписан „Спътникови засичания, не потвърдени пожари“. FIRMS отказът се логва, но не спира API.
7. FIRMS засича термични аномалии от сателит; засичането само по себе си не е потвърден горски пожар.

### Прогноза и риск

1. `updateForecasts.ts` зарежда клетките и hourly Open-Meteo данни за 60 дни назад и 3 прогнозни дни; дневните стойности се вземат за 12:00.
2. За да се запази дневното състояние FFMC/DMC/DC, редицата от метео данни се обработва последователно.
3. Прогнозното време за всяка клетка се изчислява чрез IDW: до четири най-близки представителни точки се претеглят с обратния квадрат на разстоянието; при точно съвпадение се използва директната точка.
4. `predictRisk()` изпълнява ONNX inference при наличен модел и връща `risk_score`, `risk_level`, explanation и source; при липса на модела се използва FWI fallback.
5. `risk_forecasts` пази forecast time, FWI, class, числов score, source (`model`/`fwi`) и обяснение.
6. Job-ът upsert-ва три дни прогнози и се изпълнява при стартиране, после веднъж на час.
7. Публичната карта пита `GET /risk/cells` приблизително всяка минута и `/risk/fires/recent` на всеки пет минути. Replay използва архивно време, присвоява най-близки метео точки и кешира отговор за 30 минути в паметта на API процеса.

## 6. API endpoint-ите

В `apps/api/src/index.ts` route модулите се монтират със следните prefix-и. Fastify слуша на порт 3000 вътре в контейнера; локалният Compose проект публикува localhost порт 13002 по подразбиране. Caddy препраща `/api/...` към nginx, който премахва `/api` префикса и изпраща заявката към Fastify.

| Prefix | Endpoint-и | Роля / цел |
|---|---|---|
| `/auth` | `POST /login`, `POST /refresh`, `POST /logout`, `GET /me` | Вход задава httpOnly бисквитки; refresh подновява; logout изтрива бисквитките; /me верифицира текущата сесия. |
| `/risk` | `GET /cells`, `GET /cells/:id` | Последен риск за клетките / история на клетка. |
| `/risk` | `GET /fires/top-date`, `GET /fires/:date`, `GET /fires/recent` | FIRMS replay дата, засичания за избран ден и high/nominal VIIRS засичания от последните 48 часа. |
| `/risk` | `GET /replay/:date` | Историческо време, FWI/ML inference и риск за всички клетки. Дата е ограничена от 2024-01-01 нататък и трябва да е минала. |
| `/risk` | `POST /simulate` | Учебен клетъчен автомат за разпространение на огън според risk class и вятър. |
| `/alerts` | `POST /` | Публично, анонимно подаване; валидира полета, географска граница и Turnstile, с rate limit; автоматично изпраща най-близкия свободен разузнавателен дрон. |
| `/alerts` | `GET /`, `PATCH /:id` | Диспечер/admin вижда и обработва граждански сигнали; действията се записват в audit log. |
| `/towers` | `GET /`, `GET /alerts` | Кули/зони и сигнали от кули за оперативната карта. |
| `/towers` | `POST /:id/alert`, `PATCH /alerts/:id` | Диспечер/admin създава/обновява сигнал от кула. |
| `/drones` | `GET /`, четирите `POST /dispatch/*` маршрута, `PATCH /:id/status`, `POST /missions/:id/abort` | Оперативните маршрути са за dispatcher/admin; abort е и за pilot, изисква причина и се записва в audit log. При липсващ ACK от моста връща 202 и запазва нуждата от ресинхронизация. |
| `/sensors` | `POST /tower-alert` | Приемане на сензорен сигнал чрез `X-API-Key`. |
| `/sensors` | `POST /simulate/:tower_id` | Симулиране на сигнал от кула за диспечер/admin. |
| `/sensors` | `GET /keys`, `POST /keys` | Списък и създаване на sensor ключове; admin-only. Ключът се връща при създаване. |
| `/admin` | `GET /users`, `PATCH /users/:id/role`, `PATCH /users/:id/status` | Admin-only управление на потребители и активност. |
| `/admin` | `GET /audit`, `GET /stats` | Admin-only audit log и системни броячи. |
| корен | `GET /health`, `/docs` | Health probe и Swagger UI. |

Публични са risk data endpoints и анонимното подаване на сигнали. `/towers`, `/towers/alerts`, `/drones`, `/admin` и екипните `/sensors` endpoints изискват активен staff JWT с подходяща роля; `POST /sensors/tower-alert` използва отделен sensor key.

## 7. База данни

Основната схема е в [apps/api/src/db/schema.sql](./apps/api/src/db/schema.sql), а началните демо записи са в [apps/api/src/db/seed.sql](./apps/api/src/db/seed.sql).

| Таблица | Роля |
|---|---|
| `users` | Екипни профили, bcrypt парола, роля и `active`. Seed не добавя потребители; екипните акаунти се създават от environment credentials чрез provisioning script. |
| `cells` | Геометрия на клетка, център/координати и тип земно покритие. |
| `weather_obs` | Предвидена таблица за метео наблюдения; основният текущ forecast job използва Open-Meteo и записва прогнозата в `risk_forecasts`. |
| `fires` | FIRMS координати, дата, яркост, увереност, геометрия и уникален import source id. |
| `risk_forecasts` | Време на прогноза, FWI, категория, числов score/source и обяснение. |
| `alerts` | Граждански сигнали със статуси pending/confirmed/dismissed/extinguished; при анонимния поток `user_id` е `NULL`; пази връзки към изпратените разузнавателен и водоноска дронове. |
| `watch_towers` | Демо кули и покривни геометрии. |
| `tower_alerts` | Сигнали от кули, статус, увереност и връзки към изпратените дронове. |
| `drones` | Тип, база, текущо местоположение, статус, мисия, сигнал/граждански сигнал и капацитет. |
| `drone_missions` | Persisted статус на мисията, override actor/reason и `bridge_sync_required` за устойчиво повторно синхронизиране след липсващ ACK. |
| `audit_log` | Екипни и административни действия. |
| `sensor_api_keys` | SHA-256 хешове на ключове, свързани с кула, активност и описателни данни. Само отговорът при създаване съдържа оригинала. |

PostGIS геометрии са в SRID 4326; spatial индекси се използват за геометрии на клетки, огньове, кули и сигнали.

### Schema change-ове и migration бележки

- `schema.sql` се монтира като Docker init script и PostgreSQL изпълнява init файловете само при първо създаване на data volume.
- `migrate2.sql` е исторически ръчен файл за active/audit/key таблици; новите стартирания използват идемпотентната миграция от `apps/api/src/db/migrate.ts`.
- Кодът съдържа и някои идемпотентни `ADD COLUMN IF NOT EXISTS` операции при job стартиране.
- `apps/api/src/db/migrate.ts` пуска номерирани миграции за sensor key hashing, връзките между сигнали и дронове, статуса за угасен сигнал и bridge resync полето в транзакция преди API listen. За всички бъдещи schema промени са нужни номерирани миграции и процедури за backup/restore; `schema.sql` не се изпълнява повторно върху съществуващ volume.

## 8. Frontend: какво показва всеки екран

- Публичната карта е началният път на основния hostname. Има live, replay и simulation режими; рискът се оцветява по клас. При достатъчно приближение се показва ONNX model score като процент. Popup-ът уточнява, че score-ът не е абсолютна вероятност; при FWI fallback процент не се показва.
- Replay показва историческо време, rainfall за клетката, FIRMS засичания и loading/error състояния. Бутонът demo избира най-активната FIRMS дата.
- Форма за сигнал е достъпна без вход. Тя позволява да се избере координата на карта, да се добави описание и да се мине Turnstile.
- Екипната страна се зарежда на `admin.*`. Login веде admin към `/admin`, dispatcher към `/operations`.
- Диспечерът използва Operations екрана за граждански/кули сигнали, маршрутни полигони и дронове. При нов граждански сигнал автоматично се изпраща най-близкият свободен разузнавач; след потвърждение от диспечера може да изпрати и свободна водоноска или да отбележи сигнала като угасен. Ако няма свободен дрон, сигналът остава в панела и може да бъде изпратен ръчно след това.
- Админът има потребители, журнал, статистика и сензорен симулатор/ключове.
- Админ hostname без екипен JWT не показва навигация; невалидна публична/citizen сесия се изчиства от екипния hostname.
- Връзката „Изходен код (AGPL-3.0)“ е в общото подножие; на мобилната карта подножието се скрива, а връзката е в разгънатата легенда, за да не заема място върху картата.
- Данните се обновяват с TanStack Query периодично; „реално време“ в интерфейса тук означава polling интервали, не WebSocket/live push.

## 9. ML модел и интерпретация

`ml/train.py`:

1. Зарежда FIRMS до края на 2024 и Open-Meteo Archive за мрежата от клетки.
2. Генерира същите 0.1° клетки като API картата и им присвоява най-близкия CORINE vegetation клас.
3. Присвоява метеорологичните редове към най-близката точка и пресмята FWI серии с FFMC/DMC/DC памет.
4. Свързва FIRMS пожарни дни към клетката и календарната дата.
5. Създава lag признаци за FWI, температура и валежи.
6. Разделя train/test по време: обучение преди 2024, тест 2024.
7. Съпоставя отрицателните train примери по месец с положителните.
8. Сравнява четири версии на признаците: weather; weather+FWI; плюс lag/land cover; плюс календар.
9. Избира operational model по AUC критерий, извежда AUC/precision/recall и prevalence-коригирана оценка.
10. Експортира ONNX и `model_meta.json` с реда на признаците и percentile праговете.

Текущият operational ONNX има 20 признака; `model_meta.json` е източникът на реда на признаците и праговете. Класовете „умерен/висок/екстремен“ са percentile-базирани. Моделът вече е преобучен върху 0.1° клетка-дни и мрежата му съвпада с 1358-те клетки на API картата. Тестовата извадка е по време (2024), с естествена честота на пожарните клетка-дни около 0.362%; score-ът остава относителен риск, а не калибрирана абсолютна вероятност.

Точни текущи метрики и методологични ограничения са описани в [results.md](./results.md).

## 10. Файл по файл

### Основна папка

| Файл/папка | Предназначение |
|---|---|
| [README.md](./README.md) | Стартиране, домейн план, env променливи, указания за публикуване и създаване на защитени екипни акаунти. |
| [DONEWORK.md](./DONEWORK.md) | Статус на по-ранния план от шест блока и отметнати/оставащи задачи. |
| [PROJECT_GUIDE.md](./PROJECT_GUIDE.md) | Настоящият архитектурен и файл-по-файл справочник. |
| [Caddyfile](./Caddyfile) | Reverse proxy към nginx за `/api/*`, директно към API за docs и към web за останалото; публичният HTTPS се прекратява от Cloudflare Tunnel. |
| [docker-compose.yml](./docker-compose.yml) | Контейнери, env wiring, loopback-публикуване на dev портове, мрежи, изолирани project volumes и DB/MQTT healthchecks. Cloudflare Tunnel се включва с `--profile tunnel`. |
| [.dockerignore](./.dockerignore) | Изключва secrets, dependencies, build output, geodata, ML и неползваните mobile/firmware/services от root web image context-а. |
| [apps/api/Dockerfile.compose.dockerignore](./apps/api/Dockerfile.compose.dockerignore) | API build context allowlist; запазва нужните ONNX assets, без да включва останалото съдържание на `ml/`. |
| [apps/api/.dockerignore](./apps/api/.dockerignore) | Защитава самостоятелния API Dockerfile при build с `apps/api/` като context. |
| [apps/web/.dockerignore](./apps/web/.dockerignore) | Игнорира файлове при самостоятелен web context; Compose използва root context и root `.dockerignore`. |
| [.gitignore](./.gitignore) | Изключва dependencies, build output, `.env`, CSV/GeoTIFF. |
| [requirements.txt](./requirements.txt) | Python библиотеки за geodata/download/ML pipeline. |
| [download_firms_full.py](./download_firms_full.py) | Изтегля VIIRS FIRMS засичания за България на части и записва CSV; API ключ се подава като CLI аргумент. |
| [download_geodata.py](./download_geodata.py) | Изтегля GADM граница и CORINE 2018 полигони. |
| [phase0_check.py](./phase0_check.py) | Проверява достъпност на FIRMS/Open-Meteo източниците преди голямото сваляне. |
| [migrate2.sql](./migrate2.sql) | Исторически/ръчен SQL migration файл за active, audit и sensor keys; не замества migration framework. |
| [results.md](./results.md) | Резултати, baseline, feature ablations, precision caveats и ограничения на ML модела. |
| `.env` | Локални тайни/конфигурация; не записвай стойностите в документация или Git. Root ignore pattern `.env` важен за такъв файл във вложени папки. |
| `docs/` | Папката в текущата инвентаризация е празна. |
| `.github/workflows/ci.yml` | GitHub Actions workflow; детайлите са описани по-долу. |
| `data/` | Входни геоданни, FIRMS и метео кешове; не са изходен код. |
| `apps/api/` | Fastify API, SQL схема, jobs и услуги. |
| `apps/web/` | React SPA, nginx static server и Vite development configuration. |
| `ml/` | Training script, ONNX бинарник и metadata. |

### API файлове

| Файл | Какво прави |
|---|---|
| [apps/api/src/index.ts](./apps/api/src/index.ts) | Copyright/SPDX заглавка и сглобяване на Fastify: Helmet CSP, глобален rate limit, exact-origin CORS allowlist, trusted proxy конфигурация, 15-минутни JWT, Swagger и route modules. Пуска миграциите преди listen; зарежда модел/FIRMS/клетки/прогнози и обновява прогнозите и FIRMS NRT на час. |
| [apps/api/src/db/client.ts](./apps/api/src/db/client.ts) | Създава един `postgres` клиент от `DATABASE_URL`, pool max 10. |
| [apps/api/src/db/schema.sql](./apps/api/src/db/schema.sql) | PostGIS extension, таблици, foreign keys, checks и spatial/audit индекси. |
| [apps/api/src/db/seed.sql](./apps/api/src/db/seed.sql) | 8 примерни кули, 8 примерни дрона и покривни зони; seed-ът вече не създава тестови потребители. |
| [apps/api/src/db/migrate.ts](./apps/api/src/db/migrate.ts) | Идемпотентни, транзакционни schema migrations, включително миграция на sensor API keys към SHA-256. |
| [apps/api/src/scripts/provisionUsers.ts](./apps/api/src/scripts/provisionUsers.ts) | Създава/обновява admin и dispatcher от environment credentials и изтрива стария citizen seed акаунт, като запазва свързаните сигнали. |
| [apps/api/src/routes/auth.ts](./apps/api/src/routes/auth.ts) | `POST /login` задава httpOnly `access_token`, `refresh_token` и `XSRF-TOKEN` бисквитки. `POST /refresh` чете refresh бисквитката и издава нови. `POST /logout` изтрива и трите. `GET /me` верифицира access бисквитката. Login отказва citizen и неактивни акаунти. |
| [apps/api/src/services/authorization.ts](./apps/api/src/services/authorization.ts) | Чете JWT от httpOnly бисквитка или Bearer header (обратна съвместимост за тестове); verifies active flag и роля от базата; проверява CSRF double-submit за POST/PATCH/PUT/DELETE. |
| [apps/api/src/services/sensorApiKey.ts](./apps/api/src/services/sensorApiKey.ts) | Генерира и SHA-256 хешира ключовете за сензори. |
| [apps/api/src/routes/risk.ts](./apps/api/src/routes/risk.ts) | Cells, FIRMS recent/date/top-date, replay/cache (до 10 дати; 3 заявки/минута), Archive API batching/nearest weather и fire-spread simulation (3 заявки/минута). |
| [apps/api/src/routes/alerts.ts](./apps/api/src/routes/alerts.ts) | Публични сигнали с Zod, Bulgaria boundary validation, Turnstile/IP rate limit; staff list/update и транзакционен audit. |
| [apps/api/src/routes/towers.ts](./apps/api/src/routes/towers.ts) | Кули, покривни зони и tower alert create/list/status endpoints; всички маршрути са само за активен dispatcher/admin, промените се записват транзакционно в audit log. |
| [apps/api/src/routes/drones.ts](./apps/api/src/routes/drones.ts) | Ops-only drone list, транзакционно изпращане и abort с audit, плюс симулационни таймери, които записват само при валиден persisted mission status. |
| [apps/api/src/routes/sensors.ts](./apps/api/src/routes/sensors.ts) | SHA-256 X-API-Key ingest, демо генератор на сигнал и admin key management; суровият ключ се връща само при създаване. |
| [apps/api/src/routes/admin.ts](./apps/api/src/routes/admin.ts) | Admin-only потребители, роли, active flags, audit и системна статистика. |
| [apps/api/src/jobs/generateCells.ts](./apps/api/src/jobs/generateCells.ts) | Чете boundary/CLC, формира spatial lookup и генерира/попълва PostGIS cells вътре в границата. |
| [apps/api/src/jobs/importFires.ts](./apps/api/src/jobs/importFires.ts) | Исторически CSV парсер и пакетен импорт с уникален `source_id`. |
| [apps/api/src/jobs/importRecentFires.ts](./apps/api/src/jobs/importRecentFires.ts) | Почасов NASA FIRMS VIIRS NRT импорт от Suomi-NPP, NOAA-20 и NOAA-21: API key от environment, timeout/retry, high/nominal confidence, редова валидация, PostGIS филтър по граница и stable `source_id` дедупликация. Временен FIRMS отказ за един продукт се логва, без да блокира импорт от другите или спира API. |
| [apps/api/src/jobs/updateForecasts.ts](./apps/api/src/jobs/updateForecasts.ts) | Тегли прогноза на представителни точки, пресмята FWI/ML за клетките и пакетно upsert-ва forecast редове. |
| [apps/api/src/jobs/recoverDrones.ts](./apps/api/src/jobs/recoverDrones.ts) | При старт и периодично опитва bridge resync на незавършените мисии; при липса на ACK ги оставя незавършени и маркирани за повторен опит. |
| [apps/api/src/services/fwi.ts](./apps/api/src/services/fwi.ts) | API re-export към общата реализация на FWI компонентите, класовите прагове и обясненията в `@fireradar/shared`. |
| [apps/api/src/services/model.ts](./apps/api/src/services/model.ts) | Зарежда ONNX + model metadata; feature mapping, score/classification, explanation и FWI fallback. |
| [apps/api/src/services/openMeteo.ts](./apps/api/src/services/openMeteo.ts) | Повторни опити, изчакване и таймаут за заявки към Open-Meteo Archive. |
| [apps/api/src/services/bulgariaBoundary.ts](./apps/api/src/services/bulgariaBoundary.ts) | Зарежда и валидира boundary GeoJSON от local data или `/app/data`. |
| [apps/api/src/services/turnstile.ts](./apps/api/src/services/turnstile.ts) | Server-side Cloudflare Turnstile Siteverify HTTP call; provider failure става грешка, не успешна CAPTCHA. |
| `apps/api/src/services/*.test.ts` | Unit тестове за FWI, ONNX/model score и fallback, Open-Meteo retry поведението и Turnstile success/failure/provider error. |
| [apps/api/Dockerfile](./apps/api/Dockerfile) | API image definition за отделно build изпълнение; приема `apps/api/` като build context, защитен от [apps/api/.dockerignore](./apps/api/.dockerignore). |
| [apps/api/Dockerfile.compose](./apps/api/Dockerfile.compose) | Compose API image с корен context; инсталира pnpm workspace зависимостите, компилира shared и API и стартира `apps/api/dist/index.js`. |
| [apps/api/package.json](./apps/api/package.json) | API scripts/dependencies и SPDX package license `AGPL-3.0-only`: build, test, dev, Fastify, PostgreSQL, JWT, Zod, bcrypt, ONNX Runtime. |
| `apps/api/package-lock.json` | Legacy npm lockfile; workspace CI и Docker builds използват root `pnpm-lock.yaml`. |
| [apps/api/tsconfig.json](./apps/api/tsconfig.json) | API TypeScript compiler options. |
| [apps/api/vitest.config.ts](./apps/api/vitest.config.ts) | Vitest test runner configuration. |
| `apps/api/.env` | Локална API конфигурация, ако се използва; не включвай стойности в този guide или production image. |

### Shared package

| Файл | Какво прави |
|---|---|
| [packages/shared/package.json](./packages/shared/package.json) | Публикува `@fireradar/shared` от `dist` с декларации за типовете. |
| [packages/shared/src/fwi.ts](./packages/shared/src/fwi.ts) | Чиста TypeScript FWI логика, класови прагове и български обяснения. |
| [packages/shared/src/fwi.test.ts](./packages/shared/src/fwi.test.ts) | Unit тестове за границите на FWI класовете. |
| [packages/shared/src/labels.ts](./packages/shared/src/labels.ts) | Общите етикети за статуси, роли и audit действия. |
| [packages/shared/src/types.ts](./packages/shared/src/types.ts) | Типове, споделени между API и web. |
| [packages/shared/src/schemas.ts](./packages/shared/src/schemas.ts) | Zod схеми за alerts/sensors и бъдещите push/location payload-и. |

### Web файлове

| Файл | Какво прави |
|---|---|
| [apps/web/src/main.tsx](./apps/web/src/main.tsx) | Copyright/SPDX заглавка, React root, React Query client, BrowserRouter и global CSS. |
| [apps/web/src/App.tsx](./apps/web/src/App.tsx) | Избира public/admin UI според hostname, routes и ролеви guards; общото подножие включва връзка към AGPL изходния код, включително на екрана за вход. |
| [apps/web/src/hooks/useAuth.tsx](./apps/web/src/hooks/useAuth.tsx) | Auth provider — сесията се носи от httpOnly бисквитки; role/email се пазят в sessionStorage само за UI. 10-минутен refresh timer, `/auth/me` валидация при зареждане, login/logout с `POST /auth/logout`. |
| [apps/web/src/hooks/authContext.ts](./apps/web/src/hooks/authContext.ts) | Споделен auth context и `useAuth` hook без съвместно експортиране с компонента. |
| [apps/web/src/hooks/ThemeProvider.tsx](./apps/web/src/hooks/ThemeProvider.tsx) | Избира тема според запазената настройка или системната предпочитана тема, записва избора и задава `data-theme` за стиловете. |
| [apps/web/src/components/ThemeToggle.tsx](./apps/web/src/components/ThemeToggle.tsx) | Достъпен светъл/тъмен превключвател в навигацията и екрана за вход. |
| [apps/web/src/utils/hosts.ts](./apps/web/src/utils/hosts.ts) | Разпознава admin hostname и строи URL към админ входа. |
| [apps/web/src/components/Navbar.tsx](./apps/web/src/components/Navbar.tsx) | Различна навигация за публичен hostname и екипен hostname. |
| [apps/web/src/components/Icon.tsx](./apps/web/src/components/Icon.tsx) | React SVG icon component. |
| [apps/web/src/components/iconPaths.ts](./apps/web/src/components/iconPaths.ts) | Типизиран набор от SVG path данни и имена на икони. |
| [apps/web/src/components/iconDom.ts](./apps/web/src/components/iconDom.ts) | Създава SVG DOM елементи за MapLibre markers. |
| [apps/web/src/lib/maplibre.ts](./apps/web/src/lib/maplibre.ts) | Единна конфигурация на MapLibre: импортира пакетния module worker като Vite asset с хеширано име, задава URL чрез `setWorkerUrl()` и избира Carto basemap според темата. |
| [apps/web/src/components/Turnstile.tsx](./apps/web/src/components/Turnstile.tsx) | Включва Cloudflare challenge widget и съобщава challenge token към формата. |
| [apps/web/src/pages/MapPage.tsx](./apps/web/src/pages/MapPage.tsx) | Публична карта с CARTO basemap според избраната тема, риск-клетки, относителен риск, live polling, FIRMS/replay и simulation controls. При излизане от повторение FIRMS източникът първо се изчиства, а изчакващи callbacks от стария режим се откачат/игнорират; живият слой после се попълва само с последните засичания. Включва празно състояние, час на последната прогноза и връзка към изходния код в разгънатата мобилна легенда. |
| [apps/web/src/pages/AlertsPage.tsx](./apps/web/src/pages/AlertsPage.tsx) | Безвходна форма и Turnstile; за dispatcher/admin показва и управлява сигнали. |
| [apps/web/src/pages/LoginPage.tsx](./apps/web/src/pages/LoginPage.tsx) | Екипен email/password login; граждански login не е част от UX. |
| [apps/web/src/pages/OperationsPage.tsx](./apps/web/src/pages/OperationsPage.tsx) | Оперативна карта за кули, сигнали, мисии и дронове; редовно опреснява данните. |
| [apps/web/src/pages/AdminPage.tsx](./apps/web/src/pages/AdminPage.tsx) | Админ табове: users, audit, stats, sensor tools. |
| [apps/web/src/index.css](./apps/web/src/index.css) | Глобална тема, карта, legend, controls, login, alerts, operation styles и адаптивно показване на връзката към изходния код. |
| `apps/web/src/assets/*` | Статични изображения, използвани от приложението. Неизползваните Vite template assets са премахнати. |
| [apps/web/index.html](./apps/web/index.html) | HTML shell за Vite build. |
| [apps/web/vite.config.ts](./apps/web/vite.config.ts) | React plugin, отделен MapLibre chunk и dev proxy `/api` към localhost API; разрешава локалния `admin.localhost` host. Worker-ът вече се обработва от Vite чрез `?url` в `apps/web/src/lib/maplibre.ts`, а не чрез ръчно копиране от plugin. |
| [apps/web/nginx.conf](./apps/web/nginx.conf) | Production static SPA fallback, `/api` reverse proxy към API, отделен WebSocket upgrade маршрут, proxy IP headers, CSP/security headers и JavaScript MIME type за `.js`/`.mjs` assets. |
| [apps/web/Dockerfile](./apps/web/Dockerfile) | Multi-stage корен-context build; компилира shared преди Vite и включва Nginx static runtime. Turnstile public site key се подава build arg. |
| [apps/web/package.json](./apps/web/package.json) | React/Vite dependencies, `AGPL-3.0-only` package license и `build`, `lint`, `dev`, `preview` scripts. |
| `apps/web/package-lock.json` | Legacy npm lockfile; workspace CI и Docker builds използват root `pnpm-lock.yaml`. |
| [apps/web/tsconfig.json](./apps/web/tsconfig.json), [apps/web/tsconfig.app.json](./apps/web/tsconfig.app.json), [apps/web/tsconfig.node.json](./apps/web/tsconfig.node.json) | TypeScript project references и compiler config за app/tooling. |
| [apps/web/.oxlintrc.json](./apps/web/.oxlintrc.json) | Oxlint rule/plugin config. |
| [apps/web/.gitignore](./apps/web/.gitignore) | Игнорира локални web-generated/dependency files. |
| [apps/web/public/favicon.svg](./apps/web/public/favicon.svg), [apps/web/public/icons.svg](./apps/web/public/icons.svg) | Статични web икони/спрайт. |

### ML и данни

| Път | Какво съдържа |
|---|---|
| [ml/train.py](./ml/train.py) | Генерира клетка-дни на 0.1° резолюция, присвоява най-близки метео и CORINE класове, изчислява FWI/lags, сравнява feature sets и експортира ONNX, metadata и метрики. |
| [ml/test_train.py](./ml/test_train.py) | Unit тестове за клетъчната мрежа и FIRMS етикетите/lag признаците. |
| [ml/model_meta.json](./ml/model_meta.json) | Ред на 20 признаците, percentile risk thresholds и `risk_semantics: relative`; API го чете при inference. |
| `ml/fire_risk.onnx` | Компилираният бинарен LightGBM модел за API inference. Не е изходен код; преобучаването го заменя. |
| `data/bulgaria_boundary.geojson` | Българска административна граница. |
| `data/clc2018_bgr.geojson` | CORINE полигони за България; около 399 MB, нужен е за land-cover spatial classification. |
| `data/firms_bulgaria_2018_2025.csv` | Термични засичания от FIRMS; около 5.2 MB, използва се от вносителя и ML обучението. |
| `data/meteo_2018_2024.csv` | Open-Meteo Archive training cache; около 2.1 MB. |
| `data/clc_per_point.json` | Компактен lookup кеш за CLC клас към представителна точка. |
| `data/clc_polygon_centroids.json` | Игнориран кеш за центроидите на CLC полигони, използван при клетъчното обучение. |

Големите GeoJSON/CSV данни мапват read-only в API container под `/app/data`. Файловете `node_modules/`, `dist/` и кешовете са инсталирани или generated output, не са част от приложния source-of-truth и не са описвани по един.

### CI

[.github/workflows/ci.yml](./.github/workflows/ci.yml) при push към `main` и pull request:

1. **workspace-checks** — един `pnpm install --frozen-lockfile` под Node 22, shared/API тестове с PostGIS миграционен integration тест, web lint, workspace build и API health check.
2. **mobile-check** и **bridge-tests** — временни no-op jobs, докато няма mobile app и hardware-bridge тестове.
3. **docker-builds** — API, web и hardware-bridge image builds след успешните останали jobs.

## 11. Тестове и проверки, които са налични

- `pnpm --filter @fireradar/shared test` — 9 теста за общите FWI класове и споделен пакет.
- `pnpm --filter @fireradar/api test` — включва 401/403 за `/towers` и `/drones`, 400 за координати/описание/Turnstile, 409 за непотвърден пожар, login/сигнални лимити, sensor-key hashing, Open-Meteo/FIRMS отказ, FIRMS retry/dedup/невалидни редове/реален CSV layout, студен/влажен и горещ/сух `predictRisk()` и drone recovery. PostgreSQL миграционният тест се пропуска без `MIGRATION_TEST_DATABASE_URL`.
- [apps/api/src/db/migrate.integration.test.ts](./apps/api/src/db/migrate.integration.test.ts) изпълнява sensor-key миграцията два пъти върху изолирана PostgreSQL схема, когато е зададен `MIGRATION_TEST_DATABASE_URL`; иначе тестът се пропуска.
- `python -m unittest ml.test_train` — 12 теста за v2 API: клетъчна мрежа, PIP маска, клъстеризиране на събития, masked/positive приоритет и bootstrap CI.
- `pnpm -r build` — TypeScript и Vite production builds на workspace пакетите.
- `pnpm --filter @fireradar/web lint` — Oxlint.
- Web build отделя MapLibre в собствен chunk; той остава около 1.08 MB minified (293 KB gzip) и затова Vite продължава да предупреждава за размер над 500 KB.
- Vite build издава MapLibre worker като asset с хеширано име, което избягва постоянен URL и проблеми със стар кеширан worker.
- `docker compose -p fireradar-dev config --quiet` — проверява YAML/env expansion; изисква `JWT_SECRET` и `POSTGRES_PASSWORD`. `TUNNEL_TOKEN` е нужен само с профила `tunnel`.
- Оперативните действия за сигнали, tower alerts и ръчни drone status промени пишат в `audit_log` в същата транзакция като промяната; API тестове проверяват tower/drone audit insert.
- Rate limit адресът идва през Caddy (`172.30.0.2`) и nginx (`172.30.0.3`); Fastify доверява само тези два proxy адреса (`TRUST_PROXY`), а API портът е вързан към loopback на хоста. Не приемай произволен `X-Forwarded-For` от клиент.
- Popup DOM-ът за сигнални описания е текстов: `MapPage` задава `textContent`, а `OperationsPage` използва `createPopup` с `textContent`. В web source няма `innerHTML`, `setHTML` или `dangerouslySetInnerHTML`.

Build/test командите не потвърждават DNS, Cloudflare Tunnel, CAPTCHA keys, production reachability или PostgreSQL backup. Проверките на конкретни локални контейнери и браузърни заглавки са моментни и не бива да се приемат като доказателство за текущото production състояние.

## 12. Известни ограничения и рискове

1. **Системата е онлайн.** DNS, Cloudflare Tunnel и сървърът са активни. Публичната карта е достъпна на `https://fireradar-bg.org`, екипният вход на `https://admin.fireradar-bg.org`.
2. **Turnstile не е configured by default.** Без валидни site/secret keys публичното подаване е блокирано по дизайн.
3. **Provisioning задължителен преди вход.** Seed-ът вече не създава потребители; старите DB volume-ове пазят съществуващите акаунти, докато `npm run provision:users` не ги обнови.
4. **DB credentials и стар volume.** Compose env password не променя съществуващ PostgreSQL volume; проверявай migration и ролева парола отделно.
5. **httpOnly бисквитки + CSRF.** JWT access и refresh токените се носят в `httpOnly`, `SameSite=Lax` бисквитки. Мутиращите заявки изискват XSRF-TOKEN (double-submit) — устойчиво на XSS и CSRF.
6. **CSP компромиси.** Web CSP позволява inline styles за MapLibre/React style атрибути и HTTPS изображения за базовата карта; script е ограничен до self и Turnstile.
7. **Процентът не е вероятност.** Score-ът е относителен, не е калибриран като абсолютна вероятност. Моделът е на map-cell резолюция, но оценката му е върху исторически времеви split.
8. **Метео пространствено приближение.** Прогнозата използва IDW от до четири представителни точки, а replay присвоява най-близката archive точка. И в двата случая мрежата е рядка и не е директна клетъчна наблюдателна мрежа.
9. **Polling, не push.** Live UI опреснява през интервали (например клетките всяка минута); няма WebSocket/SSE.
10. **Дрон таймерите са process-local.** Persisted `drone_missions` е източникът на статуса; след API restart recovery синхронизира незавършените мисии и периодично повтаря при липсващ ACK. Мостът в тази версия е интерфейс с mock implementation. Това е техническо ограничение; изисква ръчна правна проверка.
11. **Demo seed.** Кули/дронове са начални симулационни записи; интерфейсът маркира демо данните.
12. **Миграции и тестове.** Идемпотентното migration ядро има PostgreSQL integration test, който създава изолирана схема и изпълнява миграциите два пъти (включително миграция 005 за smoke_density/temperature). CI подава `MIGRATION_TEST_DATABASE_URL` и тестът се изпълнява реално.
13. **Docker build context.** Build context е коренът на workspace-а; `.dockerignore` изключва тайни, зависимости и runtime директории. API има Dockerfile-specific ignore, който включва само нужните ONNX/model metadata файлове от `ml/`.
14. **Топология на Compose.** Caddy е с Docker IP `172.30.0.2`, nginx — `172.30.0.3`; Caddy предава адреса от `CF-Connecting-IP`, nginx препраща `/api/*` към API, а Fastify доверява само двата proxy адреса. MQTT е в отделна вътрешна Docker мрежа, с auth и без публикуван host port. При конфликт на подмрежа използвай локалните `FIRERADAR_*` override-и.
15. **Голям geodata файл.** CORINE GeoJSON е ~399 MB и се монтира read-only в API; сървърът пак трябва да има файла и достатъчно място.
16. **Тайни и Docker контекст.** Не включвай `.env` файлове или ключове в Git/image-ите. Root ignore файловете изключват локални secrets от build контекстите; ако тайна е била публикувана или включена в image, ротирай я и провери историята на действителното Git хранилище.
17. **Относителен риск и FIRMS актуалност.** Моделът е на същата 0.1° клетъчна резолюция като картата, но score-ът не е калибрирана вероятност. Историческият CSV свършва през 2025 г.; отделният NRT job обновява засичанията от последните два дни, когато `FIRMS_MAP_KEY` е зададен.
18. **Браузърна проверка и CSP.** При предишна проверка на ширина 360 px не е имало хоризонтален overflow и контролите/легендата са били достъпни в долната лента. CARTO Positron light basemap е визуално проверен в браузър, но не и на физически проектор. При предишна локална проверка картата е зареждала клетките, worker asset-ът е връщал `200` с `application/javascript`, а `/map` CSP е съдържал `script-src 'self' https://challenges.cloudflare.com`. Тези наблюдения не потвърждават текущо състояние; при CSP проблем провери всички response headers и дали browser extension добавя отделна политика. Turnstile smoke test изисква Cloudflare тестови ключове или валидна конфигурация.
19. **Известия към граждани.** В текущия код няма Telegram бот, notification queue или автоматични известия към граждани.

## 13. Команди за работа

Командите от корена на workspace-а в текущата Windows среда:

```powershell
# Shared and API tests
pnpm --filter @fireradar/shared test
pnpm --filter @fireradar/api test

# Web lint and full workspace build
pnpm --filter @fireradar/web lint
pnpm -r build

# Isolated local Compose project (root .env must include DB/JWT and MQTT credentials)
docker compose -p fireradar-dev config --quiet
docker compose -p fireradar-dev up --build -d
```

Локалният Compose проект използва собствени volumes и не стартира Cloudflare Tunnel. За tunnel изрично добави `--profile tunnel`; преди production стартиране провери DNS, secrets, database state и Turnstile.
