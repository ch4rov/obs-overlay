# OBS Overlay (self-hosted)

Холст 1920×1080 для OBS + веб-панель управления источниками (фото/гиф,
видео-анимации, текст, алерты донатов). Панель закрыта Twitch-логином:
пускает только модераторов канала (плюс самого стримера). Оверлей —
публичная страница без авторизации, её просто добавляешь в OBS.

## Архитектура

Один Node.js/Express контейнер, который отдаёт разный контент в
зависимости от домена запроса (`ADMIN_HOST` → панель, `OVERLAY_HOST` →
холст). Реалтайм-обновления — через Socket.IO. Данные (источники,
токен владельца канала) лежат в `./data/db.json`, загруженные файлы — в
`./data/uploads/`. Перед контейнером стоит твой Nginx Proxy Manager.

```
Интернет → Nginx Proxy Manager → proxy_net (docker network) → obs-overlay:3000
```

## 1. Регистрация приложения в Twitch

1. https://dev.twitch.tv/console/apps → Register Your Application.
2. OAuth Redirect URLs: `https://obs-overlay.ch4rov.pl/auth/twitch/callback`
   (именно этот адрес, без query-параметров).
3. Category: любая (Website Integration подходит). Скопируй Client ID и
   сгенерируй Client Secret.

## 2. Настройка .env

```
cp .env.example .env
```

Заполни:
- `ADMIN_HOST` — домен панели (например `obs-overlay.ch4rov.pl`)
- `OVERLAY_HOST` — домен оверлея (например `obs-overlay-exit.ch4rov.pl`)
- `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` — из шага 1
- `TWITCH_CALLBACK_URL=https://obs-overlay.ch4rov.pl/auth/twitch/callback`
- `TWITCH_BROADCASTER_LOGIN` — твой Twitch-логин (канала)
- `SESSION_SECRET` — `openssl rand -hex 32`
- `ADMIN_PASSWORD` — необязательный временный пароль для входа в админку без Twitch. Задай длинный уникальный пароль и удали его после тестирования.

## 3. Docker network с Nginx Proxy Manager

Если сеть `proxy_net`, к которой подключён NPM, ещё не существует как
внешняя (external), создай её один раз:

```
docker network create proxy_net
```

(и подключи к ней сам контейнер NPM, если он ещё не в этой сети —
это делается в его собственном docker-compose.yml).

## 4. Запуск

```
docker compose up -d --build
```

Контейнер слушает порт 3000 **внутри** `proxy_net`, наружу ничего не
публикует — весь внешний доступ идёт через NPM.

## 5. Настройка Nginx Proxy Manager

Создай **два** Proxy Host:

| Domain              | Forward Hostname/IP | Forward Port |
|----------------------|----------------------|---------------|
| `panel.ch4rov.pl`    | `obs-overlay`        | `3000`        |
| `obs-overlay.ch4rov.pl` | `obs-overlay`      | `3000`        |

(`obs-overlay` — имя контейнера, резолвится по имени сервиса внутри
`proxy_net`). Включи SSL (Let's Encrypt) на обоих хостах — сессии
работают только по HTTPS (`cookie.secure=true`).

## 6. Первый вход

1. Открой `https://<ADMIN_HOST>` под своим Twitch-аккаунтом-владельцем
   канала → нажми «подключить аккаунт владельца канала» на панели
   (или сразу перейди на `/auth/twitch/connect-broadcaster`). Это
   разовая авторизация с правом `moderation:read` — она нужна, чтобы
   сервер мог запрашивать у Twitch актуальный список модераторов.
2. После этого модераторы канала могут заходить на `https://<ADMIN_HOST>`
   через обычную кнопку «Войти через Twitch» — сервер проверит их
   Twitch ID по списку модераторов канала (кэш на 60 секунд) и либо
   пустит в панель, либо покажет 403.
3. В OBS добавь **Browser Source**: URL — `https://<OVERLAY_HOST>` (или
   `https://<OVERLAY_HOST>?overlay=1`, работает и так, и так), 1920×1080,
   без предпросмотра "shutdown source when not visible" (чтобы гифки/видео
   не сбрасывались).

## Ограничения / что можно доработать дальше

- Алерты запускаются вручную из панели, а не автоматически по факту
  доната — интеграции со StreamElements/DonationAlerts/Twitch Bits нет.
- Список модераторов кэшируется 60 секунд — почти realtime, но не
  моментально после назначения нового модератора.
- Сессии хранятся в памяти процесса — перезапуск контейнера разлогинит
  всех (для панели модерации это не критично, они просто зайдут заново).
- Нет resize-ручек в превью — только числовые поля W/H/поворот.
