# BMW AI Copilot

A personal, Ukrainian-speaking assistant for one car: a BMW X3 xDrive30i, model year 2021 (to be confirmed by the
owner), with the MGU head unit (iDrive 7). It answers questions about the car using the car's own data and Claude,
watches the readings while driving, and warns about problems. It is strictly read-only towards the vehicle.

The project has three parts:

- **Backend** (`apps/backend`, Node 22): REST and server-sent-events API, the Claude service, the rule engine
  and an SQLite history of dialog, alerts, telemetry and spend.
- **Phone panel** (`apps/companion`, Angular): assistant, car readings and alerts, settings.
- **Car app** (`car/`, Node 8.16.2 on the head unit): a thin client with the Ukrainian iDrive screens. Phase 2;
  see [docs/CAR_INSTALL.md](docs/CAR_INSTALL.md).

Shared code lives in `packages/` (`vehicle-core` and `event-engine` also run on the head unit's Node 8.16.2;
`ai-core` builds prompts and wraps the Anthropic SDK; `shared` holds the API contracts).

Phase 1 runs entirely without a car: a mock vehicle plays scripted scenarios through the same path a real car
will use: mock telemetry → rule engine → Claude → answer → panel.

## Safety rules

1. **Read-only.** Nothing writes to the vehicle, controls a vehicle function, codes, clears faults or sends a
   diagnostic request.
2. **No invented values.** Every number, limit and signal comes from the car or from the owner, with its source
   shown; a missing value is shown as «Недоступно», never guessed. No alert has a built-in threshold.
3. **BMW warnings come first.** Nothing hides, delays or replaces a warning the car shows.
4. **No secrets or identity in the tree or the logs.** The API key comes only from the environment; no vehicle
   identification number, e-mail address or other personal data is committed or logged.
5. **Nothing reaches the car on its own.** Every on-car step is done by the owner, each time, after reading what
   it does; the head-unit app must keep its CPU, memory, writes, network and 12 V use minimal.

## Prerequisites

- Node.js 22.13 or later (`.nvmrc` says 22) with npm 10.
- Docker with Compose v2.24 or later, only for the container run.
- python3, only for the car app's offline preview (`npm run check:car`).
- A Node 8.16.2 runtime for the head-unit checks: the Docker image `node:8.16.2` (used automatically when the Docker
  daemon is running), `NODE8_BIN` pointing at a v8.16.2 binary, or `npx` on x86_64. Node 8 has no arm64 build; on an
  Apple Silicon Mac without Docker see `NODE8_STATIC_FALLBACK=1` below. CI always runs the real Node 8.16.2.

Install the dependencies (the panel is a separate npm project with its own lockfile):

```sh
npm ci
(cd apps/companion && npm ci)
```

## Configuration

```sh
cp .env.example .env
```

`.env.example` lists every variable with its default and a one-line explanation; every one is optional for a local
run, and Docker Compose requires `OWNER_TOKEN` and `SESSION_SECRET` (see «Running with Docker Compose»). `.env` is
git-ignored: never commit it. Docker Compose reads `.env` itself. The backend started with npm reads only its process
environment and does not load `.env` by itself; export the file first when you want it:

```sh
set -a; . ./.env; set +a
```

## Running in development

Backend (http://127.0.0.1:3000, restarts on change):

```sh
npm run dev -w @copilot/backend
curl -s localhost:3000/api/status
```

npm runs the script inside `apps/backend`, so the default `DATABASE_PATH=./data/copilot.sqlite` is
`apps/backend/data/copilot.sqlite` (git-ignored). Set `DATABASE_PATH` to put it elsewhere.

Panel (http://localhost:4200; the dev server proxies `/api` to the backend on port 3000):

```sh
cd apps/companion
npm start
```

Open «Налаштування» → «Демо-сценарій» and pick «Перегрів і повідомлення Check Control»: about a minute later the
car's Check Control message appears on «Авто», and a topic chip on «Голос» streams an answer. Everything here is
demonstration data: a «ДЕМО-ДАНІ» strip stays under the top bar, the «Авто» heading starts with «ДЕМО-ДАНІ», and
every prompt tells Claude the data is a simulated car, so its answers say so too. After you switch to another scenario, an alert it no longer reports
stays in the list marked «ЗНЯТО О <time>», after the active ones.

Production build of the backend (one bundled file, run with production dependencies only):

```sh
npm run build -w @copilot/backend     # apps/backend/dist/main.js
npm start -w @copilot/backend
```

## Running with Docker Compose

Inside its container the backend listens on `0.0.0.0`, and on a non-loopback `HOST` it refuses to start without
`OWNER_TOKEN` and `SESSION_SECRET` (the API would be open). So Compose needs both, and stops with a message naming the
missing one before it starts anything. Generate each value once and put it in `.env`:

```sh
cp .env.example .env
openssl rand -base64 32    # paste as OWNER_TOKEN=... in .env
openssl rand -base64 32    # a second, different value: SESSION_SECRET=...
docker compose up --build
```

- Panel: http://localhost:8080 (nginx serves the build and proxies `/api` and `/car/v1` to the backend). It opens «Вхід» first:
  type the `OWNER_TOKEN` value once and the browser keeps the session for 30 days.
- Backend: http://localhost:3000/api/health.

Both ports are bound to 127.0.0.1 only. The backend runs as a non-root user; its database lives in the named volume
`bmw-ai-copilot_copilot-data`, which `docker compose down` keeps and `docker compose down -v` deletes. Every other
variable in `.env` is optional; inside the container `HOST`, `PORT` and `DATABASE_PATH` always come from
`docker-compose.yml`.

## Mock mode and live mode

- **Mock mode** (the default without a key): no request leaves the machine. A stand-in answers in Ukrainian from the
  prompt's vehicle data, word by word, beginning with «Демо-режим без Claude.». The panel's «CLAUDE» mark shows that
  Claude is not connected.
- **Live mode**: set `ANTHROPIC_API_KEY` in `.env` (with the default `CLAUDE_MODE=auto` a key switches live mode on;
  `CLAUDE_MODE=live` without a key refuses to start; `CLAUDE_MODE=mock` never calls Claude). The model is
  `CLAUDE_MODEL` (default `claude-opus-5-5`). Spend is capped by `BUDGET_DAILY_USD`, `BUDGET_MONTHLY_USD` and
  `RATE_LIMIT_PER_MINUTE`; a question over budget is refused with a Ukrainian message. An answer that is interrupted
  or times out is counted by a conservative estimate. Each question in flight holds the price of `CLAUDE_MAX_TOKENS`
  output tokens against both budgets until it ends ($0.32 at the defaults), so a question that overlaps another near
  the budget's edge is refused with the budget message although the budget is not spent yet (with the default $1 a
  day and `claude-opus-5-5`, a `CLAUDE_MAX_TOKENS` of 50000 or more lets only one question run at a time). The
  budget is checked when a question starts, so the last question admitted can take the spend somewhat past a limit;
  the spend limit of the Console workspace that holds the key is the hard outer cap.

The API key is created in the **Claude Console** (platform.claude.com) under the organisation linked to your
subscription: sign in there, open the organisation's API keys page, create a key, and put it only in `.env`. Never
use your subscription login or password in this project; the backend never needs them. The key is never logged and
never appears in an API response.

## Owner access, device pairing and the car source

- **Owner access.** Set `OWNER_TOKEN` (at least 24 characters, random) and `SESSION_SECRET` (at least 32
  characters) in `.env`. The panel then opens «Вхід» first; the token is typed once and the browser keeps an
  `HttpOnly`, `Secure`, `SameSite=Strict` session cookie for 30 days («Налаштування» → «Вийти», which calls
  `DELETE /api/session`, ends it and reopens «Вхід»; a new `SESSION_SECRET` ends every session). Without
  `OWNER_TOKEN` the API is open, so the backend refuses to start unless `HOST` is a loopback address, and it answers
  only requests whose `Host` header names this machine (`localhost`, `127.x.x.x` or `[::1]`, any port); any other
  host name gets 400. The panel's dev server keeps `Host: localhost:4200`, so `npm start` works as described. Inside
  the Docker Compose container `HOST` is `0.0.0.0`, so Compose requires both variables (see «Running with Docker
  Compose»). The cookie is `Secure`: serve the panel over HTTPS (browsers also accept it on `http://localhost`).
- **Lock-out.** Five wrong tokens from one address within a minute lock that address out for a minute, and while it
  is locked even the correct token is refused. Without a proxy the address is the TCP peer of the backend. In Docker
  Compose the backend runs with `TRUST_PROXY_REAL_IP=1`: the panel's nginx overwrites `X-Real-IP` with the visitor's
  address (taking it from `X-Forwarded-For` only when the request came from a private or loopback address, such as an
  edge proxy on the same server), and the backend uses that header for the lock-out only when the request came from a
  private or loopback address. So each visitor is locked out separately, and a stranger cannot lock you out. For this
  to hold, an edge proxy in front (Caddy, a tunnel) must forward to the panel's port 8080, never straight to the
  backend's 3000, and must set `X-Forwarded-For`. The token itself cannot be guessed this way (at least 24 random
  characters, five tries a minute per address), and a browser that is already signed in, and the paired car, keep
  working. Outside Compose leave `TRUST_PROXY_REAL_IP` empty unless the backend is reached only through that nginx.
- **Pairing the car.** The head-unit app makes its own device id and secret on its first run and shows a QR code
  of `<panel address>/pair#d=<device id>&s=<secret>`. Scan it with the phone: the «Підʼєднати авто» page reads the
  fragment, removes it from the address bar at once, asks for the owner's sign-in if needed, and registers the
  device with a label. The backend keeps only a SHA-256 of the secret. «Налаштування» → «ПІДʼЄДНАНІ ПРИСТРОЇ»
  lists the paired devices; «Відʼєднати» asks once more («Підтвердити відʼєднання» or «Скасувати») and then revokes
  the device at once. With the car as vehicle source, removing a device also clears every active alert the car had
  reported (the backend cannot tell which device raised which); a car that is still installed reports its standing
  alerts again on its next start.
- **The car as vehicle source.** `VEHICLE_SOURCE=car` replaces the mock vehicle with what the paired car posts to
  `/car/v1/*` (each request carries `Authorization: Bearer <device id>.<secret>`). Set it, together with
  `OWNER_TOKEN` and `SESSION_SECRET` (see «Owner access»), before installing the car app: with the default `mock`,
  the backend answers the car's snapshots, alerts, questions and dialog requests with an error naming
  `VEHICLE_SOURCE=car`: the car's network mark turns to «НЕМАЄ МЕРЕЖІ», and a question tapped on the car's screen
  ends with «Сервер відхилив запит». The car evaluates the alert
  rules itself, so the backend runs no rule engine then; the demo scenarios (`/api/mock/*`) answer 404, and «АВТО» in
  the panel shows connected while the car has reported within the last three minutes. A car that went quiet leaves
  its last readings visible with their real times, so they age: «Авто» then heads them «ОСТАННІ ДАНІ · ОНОВЛЕНО …»
  with the reason under it, and «Голос» leaves the driving layout once the last speed is older than two minutes.
  With the mock source «АВТО» shows a dash instead, and the «ДЕМО-ДАНІ» strip says the readings and alerts are
  simulated. The `/car/v1` paths must reach the backend through whatever serves the panel's address.
- **Demo data and the car's data in one database.** The database remembers which vehicle source wrote it. Starting
  with `VEHICLE_SOURCE=car` on a database that holds demo data discards the demo alerts, telemetry and engine state
  by itself; paired devices, settings, spend and the dialog are kept, but earlier dialog turns are no longer given to
  Claude as conversation history. Starting with the mock source on a database that holds the car's data is refused
  with a message, because it would delete the car's telemetry and clear its alerts; set
  `ALLOW_VEHICLE_SOURCE_RESET=1` for that one start only if you mean it. To run the demo next to real data, give the
  demo its own `DATABASE_PATH`: run it with npm (`npm run dev -w @copilot/backend`, whose default database is
  `apps/backend/data/copilot.sqlite`), not in the Compose container, where `DATABASE_PATH` is fixed.

## Production operations

What every public deployment of the Compose stack needs, whatever serves it over `https://` in front of the panel.

- **Configuration.** On the server, next to `docker-compose.yml`: `cp .env.production.example .env && chmod 600 .env`,
  then fill in that `.env`: `OWNER_TOKEN` and `SESSION_SECRET` each from its own `openssl rand -base64 32` run on the
  server, the API key, and `CORS_ORIGIN=https://<your host>`. Never copy the laptop's `.env` there. The file sets
  `VEHICLE_SOURCE=car` and keeps `CLAUDE_TIMEOUT_MS` at 60000, inside the 70 s the car waits for an answer. The budget
  day is the UTC day.
- **Restarts.** Both services have `restart: unless-stopped`: they come back after a crash, a Docker restart or a
  reboot (with the Docker service enabled at boot) until `docker compose stop` or `down`. A backend that stops at
  startup, on a configuration error for example, is started again with a growing delay: read its log. Updating the
  backend with `docker compose up -d` restarts the panel too, because nginx looks up the backend's address only when
  it starts; if the panel answers 502 after the backend restarted on its own, run `docker compose restart panel`.
  Docker only marks an unhealthy container; point an uptime monitor at `https://<your host>/api/health`, which needs
  no sign-in.
- **Logs.** `docker compose logs -f --tail=200 backend` (pino JSON lines at `LOG_LEVEL`) and
  `docker compose logs panel` (nginx). Docker keeps at most three 10 MB files per container.
- **Backups.** `scripts/backup-db.sh` copies the database out of the running backend container (SQLite `VACUUM INTO`:
  consistent while the backend keeps writing) into `backups/<UTC time>.sqlite` with mode 600, and keeps the newest 14
  (`BACKUP_KEEP`). It refuses to run when the backend container is not running. Run it daily from cron and by hand
  before every update, and keep a copy off the server, encrypted: it holds the dialog, telemetry, spend and
  device-secret hashes.

  ```sh
  # crontab -e (a user allowed to run docker): every day at 03:15
  15 3 * * * /path/to/bmw-ai-copilot/scripts/backup-db.sh 2>&1 | logger -t copilot-backup
  ```

  To restore a copy (from the directory of `docker-compose.yml`): stop the backend, put the copy in place of the
  database, dropping any stale `-wal` and `-shm` file, and start it again; the backend brings an older schema up to
  date by itself:

  ```sh
  docker compose stop backend
  docker compose run --rm --no-deps -u root -v "$PWD/backups:/restore:ro" backend sh -c \
    'cp /restore/2026-11-15T031500Z.sqlite /data/copilot.sqlite && chown node:node /data/copilot.sqlite &&
     chmod 600 /data/copilot.sqlite && rm -f /data/copilot.sqlite-wal /data/copilot.sqlite-shm'
  docker compose start backend && docker compose restart panel
  ```

- **The car's certificate check.** `scripts/check-backend-tls.sh <your host>` runs a stock Node.js 8.16.2 (Docker
  image `node:8.16.2`) against `https://<your host>/api/health` the way the car does, and prints the chain the server
  sent. Run it before pairing the car and after every change to the certificate, its issuer or whatever serves
  `https://`. It also probes two Let's Encrypt test sites: `valid-isrgrootx1.letsencrypt.org` must pass, and
  `valid-isrgrootx2.letsencrypt.org` must fail, the canary showing that the check ran on Node 8's own root store.
  Without Docker it prints the GitHub Actions command to run instead:
  `gh workflow run tls-check.yml -f host=<your host>`.
- **Certificates the car accepts.** The car's Node.js 8.16.2 trusts ISRG Root X1 but has neither ISRG Root X2 nor
  Let's Encrypt's new Gen Y roots (Root YR, Root YE) ([certificate hierarchy](https://letsencrypt.org/certificates/)),
  and it speaks at most TLS 1.2, offering only the P-256 curve. So serve the issuer's default, full chain, as Caddy and
  certbot do unless told otherwise: never Caddy `preferred_chains smallest`, certbot `--preferred-chain "ISRG Root X2"`,
  or any chain that ends at ISRG Root X2, Root YR or Root YE. Keep renewal automatic, and do not use Let's Encrypt's
  six-day `shortlived` profile: a head unit whose clock runs behind refuses a certificate newer than its clock.

## Tests and gates

From the repository root:

```sh
npm run typecheck                    # every workspace
npm run lint
npm test                             # every workspace (Vitest); tests never call the real Claude API
npm test -w @copilot/backend -- vertical-slice   # the phase-1 end-to-end path on its own
npm run node8                        # shared packages: smoke test on Node 8.16.2
NODE8_STATIC_FALLBACK=1 npm run node8              # machines without Node 8: static ES2017 parse only, not a runtime test
npm run build:car                    # head-unit bundle: car/apps/p98_copilot/main.js (committed)
npm run check:car                    # bundle, Node 8.16.2 syntax check, offline screen preview (car/preview/*.png)
NODE8_STATIC_FALLBACK=1 npm run check:car          # the same without a Node 8 runtime
npm test -w car                      # head-unit app tests
node car/kit/tools/test_runtime.js   # vendored kit runtime tests
```

Panel:

```sh
cd apps/companion
npm test                             # headless (Vitest with jsdom)
npm run build
```

Without a Node 8.16.2 runtime, `scripts/run-node8.sh` stops with exit status 3 unless `NODE8_STATIC_FALLBACK=1` is
set. CI (`.github/workflows/ci.yml`) runs all of the above on Node 22 and the Node 8 steps on the real Node 8.16.2,
and checks that the committed car bundle matches its sources.

Optional answer check against the real API (costs money, 18 requests; never run in CI):

```sh
ANTHROPIC_API_KEY=... npx tsx --tsconfig tsconfig.base.json scripts/eval-claude.ts
```

It asks the panel's six topic questions against three mock scenarios and prints every answer, flagging car-style
numbers that do not occur in the data Claude was given.

## Where things are

- Design: [docs/superpowers/specs/2026-11-13-bmw-ai-copilot-design.md](docs/superpowers/specs/2026-11-13-bmw-ai-copilot-design.md)
- Implementation plans: [docs/superpowers/plans/](docs/superpowers/plans/)
- Architecture, roadmap and compatibility record: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
  [docs/ROADMAP.md](docs/ROADMAP.md), [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- Design language (colours, type, spacing, copy) and phone and head-unit mockups: [docs/design/README.md](docs/design/README.md),
  [docs/design/tokens.json](docs/design/tokens.json), [docs/design/mockups/](docs/design/mockups/)
- Car documents: [docs/CAR_INSTALL.md](docs/CAR_INSTALL.md) (installing the head-unit app),
  [docs/CAR_CHECKLIST.md](docs/CAR_CHECKLIST.md) (on-car checks),
  [docs/VOICE_CAR_TEST.md](docs/VOICE_CAR_TEST.md) (trying voice in the car), [car/kit/VENDORED.md](car/kit/VENDORED.md)
  (the vendored MIT app kit and its local edits)

## Licence

MIT, see [LICENSE](LICENSE). The vendored app kit in `car/kit/` keeps its own MIT notices.
