# Rerouter

Локальный OpenAI-совместимый прокси Rerouter, который объединяет несколько API-ключей TokenRouter в общий пул. Нужен, чтобы параллельные агенты и субагенты OpenCode распределялись по разным ключам (и аккаунтам), а не упирались в RPM/TPM-лимит одного ключа.

Прокси не ускоряет один отдельный запрос — он увеличивает совокупную пропускную способность при параллельной работе. Ключи должны иметь независимые лимиты (лучше — с разных аккаунтов TokenRouter).

## Требования

- Node.js 22.13+ (проверено на Node 24; встроенный `node:sqlite` используется для дашборда и истории запросов)
- Зависимостей нет

## Быстрый старт

1. Создайте `keys.json` рядом с `config.json` (файл в `.gitignore`, в репозиторий не попадает):

```json
{
  "keys": [
    { "id": "account-1", "apiKey": "sk-key-from-account-1" },
    { "id": "account-2", "apiKey": "sk-key-from-account-2" }
  ]
}
```

Можно добавить `"enabled": false`, чтобы временно исключить ключ. Шаблон лежит в `keys.example.json`.

**Горячее добавление ключей без остановки сервера.** Rerouter следит за `keys.json` и подхватывает изменения примерно за секунду: новые ключи сразу начинают участвовать в балансировке, изменённые и удалённые применяются на лету. У неизменённых ключей сохраняются статистика, cooldown, карантин и активные запросы. Если файл временно некорректен (например, недописан), сервер пишет предупреждение и продолжает работать со старым набором ключей. В логах и `/stats` выводятся только id ключей, без самих ключей.

2. При необходимости поправьте `config.json`:

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "upstreamBaseUrl": "https://api.tokenrouter.com/v1",
  "maxAttempts": 12,
  "hedgeDelayMs": 8000,
  "maxConcurrentAttempts": 2,
  "maxConcurrentHedges": 2,
  "maxHedgesPerMinute": 30,
  "sseKeepaliveMs": 15000,
  "maxQueueWaitMs": 120000,
  "headersTimeoutMs": 600000,
  "defaultRateLimitCooldownMs": 10000,
  "maxCooldownMs": 300000,
  "serverErrorCooldownMs": 1000,
  "quarantineMs": 3600000,
  "maxBodyBytes": 52428800,
  "historyEnabled": true,
  "historyDbPath": "data/history.sqlite",
  "historyRetentionDays": 30,
  "shutdownTimeoutMs": 15000
}
```

Полный шаблон лежит в `config.example.json`. Необязательные поля можно не указывать — используются значения по умолчанию. `hedgeDelayMs: 0`, `maxConcurrentHedges: 0` или `maxHedgesPerMinute: 0` полностью отключает hedge, `sseKeepaliveMs: 0` отключает SSE keepalive-комментарии, `historyEnabled: false` отключает сохранение истории, `historyRetentionDays: 0` хранит историю бессрочно.

**Горячая перезагрузка `config.json`.** Rerouter следит и за `config.json`, и за `keys.json`: изменяемые настройки прокси (`hedgeDelayMs`, `maxConcurrentHedges`, `maxHedgesPerMinute`, `sseKeepaliveMs`, cooldown/таймауты/лимиты и т.п.) применяются на лету без рестарта. Поля, требующие перезапуска (`host`, `port`, `keysFile`, `historyEnabled`, `historyDbPath`, `historyRetentionDays`, `shutdownTimeoutMs`), игнорируются с предупреждением в логе. Некорректный или недописанный JSON не ломает сервер — остаётся последняя рабочая конфигурация.

3. Запустите:

```cmd
npm start
```

Сервер слушает `http://127.0.0.1:8787`. В логе печатаются только URL и id ключей, без самих ключей.

Переменные окружения `HOST`, `PORT`, `CONFIG_FILE`, `KEYS_FILE` переопределяют соответствующие настройки; `HISTORY_DB_FILE` переопределяет путь к базе истории. Для дашборда также можно задать `OPENCODE_CONFIG_FILE` и `OPENCODE_DB_FILE` (по умолчанию берутся `~/.config/opencode/opencode.json` и `~/.local/share/opencode/opencode.db`).

**Graceful shutdown.** По `SIGINT`/`SIGTERM` прокси перестаёт принимать новые запросы (`/v1/*` отвечают `503` с кодом `draining`), ждёт завершения активных запросов до `shutdownTimeoutMs`, затем закрывает соединения, watcher'ы и базу истории. `/health` во время drain возвращает `"draining": true` и число активных запросов.

## Как прокси выбирает ключ и обрабатывает ошибки

- На каждый запрос выбирается доступный ключ с наименьшим числом активных запросов (least-in-flight), при равенстве — ключ с меньшей EWMA-задержкой успешных ответов, затем по кругу (round-robin). EWMA задержки и TTFT видна в `/stats` (`ewmaLatencyMs`, `ewmaTtftMs`, `latencySamples`, `ttftSamples`).
- `429 rate_limit_exceeded`: ключ получает cooldown по `Retry-After` (или по `error.retry_after` в теле, иначе 10 секунд по умолчанию), запрос повторяется на другом ключе.
- `401` / `402` / `403`: ключ помещается в карантин на час (`quarantineMs`), запрос повторяется на другом ключе.
- `408`, `5xx`, сетевые ошибки и таймаут ожидания заголовков: короткий cooldown (1 секунда) и повтор на другом ключе.
- Прочие `4xx` (например, `400` из-за неудачного запроса) возвращаются клиенту как есть, без повтора.
- Если свободных ключей нет, запрос ждёт до `maxQueueWaitMs` (по умолчанию 120 секунд) и затем повторяет попытку. Если ждать дольше бюджета — возвращается `429` с `Retry-After` или `503`.
- Перед отдачей SSE клиенту прокси буферизует `role`/`reasoning`/`usage`-преамбулу, пока upstream не пришлёт первый полезный чанк: `content`, `tool_calls`, `function_call`, `refusal`, `audio` или `finish_reason`. Если поток оборвался или закончился раньше этого (пустой поток, только `role`/`reasoning`/`usage`/`[DONE]`), клиенту ничего не отправляется — запрос повторяется на другом ключе. Если так ответили все попытки — возвращается `502 empty_stream`.
- Во время буферизации преамбулы, если upstream молчит дольше `sseKeepaliveMs` (по умолчанию 15 с), прокси отправляет SSE-комментарии `: keepalive\n\n`, чтобы клиент/промежуточный прокси не разорвали соединение по idle-таймауту. Заголовки ответа фиксируются только в момент первого keepalive; быстрые ответы и failover на пустых потоках работают как раньше. Счётчик — `sseKeepalives` в `/stats`.
- Адаптивный hedge: если ни одна активная попытка не получает данных от upstream дольше `hedgeDelayMs` (по умолчанию 8000 мс) и в пуле есть свободный ключ (`inFlight: 0`, ещё не использованный этим запросом), параллельно запускается ещё одна попытка на самом быстром по EWMA свободном ключе, но не более `maxConcurrentAttempts` (по умолчанию 2). Дополнительно действует глобальный бюджет hedge: не более `maxConcurrentHedges` (по умолчанию 2) одновременных hedge-попыток и не более `maxHedgesPerMinute` (по умолчанию 30) запусков в минуту. Побеждает первая попытка, дошедшая до полезного чанка (или заголовков JSON-ответа); остальные отменяются без cooldown и штрафа для ключей. Пока upstream активно шлёт reasoning/content, hedge не запускается; когда все ключи заняты параллельными сессиями, свободных ключей нет и лишние запросы не создаются. Статистика в `/stats`: `hedgedAttempts`, `hedgeWins`, `hedgeLosses`, `hedgeSuppressed`, `hedgeSuppressedConcurrent`, `hedgeSuppressedRate` и `hedgeBudget`.
- После первого полезного чанка SSE-поток передаётся клиенту без буферизации. Если upstream закрыл его без терминального `finish_reason` и/или `[DONE]`, прокси дописывает недостающий терминальный чанк (`finish_reason: "stop"`) и `[DONE]`, чтобы клиенты OpenCode не падали с `OpenAI Chat stream ended without finish_reason`. Нормальные потоки с `finish_reason` проходят байт-в-байт; число таких исправлений видно в `/stats` как `repairedStreams`.
- При отключении клиента исходящий запрос к TokenRouter отменяется (`AbortController`).
- В `/stats` и `/health` ключи не выводятся.

## Эндпоинты

- `POST /v1/chat/completions` — основной эндпоинт, поддерживает обычные ответы и `stream: true`.
- `GET /v1/models` — проксируется в TokenRouter через любой доступный ключ.
- `GET /health` — `{ "ok": true, "service": "Rerouter", "draining": false, "activeRequests": 0, "keys": 2, "enabledKeys": 2, "hedgeBudget": {...} }`.
- `GET /stats` — статистика запросов и состояние каждого ключа: `attempts`, `successes`, `rateLimits`, `serverErrors`, `clientErrors`, `lastStatus`, `lastLatencyMs`, `ewmaLatencyMs`, `ewmaTtftMs`, `cooldownRemainingMs`, `quarantined` и т.д., а также `keyPool.lastReload`, `repairedStreams`, `hedgedAttempts`, `hedgeWins`, `hedgeLosses`, `hedgeSuppressed`, `hedgeSuppressedConcurrent`, `hedgeSuppressedRate`, `hedgeBudget`, `emptyStreams`, `timeouts`, `networkErrors`, `sseKeepalives`. Также содержит суммарные токены (`tokens.prompt/completion/reasoning/cached/total`) и скорость в `tps`:
  - `tps.avg` — средняя скорость одного потока за 60 с (`Σ completion_tokens / Σ время ответа upstream`, end-to-end, включая преамбулу и reasoning), `tps.last` — последний запрос;
  - `tps.aggregate` — **суммарный end-to-end TPS по всем параллельным запросам** в скользящем 60-секундном окне (токены, приходящиеся на окно, делённые на реально прошедшее время);
  - `tps.streamAvg` / `tps.streamAggregate` / `tps.stream.last` — то же самое, но по интервалу между первым и последним SSE-чанком (`completion_tokens / streamMs`), т.е. «чистая» скорость стриминга без TTFT и reasoning-преамбулы; `tps.stream.sampleCount`, `tps.streamCompletionTokens`;
  - `tps.concurrency` — среднее число одновременных генераций за окно, `tps.speedup = aggregate / avg` — во сколько раз параллельная работа по нескольким ключам поднимает суммарную скорость относительно одного потока;
  - `tps.ttft` (и дублирующий `ttft` верхнего уровня) — `{ count, p50Ms, p95Ms, keys: [{ id, count, p50Ms, p95Ms }] }` по TTFT за 60 с;
  - `tps.activeKeys` и `tps.keys` — разбивка по каждому ключу пула: `tps`, `tokens`, `requests`, `streamTps`, `streamTokens`, `ttftP50Ms`, `ttftP95Ms`, `ttftSamples` и вложенный `ttft`.
- `GET /history/requests` — список сохранённых запросов из SQLite. Параметры: `limit` (1–500, по умолчанию 50), `offset`, `since`/`until` (epoch ms), `windowMs`, `outcome` (`completed`/`failed`/`aborted`), `keyId`, `sessionId`, `model`, `stream` (`true`/`false`). Возвращает `{ total, limit, offset, requests }`.
- `GET /history/requests/:id` — детали запроса: `{ request, attempts, events }` (все попытки ключей с `hedged`, `hedgeIdleMs`, `ttftMs`, `streamMs`, `winner`, `failureKind` и события `retry`, `hedge_launch`, `hedge_win`, `hedge_loss`, `hedge_suppressed`, `attempt_failure`, `sse_keepalive`, `stream_repaired` и др.).
- `GET /history/stats` — агрегированная диагностика за окно (`windowMs`, по умолчанию 24 ч; либо `since`/`until`): запросы и success rate, попытки, retries по типам ошибок, hedge launches/wins/losses/winRate, suppressed concurrent/rate, перцентили `idleMs`, failures по `kind`/`code`/`status`, TTFT p50/p95, средние end-to-end и streaming TPS, разбивка по ключам и счётчики событий.
- `GET /dashboard` — живой граф сессий OpenCode и провайдеров.
- `GET /dashboard/api/state` — JSON-состояние для дашборда (`no-store`), включая `tps`, `ttft` и `history` (сводка за 24 ч).

Авторизация клиента (заголовок `Authorization`) прокси не проверяет: он всегда подставляет ключ из пула. Поэтому наружу прокси публиковать не стоит — только `127.0.0.1`.

## История запросов и диагностика

История хранится в SQLite через встроенный в Node.js `node:sqlite` (без внешних зависимостей). По умолчанию файл `data/history.sqlite` (каталог `data/` в `.gitignore`), путь задаётся `historyDbPath` или `HISTORY_DB_FILE`. Запись безопасна для обработки запросов: ошибки истории не ломают прокси. При старте и раз в 6 часов выполняется очистка записей старше `historyRetentionDays` (`0` — не удалять).

Схема:

- `requests` — один ряд на запрос: `id`, `started_at`, `ended_at`, `duration_ms`, `status`, `outcome`, `endpoint`, `session_id`, `parent_session_id`, `model`, `stream`, `user_agent`, `key_id`, `key_ids`, `attempts`, `retries`, `hedged_attempts`, токены (`prompt_tokens`/`completion_tokens`/`total_tokens`/`reasoning_tokens`/`cached_tokens`), `ttft_ms`, `generation_ms`, `stream_ms`, `tps`, `stream_tps`, `failure_kind`, `failure_code`, `failure_status`.
- `attempts` — один ряд на попытку ключа: `request_id`, `attempt_index`, `key_id`, `hedged`, `hedge_idle_ms`, `started_at`, `ended_at`, `duration_ms`, `headers_ms`, `outcome`, `result_kind`, `status`, `failure_kind`, `failure_code`, `ttft_ms`, `generation_ms`, `stream_ms`, `completion_tokens`, `winner`.
- `events` — диагностические события с JSON-полем `data`: `retry`, `hedge_launch`, `hedge_win`, `hedge_loss`, `hedge_suppressed`, `attempt_failure`, `client_error`, `sse_keepalive`, `stream_repaired`, `request_failed`, `request_aborted`.

**Приватность.** В историю попадают только безопасные метаданные: id сессий/ключей, модель, тайминги, токены, статусы и типы ошибок. Промпты, тела запросов/ответов, заголовки авторизации и API-ключи не сохраняются; чувствительные поля в событиях (`apiKey`, `authorization`, `prompt`, `messages`, `body`, `headers`, `content` и т.п.) отбрасываются перед записью. Это же гарантируется тестами.

Примеры запросов для настройки `hedgeDelayMs`:

```cmd
curl "http://127.0.0.1:8787/history/stats?windowMs=3600000"
curl "http://127.0.0.1:8787/history/requests?limit=20&outcome=failed"
curl "http://127.0.0.1:8787/history/requests?sessionId=ses_abc&limit=50"
```

SQL напрямую (через `sqlite3` или любой SQLite-клиент):

```sql
-- Hedge-попытки с временем простоя до запуска и результатом
SELECT a.request_id, a.key_id, a.hedge_idle_ms, a.outcome, a.winner, a.ttft_ms,
       a.duration_ms, a.failure_kind
FROM attempts a
WHERE a.hedged = 1
ORDER BY a.started_at DESC
LIMIT 50;

-- Распределение idle-времени перед hedge и доля побед
SELECT COUNT(*) AS launches,
       SUM(CASE WHEN winner = 1 THEN 1 ELSE 0 END) AS wins,
       SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
       MIN(hedge_idle_ms) AS min_idle_ms,
       MAX(hedge_idle_ms) AS max_idle_ms
FROM attempts
WHERE hedged = 1;

-- Причины retry/ошибок по ключам
SELECT key_id, failure_kind, failure_code, COUNT(*) AS count
FROM attempts
WHERE failure_kind IS NOT NULL
GROUP BY key_id, failure_kind, failure_code
ORDER BY count DESC;

-- Сколько hedge было подавлено бюджетом
SELECT json_extract(data, '$.reason') AS reason, COUNT(*) AS count
FROM events
WHERE type = 'hedge_suppressed'
GROUP BY reason;
```

Если hedge слишком часто проигрывает или подавляется, увеличьте `hedgeDelayMs` / бюджет; если растёт TTFT без запуска hedge — уменьшите `hedgeDelayMs`. Все данные также доступны в дашборде в сводке Rerouter.

## Подключение в OpenCode

Оригинальный провайдер `tokenrouter` трогать не нужно. Добавьте в `providers` глобального `opencode.json` отдельный алиас, например `tokenrouter-pool`:

```json
"tokenrouter-pool": {
  "name": "Rerouter",
  "package": "@opencode/ai/providers/openai-compatible",
  "settings": {
    "baseURL": "http://127.0.0.1:8787/v1",
    "apiKey": "local-pool"
  },
  "models": {
    "deepseek/deepseek-v4.1-flash-1214-free": {
      "name": "DeepSeek V4.1 Flash 1214 Free (Pool)",
      "capabilities": {
        "input": ["text"],
        "output": ["text"],
        "tools": true
      }
    }
  }
}
```

Ссылка на модель: `tokenrouter-pool/deepseek/deepseek-v4.1-flash-1214-free`.

Существующий `providers.tokenrouter` при этом продолжает работать как раньше. Пока прокси запущен, новые запросы на `tokenrouter-pool` идут через пул; сессии, использующие `tokenrouter`, — напрямую с прежним ключом.

## Дашборд

Откройте `http://127.0.0.1:8787/dashboard` (пока сервер запущен).

Дашборд показывает **живой** граф в стиле Obsidian — только то, что используется прямо сейчас, без истории за временное окно:

- **Крупные узлы** — только провайдеры, у которых прямо сейчас есть активные сессии или запросы. Неиспользуемые провайдеры (из конфига или найденные по старым сессиям) не удаляются, а просто скрываются с графа и из легенды до момента активности. Вокруг активного Rerouter видны точки ключей пула: цвет — ключ, жёлтое кольцо — cooldown после `429`, красное — карантин, пульсация — активные запросы. Если Rerouter сейчас простаивает, он скрыт; карточки ключей по-прежнему доступны в ленте справа и открывают его панель.
- **Мелкие узлы** — только активные сессии OpenCode (флаг `busy` из `opencode.db`: `time_busy` новее `time_idle`, либо по сессии прямо сейчас идёт запрос через Rerouter). Когда сессия завершает работу, узел исчезает с графа; пунктирные связи — активные субагенты, у которых `parent_id` указывает на родительскую сессию.
- **Запросы** — по рёбрам «сессия → провайдер» бегут светящиеся импульсы. Активные запросы повторяются, завершённые/ошибочные отмечаются цветом и всплывают в ленте справа.
- **TPS и токены** — Rerouter перехватывает блок `usage` из ответов модели (в JSON и в финальном SSE-чанке) без буферизации и изменения потока. Для каждого запроса считаются выходные токены, `reasoning`, кэш, TTFT, время ответа upstream и скорость (`completion_tokens / время ответа upstream`, включая скрытые reasoning-токены). На дашборде есть карточка «Суммарный TPS»: значение — параллельный TPS за скользящие 60 с (`tps.aggregate`), в подписи — скорость одного потока, streaming TPS, множитель параллельности (`×concurrency`), число активных ключей и TTFT p50/p95. В сводке Rerouter видны end-to-end и streaming TPS, TTFT p50/p95, hedge-бюджет и сводка истории за 24 ч (успешность, retries/hedges, подавления, ошибки, TTFT, средние скорости). На карточках ключей пула — TPS, streaming TPS, TTFT p50/p95, EWMA задержки/TTFT; в карточках запросов — токены, TTFT и TPS конкретного запроса.
- **Правая панель** — поток запросов (сессия, модель, ключ, попытки, токены, TPS, статус, длительность). Клик по узлу или карточке открывает детали: для Rerouter — сводка, ключи пула и запросы через прокси; для сессии — токены, модель, каталог, агент, субагенты и связанные запросы. Клик по фону возвращает к потоку.
- **Управление** — поиск по названию/модели/каталогу/провайдеру, масштаб колесом, перетаскивание узлов и сцены, вписать/пересобрать/пауза.

Откуда данные:

- провайдеры — из `opencode.json` (секреты не читаются в ответ);
- сессии и их live-статус — из `opencode.db` в режиме только чтения;
- запросы и usage — из телеметрии Rerouter и SQLite-истории (`data/history.sqlite`). Сессия определяется по заголовку `x-opencode-session-id` (настоящий id сессии, включая субагентов), родитель — по `x-opencode-parent-session-id`; для старых клиентов остаётся fallback на `x-opencode-session`/`x-session-id`. Поэтому запросы субагентов попадают в их собственные сессии, а не в родительскую. Для запросов к Rerouter сохраняются только метаданные: id сессии и родителя, модель, ключ, попытки, статус, время, токены и скорость; тексты промптов, тела запросов и API-ключи не сохраняются и не отдаются.

Новые провайдеры и сессии подхватываются автоматически при изменении конфига/базы и появлении активности. Трафик сессий, которые ходят в другие провайдеры напрямую (например `tokenrouter`), дашборд не видит — для них показываются только live-статус сессии из OpenCode и факт подключения к провайдеру; детальная телеметрия запросов доступна только для пула Rerouter. TPS считается только по запросам, прошедшим через Rerouter и вернувшим `usage`.

## Бенчмарк TPS

```cmd
npm run bench:tps
```

Скрипт `scripts/bench-tps.mjs` отправляет параллельные SSE-запросы через запущенный прокси и печатает JSON-строки:

- `summary` — `aggregateTpsWall` (все выходные токены / фактическое время), `avgPerStreamTpsStream` (по интервалу первого–последнего чанка), `avgPerStreamTpsFull` (по полному времени), TTFT p50/p95 и ошибки;
- `req` — результат каждого запроса;
- `dashboard-tps` — снимок `tps` из `/dashboard/api/state` (end-to-end и streaming, TTFT p50/p95, разбивка по ключам);
- `stats-after` — `/stats` после прогона, включая hedge-статистику и `keyAttempts`.

Параметры: `npm run bench:tps -- [preset|prompt] [N] [maxTokens] [reasoning]` (по умолчанию `numbers 6 1500 none`) или переменные окружения `BASE_URL`, `MODEL`, `N`, `MAX_TOKENS`, `PRESET`, `REASONING`, `TIMEOUT_MS`, `SESSION_ID`. Для чистого сравнения с `tps.aggregate` используйте одинаковые условия для всех запросов; `aggregateTpsWall` и `dashboard-tps.aggregate` считаются по одному и тому же окну wall-clock.

## Проверки и CI

```cmd
npm test
npm run check
```

`npm run check` (`scripts/check.mjs`) без зависимостей проверяет синтаксис всех `.js`/`.mjs` через `node --check`, наличие обязательных файлов и npm-скриптов, правила `.gitignore`, отсутствие отслеживаемых `keys.json`/`.env`/SQLite-файлов и сканирует `src`/`public`/`scripts` на похожие на API-ключи строки. GitHub Actions workflow `.github/workflows/ci.yml` запускает `npm run check` и `npm test` на Node 24 для push в `main` и pull request'ов.

## Тесты

```cmd
npm test
```

53 теста: логика пула ключей (least-in-flight, latency-aware выбор, EWMA задержки/TTFT, `pickIdle`) и горячая перезагрузка `keys.json` (безопасное сохранение состояния ключей и откат при ошибке файла), валидация конфига, горячая перезагрузка `config.json` (изменяемые поля, игнор restart-only полей, откат при невалидном JSON), SSE-стриминг и keepalive-комментарии во время буферизации преамбулы, failover при `429`/`401`/`5xx`, ожидание cooldown, карантин, passthrough `400`, лимит размера тела, отмена запроса клиентом, дашборд (live-флаги провайдеров/сессий, статика, отсутствие секретов), телеметрия запросов и usage/TPS для JSON и SSE, streaming TPS и TTFT p50/p95 по ключам, атрибуция запросов субагентов по `x-opencode-session-id` и `x-opencode-parent-session-id`, расчёт суммарного TPS при параллельной работе нескольких ключей, failover на пустых/role-only/reasoning-only SSE-потоках, адаптивный hedge на свободный ключ (latency-aware выбор, глобальный бюджет `maxConcurrentHedges`/`maxHedgesPerMinute`, отсутствие при активном reasoning или занятых ключах), нормализация незавершённых SSE-потоков (синтетический `finish_reason` + `[DONE]`, счётчики `repairedStreams`, `hedgedAttempts`, `hedgeWins`, `hedgeLosses`, `hedgeSuppressed`), история запросов/попыток/событий в SQLite (персистентность после reopen, summary/перцентили, retention prune, отсутствие секретов, `/history/*` API), graceful shutdown (drain активного запроса, `503 draining` для новых, закрытие истории, таймаут).

## Ограничения

- Лимиты TokenRouter могут быть не только на ключ, но и на аккаунт/IP — тогда несколько ключей не дадут кратного прироста; проверяйте на практике.
- DeepSeek-кэш контекста привязан к ключу/аккаунту, поэтому при чередовании ключей доля кэш-хитов может снизиться. Для субагентов с изначально пустым контекстом это обычно неважно.
- Прокси не является средством обхода правил TokenRouter: используйте несколько ключей/аккаунтов только в рамках разрешённого провайдером использования.
