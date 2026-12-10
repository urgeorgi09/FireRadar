# Ръчна демонстрация: dispatch → en_route → abort → RTL

## Предварителни условия

- Docker + Docker Compose v2 инсталирани
- Попълнен `.env` (от `.env.example`) с `MQTT_USERNAME`, `MQTT_PASSWORD`, `API_SERVICE_TOKEN`
- Регистриран потребител с роля `dispatcher` в API-то

---

## Стъпка 1 — Стартиране на стека (с SITL)

```bash
# Стартирай всички сервизи + SITL симулатора
docker compose --profile sim up --build -d

# Провери дали са здрави
docker compose ps

# Следи логовете на моста
docker compose logs -f hardware-bridge
```

Изчакай в логовете на `hardware-bridge`:
```
MAVLink heartbeat received — target system=1 component=1
Auto-registered sysid=1 as drone_id=1 (simulated)
```

---

## Стъпка 2 — Вземи JWT токен (логин)

```bash
TOKEN=$(curl -s -X POST http://localhost:13002/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"dispatcher@example.com","password":"<парола>"}' \
  | jq -r '.accessToken')
echo $TOKEN
```

---

## Стъпка 3 — Провери дроновете в базата

```bash
curl -s http://localhost:13002/drones \
  -H "Authorization: Bearer $TOKEN" | jq '.[] | {id, name, status, sysid, is_simulated}'
```

Трябва да видиш дрон с `sysid: 1, is_simulated: true, status: "idle"`.

---

## Стъпка 4 — Dispatch (изпращане)

Вземи ID на активен tower alert или създай такъв:

```bash
# Намери активен tower alert
ALERT_ID=$(curl -s http://localhost:13002/towers/alerts \
  -H "Authorization: Bearer $TOKEN" | jq '.[0].id')

# Изпрати разузнавателен дрон
DISPATCH=$(curl -s -X POST http://localhost:13002/drones/dispatch/recon \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"tower_alert_id\": $ALERT_ID}")

echo $DISPATCH | jq
MISSION_ID=$(echo $DISPATCH | jq '.missionId')
DRONE_ID=$(echo $DISPATCH | jq '.drone.id')
```

Очаквано: `drone.status = "en_route"`.

---

## Стъпка 5 — Наблюдавай telemetry от SITL

В лога на `hardware-bridge` ще виждаш на всеки ~1 s:
```
Telemetry callback — sysid=1 battery_pct=100 mode=0
```

Проверявай в API-то:
```bash
curl -s http://localhost:13002/drones \
  -H "Authorization: Bearer $TOKEN" | jq '.[] | {id, battery_pct, last_heartbeat_at}'
```

---

## Стъпка 6 — Abort → RTL

```bash
# Изпрати abort на мисията
curl -s -X POST http://localhost:13002/drones/missions/$MISSION_ID/abort \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason": "Демонстрационен тест — прекратяване на мисия"}'
```

Очаквано:
- Отговор: `{ "mission": { "status": "aborted_override" }, "bridge_sync_required": false }`
- В `hardware-bridge` лога:
  ```
  Command received sysid=1 type=abort mission_id=<id>
  Sending abort → RTL (mode=11) to sysid=1
  Command 176 accepted by sysid=1
  ```
- В MQTT topic `fireradar/drone/1/telemetry` режимът ще стане `custom_mode: 11` (RTL).

---

## Стъпка 7 — Верифицирай RTL в SITL

```bash
# Инсталирай pymavlink локално (ако не е)
pip install pymavlink

# Свържи се с SITL и наблюдавай
python3 - <<'EOF'
from pymavlink import mavutil
conn = mavutil.mavlink_connection('tcp:localhost:5760')
conn.wait_heartbeat()
while True:
    msg = conn.recv_match(type='HEARTBEAT', blocking=True, timeout=5)
    if msg:
        print(f"mode={msg.custom_mode} armed={bool(msg.base_mode & 0x80)}")
EOF
```

Режимът трябва да стане `11` (RTL). SITL ще симулира завръщане до home точката (`42.6977, 23.3219`).

---

## Стъпка 8 — Спиране

```bash
docker compose --profile sim down
```

---

## Troubleshooting

| Симптом | Причина | Решение |
|---------|---------|---------|
| `MAVLink: no heartbeat` | SITL не е стартиран | `docker compose --profile sim up sitl` |
| `Command refused: not simulated` | `is_simulated=false` в DB | `UPDATE drones SET is_simulated=true WHERE sysid=1` |
| `Command refused: ALLOW_REAL_HARDWARE=false` | `is_simulated=false` и флагът е false | Задай `is_simulated=true` или `ALLOW_REAL_HARDWARE=true` в `.env` |
| Telemetry не се обновява в API | `API_SERVICE_TOKEN` не съвпада | Провери `.env` и рестартирай `hardware-bridge` |
| MQTT `connection refused` | Брокерът не е здрав | `docker compose logs mqtt` |
