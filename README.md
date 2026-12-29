# Social Media Studio

Turn one blog post into a reviewed, scheduled multi-platform campaign. A person approves each
platform-specific variant, and a durable scheduler publishes it **one time, never twice**.

## Why this exists

A marketing team publishes a blog post and must rewrite it for every platform, remember when
to post, and avoid duplicates or unapproved posts. Most automation breaks on retry or worker
restart. This project is the reliable core:

- **Idempotency** — a retry never creates a second post.
- **Constraint profiles** — length, tone and hashtag rules enforced by code, not hope.
- **Durable scheduling** — a worker that stops mid-batch continues safely.
- **The adapter seam** — the app never knows which platform it publishes to.

## Architecture

```mermaid
flowchart LR
    A["Blog post<br/>URL or Markdown"] --> B["API<br/>ingest + store"]
    B --> C["Variant generation<br/>templates or Gemini"]
    C --> D["Constraint validation<br/>pure code"]
    D --> E["Human review<br/>draft / approved / rejected"]
    E --> F["Durable scheduler<br/>PostgreSQL job store"]
    F --> G["SocialPublisher interface"]
    G --> H["Mock Telegram"]
    G --> I["Discord<br/>real"]
    G --> J["Mock X"]
    G --> K["Mock LinkedIn"]
    H --> L["Publish history"]
    I --> L
    J --> L
    K --> L
```

Full diagrams, state machines and idempotency layers: [`docs/architecture.md`](docs/architecture.md).
Design decisions: [`docs/DESIGN.md`](docs/DESIGN.md).

## Stack

| Area | Choice |
|---|---|
| Language | Node.js 24 + TypeScript |
| API | Express 5 |
| Worker / queue | BullMQ + Redis (PostgreSQL is the source of truth) |
| Database | PostgreSQL 16 |
| Dashboard | Next.js 16 (App Router) + Tailwind CSS 4 |
| Shared domain | `packages/shared` (types, constraint profiles, validator contract) |
| Monorepo | pnpm workspaces |
| Infra | Docker Compose |
| Tests | Vitest |

## Repository layout

```
.
├── apps/
│   ├── api/            # Express API: routes → services → repositories
│   ├── worker/         # BullMQ worker, reconciler, publisher adapters
│   └── web/            # Next.js dashboard
├── packages/
│   └── shared/         # Types, constraint profiles, rule ids
├── config/
│   └── platforms.json  # Enabled platforms + adapter mapping
├── db/                 # PostgreSQL migrations, queries, seed, ERD
├── docs/               # DESIGN.md, architecture.md
├── scripts/            # seed, crash demo
├── tests/              # Vitest tests
├── docker-compose.yml
└── .env.example
```

## Quick start (Docker, one command)

Prerequisites: Docker with Compose v2.

```bash
cp .env.example .env
docker compose up --build
```

Then seed the demo data:

```bash
docker compose exec api pnpm db:seed
```

Open:

- Dashboard: <http://localhost:3000>: add a post, then review and schedule its variants on the post page (calendar at `/calendar`, publish history at `/history`)
- API health: <http://localhost:4000/health>
- Platform profiles: <http://localhost:4000/api/platforms>

The defaults need no API keys: variants come from built-in templates. Telegram, X and LinkedIn use mock adapters. Real Discord publishing needs your own webhook URL in `.env`.

## Local development (without rebuilding containers)

```bash
pnpm install
docker compose up -d postgres redis

# If you run services on the host, change the hosts in .env:
#   DATABASE_URL=postgresql://studio:studio@localhost:5432/studio
#   REDIS_URL=redis://localhost:6379

pnpm db:migrate
pnpm db:seed
pnpm dev
```

`pnpm dev` builds `@studio/shared` first, then runs the API, worker and dashboard together.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Build shared, then run API + worker + web in parallel |
| `pnpm build` | Build every workspace package |
| `pnpm typecheck` | Build shared, then typecheck all packages |
| `pnpm lint` | ESLint |
| `pnpm format` | Prettier write |
| `pnpm test` | Vitest (set `TEST_DATABASE_URL` to include the database tests) |
| `pnpm db:migrate` | Apply PostgreSQL migrations |
| `pnpm db:seed` | Seed the demo post and variants |
| `pnpm demo:crash` | Kill a worker mid-publish at each crash point, restart it, show one post |

## Ingesting a post

```bash
# Pasted Markdown
curl -s localhost:4000/api/posts -H 'content-type: application/json' \
  -d '{"markdown":"# My post\n\nBody text","canonicalUrl":"https://example.com/my-post"}'

# A public URL (article text is extracted from the page)
curl -s localhost:4000/api/posts -H 'content-type: application/json' \
  -d '{"url":"https://example.com/blog/post"}'
```

A new post returns `201`. Sending the same content again returns `409 DUPLICATE_POST` with the
existing post id in `details`. A URL that cannot be fetched returns `422`. URL fetching only allows public http(s) addresses, follows at most 3
redirects, and stops after 10 seconds or 2 MB.

## Generating variants

```bash
curl -s -X POST localhost:4000/api/posts/$POST_ID/generate
```

The response lists the stored `variants` (status `draft`) and any `blocked` platforms with the
rules they broke. If the post already has live variants, the call returns
`409 LIVE_VARIANTS_EXIST`; add `?regenerate=true` to replace drafts (approved and published
variants are kept and listed under `skipped`). Every variant is
checked by the validator in `packages/shared/src/validator.ts` before it is stored; a variant
that breaks a rule is never stored and is logged in `generation_runs`.

### Optional: AI text with Gemini

AI is off by default. It is used only when both values are set in `.env`:

```bash
GEMINI_API_KEY=your_key          # free key: https://aistudio.google.com/apikey
LLM_MODEL=gemini-3.5-flash-lite
```

Restart the API after changing them (`docker compose up -d api`). Leave the key empty and everything
works with the templates.

With AI on, each platform gets its own text, and `?regenerate=true` gives a new version. The post text
is sent to Google. AI text passes the same validator, plus one more rule: every number must be in the
stored post (`number_not_in_source`). Text that breaks a rule is sent back once with the broken rules.
If it still fails, or Gemini cannot be reached, the template is used for that platform and the response
lists it under `fallbacks`. A regenerate that cannot use AI keeps an existing AI draft. `generation_runs` records the model, attempts and token counts.

A hand-written variant goes through the same check:

```bash
curl -s localhost:4000/api/posts/$POST_ID/variants -H 'content-type: application/json' \
  -d '{"platform":"x","body":"Way too long ... #a #b #c"}'
# 422 {"error":{"code":"CONSTRAINT_VIOLATION","message":"Variant violates 2 rule(s) for platform 'x': max_length, hashtag_count", "details":[{"rule":"max_length","limit":280,"actual":412,...}]}}
```

## Reviewing and scheduling

Every variant starts as `draft`. Only an `approved` variant can be scheduled.

```bash
curl -s -X POST localhost:4000/api/variants/$VARIANT_ID/schedule -H 'content-type: application/json' \
  -d '{"scheduledAt":"2026-12-01T09:00:00Z"}'
# 409 {"error":{"code":"VARIANT_NOT_APPROVED","message":"Variant has status 'draft'; only approved variants can be scheduled","details":[]}}

curl -s -X POST localhost:4000/api/variants/$VARIANT_ID/approve
curl -s -X POST localhost:4000/api/variants/$VARIANT_ID/schedule -H 'content-type: application/json' \
  -d '{"scheduledAt":"2026-12-01T09:00:00Z"}'
# 201 {"slot":{"status":"scheduled","adapterKey":"mock_x","idempotencyKey":"variant:...:slot:...",...}}
```

- `POST /api/variants/:id/reject` takes an optional `{ "reason": "..." }`.
- `PATCH /api/variants/:id` with `{ "body": "..." }` re-runs validation and returns the variant to
  `draft`. A slot that has not started publishing is cancelled, so an edit always needs a new approval.
- Approve and reject only work on drafts (`409 INVALID_STATUS_TRANSITION`). Published variants cannot
  be edited (`409 VARIANT_PUBLISHED_IMMUTABLE`).
- A variant has at most one active slot (`409 VARIANT_ALREADY_SCHEDULED`). A past time returns
  `400 SCHEDULE_TIME_IN_PAST`. The adapter comes from `config/platforms.json`, or from an optional
  `"adapter"` field in the request.

## Publishing

Every publish goes through one `SocialPublisher` interface. `apps/worker/src/adapters/registry.ts`
maps an adapter key to a class; nothing else imports a platform adapter (a test enforces this).

| Adapter key | Kind | Needs |
|---|---|---|
| `discord` | Real: channel webhook (the one real target) | `DISCORD_WEBHOOK_URL` |
| `mock_telegram`, `mock_x`, `mock_linkedin` | Mock: stored in `mock_posts`, shown as a platform-style "posted" page at `/preview/:adapter/:id` | nothing |
| `telegram` | Real Bot API adapter, kept but not mapped in `config/platforms.json` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |

Telegram is published through `mock_telegram` by default. To use a real bot, set the two variables
and change `"telegram": "mock_telegram"` to `"telegram": "telegram"` in `config/platforms.json`.

Swapping an adapter is configuration only: edit `config/platforms.json` and run
`docker compose restart api` (no rebuild; applies to new slots), pass
`"adapter"` when scheduling, or set `FORCE_ADAPTER=mock_x` (applies to every unpublished slot at
publish time; run `docker compose up -d worker` after changing it in `.env`). Scheduling to a real adapter without its variables returns
`422 ADAPTER_NOT_CONFIGURED`; there is no silent fallback to a mock.

## Scheduling

PostgreSQL is the job store: a slot row is the scheduled work. Redis only wakes the worker on time.

1. Scheduling a slot also adds a BullMQ delayed job, id `{slotId}_{attemptCount}`, due at
   `scheduledAt`. A second add with the same id is ignored.
2. The worker claims the slot (the same claim as above) and publishes it. A retryable failure
   adds the next job, due at the backoff time.
3. The **reconciler** runs when the worker starts and every `RECONCILE_INTERVAL_SECONDS` (30 s):
   - cancels slots whose variant is no longer approved;
   - recovers slots whose worker died (`publishing` and older than `PUBLISH_LEASE_SECONDS`):
     - nothing sent yet: back to `retry_wait`;
     - request already sent, mock adapter: looks up the idempotency key and records the post if
       it exists, otherwise retries;
     - request already sent, real adapter: marks the slot `uncertain` (never retried by itself);
   - adds jobs for every slot due soon or overdue, so a flushed or lost Redis loses nothing.
4. `SIGTERM` stops the worker taking jobs and lets the current ones finish.

Calendar and slot actions:

```bash
curl -s 'localhost:4000/api/slots?from=2026-12-01T00:00:00Z&status=scheduled'
curl -s -X DELETE localhost:4000/api/slots/$SLOT_ID          # only scheduled or retry_wait
# After checking the platform by hand, settle an uncertain slot:
curl -s localhost:4000/api/slots/$SLOT_ID/resolve -H 'content-type: application/json' \
  -d '{"outcome":"published","externalUrl":"https://discord.com/channels/..."}'   # or {"outcome":"retry"}
```

### Crash demo

```bash
docker compose stop worker      # the demo starts its own workers
pnpm demo:crash                 # or: docker compose exec api pnpm demo:crash
```

For each crash point (`after_claim`, `after_mark`, `after_send`) the demo schedules a post 3 s
out, starts a worker that kills itself with `SIGKILL` at that point, prints the slot, restarts a
normal worker (lease 5 s) and prints the final history: exactly one successful post. Add
`-- --adapter discord` to use the real target (then `after_mark` and `after_send` end as
`uncertain`, by design). The demo refuses to run if other slots are due, because the crashing
worker would take them instead. On the host, set `DATABASE_URL` and `REDIS_URL` to `localhost`.

### Publish one slot right away

The number runs that many calls at once, to show it posts once:

```bash
pnpm --filter @studio/worker publish:now $SLOT_ID 5
# {"slotId":"...","calls":5,"outcomes":["skipped","skipped","skipped","skipped","published"]}
curl -s localhost:4000/api/slots/$SLOT_ID      # slot with every attempt and the live link
curl -s localhost:4000/api/history             # all attempts, newest first
```

One variant in one slot posts at most once:

1. One active slot per variant, and a unique idempotency key `variant:{variantId}:slot:{slotId}`.
2. An atomic claim (`UPDATE ... WHERE status IN ('scheduled','retry_wait')`): only one caller wins.
3. The worker checks again that the variant is still approved; if not, the slot is cancelled.
4. The attempt is written as `started`, then `request_sent` right before the network call.
5. Success is recorded in one transaction, and a partial unique index allows one success per slot.
6. Mock adapters also refuse a second row for the same idempotency key.

Errors: `429` and `5xx` move the slot to `retry_wait` (5 s, 15 s, 45 s, 2 min, 5 min, or the
platform's `retry_after` if longer); other `4xx` fail it. A timeout after sending marks it `uncertain`.

## Current API

| Endpoint | Status |
|---|---|
| `GET /health` | Implemented — checks PostgreSQL and Redis |
| `GET /api/platforms` | Implemented — enabled platforms, adapter map, profiles |
| `POST /api/posts` | Implemented — ingest `{ "url" }` or `{ "markdown", "title?", "canonicalUrl?" }` |
| `GET /api/posts`, `GET /api/posts/:id` | Implemented — list and read stored posts |
| `POST /api/posts/:id/generate` | Implemented — one template variant per enabled platform (optional `{ "platforms": [...] }`, `?regenerate=true`) |
| `GET /api/posts/:id/variants` | Implemented — list a post's variants |
| `POST /api/posts/:id/variants` | Implemented — add a hand-written `{ "platform", "body" }`; `422` names each broken rule |
| `GET /api/posts/:id/generation-runs` | Implemented — every generation attempt, including blocked output |
| `GET /api/variants/:id` | Implemented — one variant with its slots |
| `PATCH /api/variants/:id` | Implemented — edit `{ "body" }`; re-validates and resets to `draft` |
| `POST /api/variants/:id/approve`, `/reject` | Implemented — review a draft |
| `POST /api/variants/:id/schedule` | Implemented — `{ "scheduledAt", "adapter?" }`; only approved variants |
| `GET /api/slots/:id` | Implemented — one slot with all its publish attempts |
| `GET /api/history` | Implemented — publish attempts (`?slotId=&variantId=&status=&limit=`) |
| `GET /preview/:adapter/:id` | Implemented — HTML preview of a mock post (no auth) |
| `GET /api/slots` | Implemented — calendar (`?from=&to=&status=&limit=`) with platform and post title |
| `DELETE /api/slots/:id` | Implemented — cancel a `scheduled` or `retry_wait` slot; `409` otherwise |
| `POST /api/slots/:id/resolve` | Implemented — settle an `uncertain` slot: `{ "outcome": "published", "externalUrl?" }` or `{ "outcome": "retry" }` |

## Known limitations

- The dashboard covers the whole flow (add a post, generate, write, edit, approve, reject,
  schedule, cancel, resolve) but has no automated UI tests; the API tests cover the behaviour.
- Delayed jobs fire within about a second of `scheduledAt`. If Redis is down when a slot is
  scheduled, the slot still exists and the reconciler picks it up within 30 s.
- The AI number check covers digits and number words, not names, claims or words like "half", so a
  person still reviews every draft. Free Gemini limits apply; when they are reached, templates are used.
- Auth middleware and Clerk are not wired; `AUTH_MODE=dev` is the only working path.
- Discord is the only real target in use, and needs your own webhook. Telegram, X and LinkedIn are mocks.
- Real Discord publishing is **at-most-once** in the ambiguity window. Discord
  cannot tell us whether a message already went out, so if the worker stops or times out after sending
  and before recording the result, the slot becomes `uncertain` and is never retried
  automatically. A person confirms or retries it (`POST /api/slots/:id/resolve`, or the calendar page).
  This means zero duplicates, but in that rare case no recorded success until someone resolves it.
  Mock adapters look up the idempotency key and recover to exactly one post on their own.
- Image generation, analytics and real X/LinkedIn/Instagram publishing are explicit non-goals.

## Documentation

- [`docs/DESIGN.md`](docs/DESIGN.md) — one-page design.
- [`docs/architecture.md`](docs/architecture.md) — diagrams, state machines, idempotency.
- [`db/README.md`](db/README.md) — schema, database-enforced guarantees, error mapping.
- [`EVIDENCE.md`](EVIDENCE.md) — requirement proofs.
- Secrets: `.env` is git-ignored and `tests/secrets.test.ts` scans every committable file for
  tokens and for the values in your local `.env`.
- [`BUILDLOG.md`](BUILDLOG.md) — AI-usage log.
