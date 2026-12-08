# FireRadar — Ръководство за ротация на тайни

> **Обхват:** само production сървъра. Не изпълнявай тези стъпки срещу локална dev среда без нужда.
> Преди всяка ротация направи `pg_dump` backup.

---

## Находки от одита

| # | Файл / комит | Вид | Статус |
|---|---|---|---|
| F-1 | `apps/api/.env` ред 2 | `JWT_SECRET` — слаб dev default (`supersecretkey_change_in_prod`) | **Не е в git** (файлът е gitignored); рискът е само ако файлът е копиран в image |
| F-2 | `apps/api/.env` ред 3 | `FIRMS_KEY=your_firms_key_here` — placeholder, не реален ключ | Не е в git |
| F-3 | `apps/api/src/index.ts` ред 60 | Хардкодиран fallback `'dev-cookie-secret'` за cookie plugin при липсващ `JWT_SECRET` | ✅ Отстранен — fail-fast валидация при стартиране |
| F-4 | `.github/workflows/ci.yml` редове 106, 241, 271 | `testpass123` и `ci-test-secret-key-32chars-minimum` — CI-only тестови стойности | В git — **приемливо** (ephemeral CI контейнер, не production) |
| F-5 | `FireRadar.pdf` / `Приложение_№1.pdf` (комити `56725ec`, `7fff3f2`, `00bc417`) | Пароли на `komisia-admin@fireradar-bg.org` и `komisia-dispatcher@fireradar-bg.org` в plaintext | **В git историята** — КРИТИЧНО |
| F-6 | `.env` (root, не е в git) | `FIRMS_MAP_KEY` — реална стойност присъства локално | Не е в git; ротирай при съмнение за изтичане |
| F-7 | `.gitignore` | `.env` и `**/.env` са изключени | ✅ Коректно |
| F-8 | `.dockerignore` (root и `apps/api/`) | `.env` и `.env.*` са изключени | ✅ Коректно |
| F-9 | `data/` | Не е в `.gitignore` като директория, само конкретни разширения | ⚠️ `data/*.json` е изключен, но `data/` като цяло не е — проверявай при нови файлове |

---

## 1. JWT_SECRET

**Кога:** при съмнение за компрометиране или планово (на 6 месеца).

```bash
# 1. Генерирай нова тайна
openssl rand -base64 48

# 2. На сървъра — редактирай .env
#    JWT_SECRET=<новата-стойност>

# 3. Рестартирай само API (без -v — volume-ът не се засяга)
docker compose up -d --no-deps api
```

**Ефект:** всички активни сесии се инвалидират незабавно. Потребителите трябва да влязат отново. Refresh токените (7 дни) също стават невалидни.

**Fail-fast при стартиране:** `apps/api/src/index.ts` проверява `JWT_SECRET` преди регистрацията на плъгините. Ако е незададен или е по-кратък от 32 символа, сървърът излиза незабавно с ясно съобщение. Хардкодираният fallback `'dev-cookie-secret'` е премахнат.

---

## 2. POSTGRES_PASSWORD

**Важно:** смяната на `POSTGRES_PASSWORD` в `.env` **не** сменя паролата на PostgreSQL ролята в съществуващ volume. Нужни са две отделни стъпки.

```bash
# 1. Влез в базата
docker compose exec db psql -U fireradar -d fireradar

# 2. Смени паролата на ролята (изпълни в psql)
ALTER USER fireradar PASSWORD '<нова-силна-парола>';
\q

# 3. Обнови .env на сървъра
#    POSTGRES_PASSWORD=<нова-силна-парола>
#    DATABASE_URL=postgres://fireradar:<нова-силна-парола>@db:5432/fireradar

# 4. Рестартирай API (db не се рестартира — volume-ът е непроменен)
docker compose up -d --no-deps api
```

**Ред на рестарт:** db → api. Не рестартирай db с `down -v` — ще изтриеш данните.

---

## 3. Потребителски пароли (provision:users)

Паролите трябва да са ≥ 14 знака. Скриптът отказва по-кратки.

```bash
# На сървъра — подай новите стойности само като env променливи, не ги пиши в .env
read -rp  "Admin email: "       ADMIN_EMAIL
read -rsp "Admin password: "    ADMIN_PASSWORD; echo
read -rp  "Dispatcher email: "  DISPATCHER_EMAIL
read -rsp "Dispatcher password: " DISPATCHER_PASSWORD; echo
export ADMIN_EMAIL ADMIN_PASSWORD DISPATCHER_EMAIL DISPATCHER_PASSWORD

docker compose exec \
  -e ADMIN_EMAIL -e ADMIN_PASSWORD \
  -e DISPATCHER_EMAIL -e DISPATCHER_PASSWORD \
  api npm run provision:users

unset ADMIN_EMAIL ADMIN_PASSWORD DISPATCHER_EMAIL DISPATCHER_PASSWORD
```

### Деактивиране на komisia-* акаунти

Акаунтите `komisia-admin@fireradar-bg.org` и `komisia-dispatcher@fireradar-bg.org` имат пароли, публикувани в git историята (F-5). Деактивирай ги незабавно:

```bash
docker compose exec db psql -U fireradar -d fireradar -c \
  "UPDATE users SET active = false
   WHERE email IN (
     'komisia-admin@fireradar-bg.org',
     'komisia-dispatcher@fireradar-bg.org'
   );"
```

Провери резултата:
```bash
docker compose exec db psql -U fireradar -d fireradar -c \
  "SELECT email, role, active FROM users WHERE email LIKE 'komisia-%';"
```

Очакван резултат: `active = f` и за двата реда.

---

## 4. Сензорни X-API-Key ключове

Ключовете се пазят като SHA-256 хеш — суровата стойност не може да се извлече от базата.

**Регенерация (през Admin панела):**
1. Влез в `https://admin.fireradar-bg.org` като admin.
2. Отиди в таб **Сензори**.
3. За всеки активен ключ: натисни **Нов ключ** за съответната кула → копирай суровия ключ (показва се само веднъж).
4. Конфигурирай новия ключ в сензорното устройство/скрипта.
5. Изтрий стария ключ от Admin панела (или го деактивирай).

**Анулиране без нов ключ (директно в базата):**
```bash
docker compose exec db psql -U fireradar -d fireradar -c \
  "UPDATE sensor_api_keys SET active = false WHERE id = <id>;"
```

---

## 5. FIRMS_MAP_KEY

```bash
# 1. Влез в https://firms.modaps.eosdis.nasa.gov/api/area/ и генерирай нов ключ
# 2. На сървъра — обнови .env
#    FIRMS_MAP_KEY=<новият-ключ>
# 3. Рестартирай API
docker compose up -d --no-deps api
```

Старият ключ може да се деактивира от NASA FIRMS профила след рестарта.

---

## 6. Cloudflare Turnstile ключове

`VITE_TURNSTILE_SITE_KEY` се вгражда при **build** на web image — изисква rebuild.

```bash
# 1. В Cloudflare Zero Trust → Turnstile → ротирай site secret
# 2. Обнови .env
#    VITE_TURNSTILE_SITE_KEY=<нов-публичен-ключ>
#    TURNSTILE_SECRET_KEY=<нов-таен-ключ>
# 3. Rebuild и рестарт на web и api
docker compose up -d --build --no-deps web api
```

---

## 7. Cloudflare TUNNEL_TOKEN

```bash
# 1. В Cloudflare Zero Trust → Access → Tunnels → избери тунела → Edit → Rotate token
# 2. Обнови .env
#    TUNNEL_TOKEN=<новият-токен>
# 3. Рестартирай само cloudflared
docker compose up -d --no-deps cloudflared
```

Caddy и API не се засягат.

---

## 8. Пароли в PDF/PPTX и git история (F-5)

### Стъпка 8а — Премахни паролите от документите

Отвори `FireRadar.pdf`, `Приложение_№1.pdf` и `presentation.pptx`, изтрий редовете с паролите и запази нови версии. Провери и останалите Приложения.

### Стъпка 8б — Почистване на git историята (РИСК — необратимо)

> ⚠️ **Предупреждение:** `git filter-repo` пренаписва историята. Всички клонинги и fork-ове стават несъвместими. Изисква force-push към `main`. Изпълни само след консултация и с пълен backup.

```bash
# Инсталирай git-filter-repo (pip install git-filter-repo)

# Изтрий файловете от цялата история
git filter-repo --path "FireRadar - документация.pdf" --invert-paths
git filter-repo --path "Приложение_№1.pdf" --invert-paths
git filter-repo --path "presentation.pptx" --invert-paths

# Или замени само конкретен низ (по-безопасно, запазва файловете)
# git filter-repo --replace-text <(echo "P904itdShcs9Y35kbiki0krO==>REDACTED")

# Force-push (изисква деактивиране на branch protection временно)
# git push origin main --force
```

**Алтернатива без пренаписване на историята:** деактивирай komisia-* акаунтите (Стъпка 3) и смени паролите им — тогава изтеклите стойности стават безполезни дори ако историята остане.

---

## 9. Чеклист след ротацията

- [ ] `JWT_SECRET` е сменен в `.env` и API е рестартиран
- [ ] `POSTGRES_PASSWORD` е сменен и с `ALTER USER` в базата
- [ ] `provision:users` е изпълнен с нови пароли ≥ 14 знака
- [ ] `komisia-admin` и `komisia-dispatcher` са деактивирани (`active = false`)
- [ ] Всички сензорни ключове са регенерирани и старите — изтрити
- [ ] `FIRMS_MAP_KEY` е ротиран (ако е бил изложен)
- [ ] Turnstile ключовете са ротирани и web image е rebuild-нат
- [ ] `TUNNEL_TOKEN` е ротиран и cloudflared е рестартиран
- [ ] PDF/PPTX документите са обновени без пароли
- [ ] `GET /api/health` връща `{"status":"ok"}`
- [ ] Вход с нова парола на admin акаунта — успешен
- [ ] Вход с нова парола на dispatcher акаунта — успешен
- [ ] Вход с komisia-* акаунт — отказан (401)
- [ ] Публичната карта зарежда клетки (`/api/risk/cells` → 1358 клетки)
- [ ] Подаване на тестов сигнал (с Turnstile тестови ключове) — успешно
- [ ] Audit log показва последните действия без грешки
