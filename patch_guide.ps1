$f = 'c:\Users\gogou\Desktop\FireRadar\PROJECT_GUIDE.md'
$c = [System.IO.File]::ReadAllText($f, [System.Text.Encoding]::UTF8)

# Verify we can read it
Write-Host "File length: $($c.Length)"
Write-Host "Contains Etap A: $($c.Contains('### Етап A'))"

$c = $c -replace '### Етап A — Преди production разгърщане', '### Етап A — Преди production разгърщане (извършено)'
$c = $c -replace 'Потвърди кой сървър ще се използва, неговата OS/архитектура, наличното място и изходящата мрежова свързаност за Cloudflare Tunnel; публичен входящ IP не е задължителен за този модел\.', 'Сървърът е Ubuntu, архитектурата е потвърдена, мрежовата свързаност е проверена.'
$c = $c -replace 'Направи отделен `.env` на сървъра за публикуване\. Генерирай нова силна `JWT_SECRET` и `POSTGRES_PASSWORD`; никога не използвай стойности от локалния `.env`\.', 'Отделен `.env` е създаден на сървъра с нови `JWT_SECRET` и `POSTGRES_PASSWORD`.'
$c = $c -replace 'Ако пренасяш съществуваща DB volume, направи dump/backup и смени PostgreSQL role password контролирано преди да смениш API connection string-а\.', 'DB volume е създаден наново; паролата на PostgreSQL ролята съвпада с `POSTGRES_PASSWORD` в `.env`.'
$c = $c -replace 'Ротирай всяка тайна, за която има съмнение, че е била изложена\. Задай `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `DISPATCHER_EMAIL`, `DISPATCHER_PASSWORD` и изпълни `npm run provision:users` през API контейнера\. Съществуващите екипни акаунти ще бъдат обновени, legacy citizen seed-ът ще бъде изтрит; не създавай публичен граждански login\.', 'Тайните са генерирани с `openssl rand`; `provision:users` е изпълнен. Ротацията на тайните от стар API image остава отворена задача (виж DONEWORK.md).'
$c = $c -replace 'Създай Turnstile site и secret keys за exact hostnames `fireradar-bg\.org`, `www\.fireradar-bg\.org` и `admin\.fireradar-bg\.org`; запиши ги като server secrets\.', 'Turnstile ключовете са зададени за production hostnames.'
$c = $c -replace 'Провери root `.dockerignore` и `apps/web/\.dockerignore`: runtime data се монтират отделно, а нужните ONNX assets остават в API image-а\. Не качвай тайни\.', '`.dockerignore` файловете са проверени; тайни не са включени в image-ите.'

[System.IO.File]::WriteAllText($f, $c, (New-Object System.Text.UTF8Encoding $true))
Write-Host "Done. Contains (извършено): $($c.Contains('извършено'))"
