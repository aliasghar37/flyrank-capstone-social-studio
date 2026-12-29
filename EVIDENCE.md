# Evidence

Proofs for the Requirements list (assignment section 5) and the phase gates.
Phases 2-4 were captured on 2026-12-08, Phase 5 on 2026-12-13 and Probe 4 on 2026-12-22, from local runs.

Setup used:

```
docker compose up -d postgres            # Postgres on host port 5433
TEST_DATABASE_URL=postgresql://studio:studio@localhost:5433/studio npx vitest run --reporter=verbose
```

Full suite result (with the optional AI feature):

```
 Test Files  12 passed (12)
      Tests  133 passed (133)
```

The curl transcripts were run against the API started locally on port 4010
(`AUTH_MODE=dev`, template generation). Long JSON bodies are trimmed with `…`;
nothing else is edited.

| Requirement | Status |
|---|---|
| Ingestion | Done, proof below |
| Constraint profiles enforced by code | Done, proof below |
| Review workflow | Done, proof below |
| Adapter layer | Done, proof below |
| Idempotent publish | Done, proof below (repeated, concurrent, and across a worker crash) |
| Durable scheduling | Done, proof below |
| Publish history | Done, proof below (API and dashboard page) |
| Secrets clean | Done, proof below |
| README | Done: what it does, architecture diagram, one run command, seed step, crash demo, limitations |

---

## Ingestion

A post comes in as pasted Markdown or a URL and is stored. Generation reads the stored post only.

Tests:

```
 ✓ tests/posts-api.test.ts > posts API > stores pasted markdown and returns it by id
 ✓ tests/posts-api.test.ts > posts API > returns the existing post when the same content is sent again
 ✓ tests/posts-api.test.ts > posts API > ingests a URL and stores the extracted article
 ✓ tests/posts-api.test.ts > posts API > rejects {} with VALIDATION_ERROR
 ✓ tests/posts-api.test.ts > posts API > rejects {"markdown":"  \n\t "} with EMPTY_CONTENT
 ✓ tests/ingestion.test.ts > extractArticle > keeps the article text and drops navigation, footer and scripts
 ✓ tests/ingestion.test.ts > fetchUrl > refuses local addresses by default
 ✓ tests/ingestion.test.ts > fetchUrl > rejects pages over the size limit
 ✓ tests/ingestion.test.ts > fetchUrl > times out on a slow page
```

Transcript:

```
$ curl -X POST /api/posts -d '{"markdown":"# Why the schedule lives in Postgres\n\nWe keep every scheduled post in the database so a worker restart loses nothing. Redis only wakes the worker up.","canonicalUrl":"https://example.com/blog/evidence-1796749207"}'
HTTP 201
{"post":{"id":"44b001e9-7222-4244-9dd9-3160cf5ba1a6","sourceType":"markdown",
 "title":"Why the schedule lives in Postgres",
 "sourceUrl":"https://example.com/blog/evidence-1796749207", …}}
```

---

## Constraint profiles enforced by code

Length, tone rules and hashtag count are checked per platform. A bad variant is
blocked with an error that names each broken rule, and it is never stored.

Tests:

```
 ✓ tests/validator.test.ts > validateVariant > names max_length with limit and actual
 ✓ tests/validator.test.ts > validateVariant > counts hashtags against the maximum and minimum
 ✓ tests/validator.test.ts > validateVariant > limits all-caps words but ignores URLs and hashtags
 ✓ tests/validator.test.ts > validateVariant > blocks banned phrases case-insensitively
 ✓ tests/validator.test.ts > validateVariant > limits emoji, and blocks them where not allowed
 ✓ tests/validator.test.ts > validateVariant > reports every broken rule at once
 ✓ tests/variants-api.test.ts > variants API > blocks a variant that breaks a rule, logs it, and never stores it
 ✓ tests/variants-api.test.ts > variants API > rejects a hand-written variant that breaks rules with 422 naming each rule
```

Transcript: a hand-written X variant that is too long, has too many hashtags and is missing the post link:

```
$ curl -X POST /api/posts/44b001e9-7222-4244-9dd9-3160cf5ba1a6/variants -d '{"platform":"x","body":"This launch changes how we ship. This launch changes how we ship. … #a #b #c #d #e"}'
HTTP 422
{"error":{"code":"CONSTRAINT_VIOLATION",
 "message":"Variant violates 3 rule(s) for platform 'x': max_length, hashtag_count, link_required",
 "details":[
  {"rule":"max_length","limit":280,"actual":410,"message":"Text is 410 characters; maximum is 280"},
  {"rule":"hashtag_count","limit":2,"actual":5,"message":"5 hashtags; maximum is 2"},
  {"rule":"link_required","limit":"https://example.com/blog/evidence-1796749207","message":"Text must include the post link https://example.com/blog/evidence-1796749207"}]}}
```

Generated variants go through the same check. In the generate call below, the
LinkedIn template came out shorter than the LinkedIn minimum, so it was blocked:

```
"blocked":[{"platform":"linkedin","violations":[{"rule":"min_length","limit":300,"actual":241,
  "message":"Text is 241 characters; minimum is 300"}]}]
```

Editing is checked too. An edit to an approved variant that dropped the post link was refused:

```
$ curl -X PATCH /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2 -d '{"body":"Edited: the schedule lives in Postgres, so restarts lose nothing. https://example.com/x #backend"}'
HTTP 422
{"error":{"code":"CONSTRAINT_VIOLATION","message":"Variant violates 1 rule(s) for platform 'x': link_required", …}}
```

---

## Phase 2 gate: one stored post gives different variants

Tests:

```
 ✓ tests/variants-api.test.ts > variants API > generates one valid variant per enabled platform, then skips on a repeat call
 ✓ tests/variants-api.test.ts > variants API > regenerate replaces drafts and keeps approved variants
```

Transcript: the post above produced a different variant for each platform (bodies shown):

```
$ curl -X POST /api/posts/44b001e9-7222-4244-9dd9-3160cf5ba1a6/generate -d '{}'
HTTP 201

telegram (draft):
  Why the schedule lives in Postgres

  We keep every scheduled post in the database so a worker restart loses nothing. Redis only wakes the worker up.

  https://example.com/blog/evidence-1796749207

  #lives #postgres

discord (draft):
  **Why the schedule lives in Postgres**

  We keep every scheduled post in the database so a worker restart loses nothing. Redis only wakes the worker up.

  https://example.com/blog/evidence-1796749207

  #lives

x (draft):
  Why the schedule lives in Postgres: We keep every scheduled post in the database so a worker restart loses nothing. Redis only wakes the worker up. https://example.com/blog/evidence-1796749207 #lives

linkedin: blocked (min_length, see above)
```

---

## Review workflow

Statuses are `draft`, `approved`, `rejected` and `published`. Only approved
variants can be scheduled. Anything else returns 409 with an error message.

Tests:

```
 ✓ tests/review-api.test.ts > review workflow API > refuses to schedule a draft variant with 409 and an error message
 ✓ tests/review-api.test.ts > review workflow API > approves a draft, then schedules it once with the platform adapter
 ✓ tests/review-api.test.ts > review workflow API > creates exactly one slot when schedule is called five times at once
 ✓ tests/review-api.test.ts > review workflow API > rejects a draft with a reason, and a rejected variant cannot be scheduled
 ✓ tests/review-api.test.ts > review workflow API > only allows approve and reject from draft
 ✓ tests/review-api.test.ts > review workflow API > editing re-validates, returns the variant to draft and cancels its pending slot
 ✓ tests/review-api.test.ts > review workflow API > editing a rejected variant reopens it as a draft
 ✓ tests/review-api.test.ts > review workflow API > refuses a past time, an unknown adapter and a malformed time
 ✓ tests/review-api.test.ts > review workflow API > does not let a published variant be edited
 ✓ tests/review-api.test.ts > review workflow API > returns 404 for unknown variants
```

Transcript (X variant `9d4667c2…`, Discord variant `da77d237…`):

```
## 1. Schedule a draft: refused
$ curl -X POST /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2/schedule -d '{"scheduledAt":"2026-12-08T18:00:00Z"}'
HTTP 409
{"error":{"code":"VARIANT_NOT_APPROVED","message":"Variant has status 'draft'; only approved variants can be scheduled","details":[]}}

## 2. Approve it
$ curl -X POST /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2/approve
HTTP 200
{"variant":{"id":"9d4667c2-…","platform":"x","status":"approved","reviewedBy":"dev_user","reviewedAt":"2026-12-08T17:00:17.664Z", …}}

## 3. Schedule the approved variant: accepted
$ curl -X POST /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2/schedule -d '{"scheduledAt":"2026-12-08T18:00:00Z"}'
HTTP 201
{"slot":{"id":"709e4ac7-e347-4d46-baa6-724ae4481e62","variantId":"9d4667c2-…","adapterKey":"mock_x",
 "scheduledAt":"2026-12-08T18:00:00.000Z","status":"scheduled",
 "idempotencyKey":"variant:9d4667c2-2aeb-488a-8682-39bdb3cb38a2:slot:709e4ac7-e347-4d46-baa6-724ae4481e62", …}}

## 4. Schedule it again: refused, still one slot
$ curl -X POST /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2/schedule -d '{"scheduledAt":"2026-12-08T18:00:00Z"}'
HTTP 409
{"error":{"code":"VARIANT_ALREADY_SCHEDULED","message":"Variant already has an active slot; cancel it before scheduling again","details":[]}}

## 5. Reject another variant with a reason
$ curl -X POST /api/variants/da77d237-4613-4d18-b1cd-0fee9780659c/reject -d '{"reason":"Too generic"}'
HTTP 200
{"variant":{"id":"da77d237-…","platform":"discord","status":"rejected","rejectionReason":"Too generic","reviewedBy":"dev_user", …}}

## 6. Schedule the rejected variant: refused
$ curl -X POST /api/variants/da77d237-4613-4d18-b1cd-0fee9780659c/schedule -d '{"scheduledAt":"2026-12-08T18:00:00Z"}'
HTTP 409
{"error":{"code":"VARIANT_NOT_APPROVED","message":"Variant has status 'rejected'; only approved variants can be scheduled","details":[]}}

## 7. Valid edit of the scheduled variant: back to draft, slot cancelled
$ curl -X PATCH /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2 -d '{"body":"Edited: the schedule lives in Postgres, so restarts lose nothing. https://example.com/blog/evidence-1796749207 #backend"}'
HTTP 200
{"variant":{"id":"9d4667c2-…","status":"draft","reviewedBy":null,"version":2, …}}

$ curl /api/variants/9d4667c2-2aeb-488a-8682-39bdb3cb38a2
{"status":"draft","version":2,"slots":[{"status":"cancelled","cancelReason":"variant edited after scheduling"}]}
```

Step 7 matters: an edited variant cannot reach a publish slot without being approved again.

## Phase 3 gate

An unapproved variant cannot be scheduled (steps 1 and 6: 409). An approved one can (step 3: 201).

---

## Adapter layer

One `SocialPublisher` interface (`packages/shared/src/types.ts`). One real adapter (Discord webhook) and two mocks (`mock_x`, `mock_linkedin`). A Telegram adapter is also written, but this machine has no bot (BotFather would not create one), so it is unconfigured. The registry in `apps/worker/src/adapters/registry.ts` is the only code that maps a key to a class.

Tests:

```
 ✓ tests/adapter-boundary.test.ts > adapter boundary > nothing outside adapters/ imports a platform adapter
 ✓ tests/publish.test.ts > publish processor > FORCE_ADAPTER sends a Discord slot through mock_x without touching Discord
 ✓ tests/publish.test.ts > publish processor > fails with ADAPTER_NOT_CONFIGURED when the adapter has no credentials
 ✓ tests/publish.test.ts > publish processor > refuses to schedule to an unconfigured real adapter with 422
 ✓ tests/publish.test.ts > publish processor > shows the mock post as an HTML preview and lists it in history
```

Swap transcript: a slot scheduled to Discord, published with only an environment variable changed.
No code was changed:

```
$ curl -X POST /api/variants/<id>/schedule -d '{"scheduledAt":"…","adapter":"discord"}'
slot 0e573e18-6ec8-416d-98a5-8e690baa4d7d (adapterKey discord)

$ FORCE_ADAPTER=mock_x pnpm --filter @studio/worker publish:now 0e573e18-6ec8-416d-98a5-8e690baa4d7d 3
{"slotId":"0e573e18-6ec8-416d-98a5-8e690baa4d7d","calls":3,"outcomes":["published","skipped","skipped"]}

$ curl /api/slots/0e573e18-6ec8-416d-98a5-8e690baa4d7d
{"slotAdapter":"discord","status":"published","attempts":[{"adapterKey":"mock_x","status":"succeeded",
 "externalUrl":"http://localhost:4010/preview/mock_x/620ae548-4cb6-48a4-91c5-fb44cd890c0c"}]}

$ curl http://localhost:4010/preview/mock_x/620ae548-4cb6-48a4-91c5-fb44cd890c0c
HTTP 200 text/html; charset=utf-8
(card text) Swap test: this variant was scheduled to Discord but forced through mock_x. https://example.com/blog/phase4-1796751271 #backend
```

The same swap by editing the config file, run in Docker on 2026-12-22. Telegram variants went to
`mock_telegram` before the edit and to `mock_x` after it, with no rebuild:

```
$ sed -i 's/"telegram": "mock_telegram"/"telegram": "mock_x"/' config/platforms.json
$ docker compose restart api
(approve and schedule a new telegram variant)
slot: adapterKey mock_x, status published, 1 attempt
```

An unconfigured real adapter is refused, never quietly replaced by a mock:

```
$ curl -X POST /api/variants/<telegram variant>/schedule -d '{"scheduledAt":"…"}'
HTTP 422
{"error":{"code":"ADAPTER_NOT_CONFIGURED","message":"Adapter 'telegram' is not configured; set TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID or schedule with another adapter",
 "details":[{"adapter":"telegram","missing":["TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID"]}]}}
```

---

## Idempotent publish

The same variant and slot never post two times. The key is `variant:{variantId}:slot:{slotId}`.
Protection: one active slot per variant, an atomic claim, an attempt journal written before the
network call, and a database index that allows one success per slot.

Tests:

```
 ✓ tests/publish.test.ts > publish processor > publishes once when called 10 times at the same moment (mock adapter)
 ✓ tests/publish.test.ts > publish processor > a repeat call after success does nothing
 ✓ tests/publish.test.ts > publish processor > sends exactly one Discord message when called 5 times at once
 ✓ tests/publish.test.ts > publish processor > cancels instead of publishing when the variant is no longer approved
 ✓ tests/publish.test.ts > publish processor > a 429 moves the slot to retry_wait using the platform delay
 ✓ tests/publish.test.ts > publish processor > a 400 fails the slot without a retry
 ✓ tests/publish.test.ts > publish processor > a timeout after sending marks the slot uncertain and never retries it
 ✓ tests/publish.test.ts > publish processor > a mock adapter resolves an unclear result by looking up the idempotency key
 ✓ tests/publish.test.ts > publish processor > never stores the webhook URL in history
 ✓ tests/review-api.test.ts > review workflow API > creates exactly one slot when schedule is called five times at once
```

The Discord test uses a fake HTTP client that counts requests: 5 concurrent calls, 1 request sent.

## Phase 4 gate: a real message, and a repeated publish creates one post

Live run against my own Discord channel. The variant was approved and scheduled to `discord`, then
publish was called 5 times at the same moment, and once more afterwards:

```
$ curl -X POST /api/variants/670dfc7e-75e6-4259-8f57-3d9a3de4fa77/schedule -d '{"scheduledAt":"…"}'
{"id":"ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b","adapterKey":"discord","status":"scheduled",
 "idempotencyKey":"variant:670dfc7e-75e6-4259-8f57-3d9a3de4fa77:slot:ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b"}

$ pnpm --filter @studio/worker publish:now ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b 5
{"slotId":"ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b","calls":5,"outcomes":["skipped","skipped","skipped","skipped","published"]}

$ pnpm --filter @studio/worker publish:now ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b 1
{"slotId":"ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b","calls":1,"outcomes":["skipped"]}

$ curl /api/slots/ba4a8d8b-c1c8-470f-8e5b-abdd5a909d2b
{
  "slot": {
    "status": "published",
    "adapterKey": "discord",
    "externalUrl": "https://discord.com/channels/1579911622321766492/1579911623139663964/1579914113881210972",
    "publishedAt": "2026-12-08T17:34:39.119Z",
    "attemptCount": 1
  },
  "attempts": [
    {
      "attemptNo": 1,
      "adapterKey": "discord",
      "status": "succeeded",
      "externalUrl": "https://discord.com/channels/1579911622321766492/1579911623139663964/1579914113881210972",
      "workerId": "ali-computer-35132"
    }
  ]
}
```

The message appeared once in the channel. The variant is now `published`.

The channel, with one "Phase 4 check" message (8 December). The 22 December message is the Probe 4
post, described under "Durable scheduling":

![Discord channel showing each published message once](docs/evidence/discord-channel.png)

Publish history (`GET /api/history?limit=3`), newest first:

```
{"platform":"x","adapterKey":"mock_x","status":"succeeded","externalUrl":"http://localhost:4010/preview/mock_x/620ae548-4cb6-48a4-91c5-fb44cd890c0c"}
{"platform":"discord","adapterKey":"discord","status":"succeeded","externalUrl":"https://discord.com/channels/1579911622321766492/1579911623139663964/1579914113881210972"}
{"platform":"x","adapterKey":"mock_x","status":"succeeded","externalUrl":"http://localhost:4000/preview/mock_x/5b52ae94-d47d-4aab-b4a3-2caeaf5dd1b2"}
```

The third row comes from the test suite, which uses port 4000 in its preview links.

---

## Durable scheduling

The slots table is the job store; a BullMQ delayed job (id `{slotId}_{attemptCount}`) only wakes
the worker. The reconciler rebuilds missing jobs and recovers slots whose worker died.

Tests (the worker is "killed" by a hook that stops the processor at the crash point and leaves
its state behind; the lease is then aged past `PUBLISH_LEASE_SECONDS`):

```
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > enqueues a delayed wake-up job when a slot is scheduled
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > crash after claim: lease recovery retries, exactly one post
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > crash after the write-ahead mark (mock): lookup finds nothing, retries, one post
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > crash after send (mock): lookup finds the post, records it, no second post
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > crash after send (Discord): uncertain, never re-sent, a person resolves it
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > resolving an uncertain slot as retry publishes it again and wakes the worker
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > Redis flushed: the reconciler re-enqueues from the slots table
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > cancels a scheduled slot whose variant stopped being approved
```

### Crash demo: real worker processes, real Redis, `SIGKILL`

`pnpm demo:crash` (API on port 4000, Postgres and Redis in Docker). Each run schedules one post
3 s out through the API, starts a worker with `CRASH_AT=<point>` that kills itself with `SIGKILL`,
then starts a normal worker:

```
$ pnpm demo:crash
=== after_claim (mock_x) ===
  slot 22b947c4-e63c-46b1-9b9d-24bb1f2613a3 scheduled 3 s out
  worker killed (SIGKILL). Slot is 'publishing':
    attempt 1  started          mock_x                        
  restarting worker (lease 5 s, reconciler every 2 s)...
  final slot status: 'published'
    attempt 1  failed_retryable mock_x        LEASE_EXPIRED   
    attempt 2  succeeded        mock_x                        http://localhost:4000/preview/mock_x/1195ea66-d28c-4abb-917c-42e7f8c23b24
  RESULT: exactly one successful post

=== after_mark (mock_x) ===
  slot 1a856ea0-276f-4574-989e-38c39a02f80a scheduled 3 s out
  worker killed (SIGKILL). Slot is 'publishing':
    attempt 1  request_sent     mock_x                        
  restarting worker (lease 5 s, reconciler every 2 s)...
  final slot status: 'published'
    attempt 1  failed_retryable mock_x        LEASE_EXPIRED   
    attempt 2  succeeded        mock_x                        http://localhost:4000/preview/mock_x/27992653-769d-4ec8-957c-b6236c03c2a7
  RESULT: exactly one successful post

=== after_send (mock_x) ===
  slot 780cb6df-9419-4c91-afd1-93b55e4deb32 scheduled 3 s out
  worker killed (SIGKILL). Slot is 'publishing':
    attempt 1  request_sent     mock_x                        
  restarting worker (lease 5 s, reconciler every 2 s)...
  final slot status: 'published'
    attempt 1  succeeded        mock_x                        http://localhost:4000/preview/mock_x/f8077a5f-3c41-4e71-bec9-63d56a0df3a3
  RESULT: exactly one successful post

All crash points recovered without a duplicate.
```

Checked in the database afterwards, one mock post and one success per slot:

```
               slot_id                |  status   | mock_posts | successes
--------------------------------------+-----------+------------+-----------
 780cb6df-9419-4c91-afd1-93b55e4deb32 | published |          1 |         1
 1a856ea0-276f-4574-989e-38c39a02f80a | published |          1 |         1
 22b947c4-e63c-46b1-9b9d-24bb1f2613a3 | published |          1 |         1
```

### Publishes on time from the delayed job

Worker started with `RECONCILE_INTERVAL_SECONDS=600`, so only the job added by the API could
trigger the publish. Scheduled 10 s out:

```
scheduledAt 2026-12-13T13:39:25.000Z
{
  "status": "published",
  "publishedAt": "2026-12-13T13:39:25.111Z",
  "url": "http://localhost:4000/preview/mock_x/9ad42967-bdf2-4822-a873-492ebfb13a7e",
  "attempts": [ { "attemptNo": 1, "status": "succeeded", "startedAt": "2026-12-13T13:39:25.102Z" } ]
}
worker log: {"jobId":"f0d16eb1-7187-4df0-abdc-f777d3db52a0_0","outcome":"published","msg":"publish job completed"}
```

### Redis wiped before the slot was due

Scheduled 8 s out, then `FLUSHALL` with no worker running. The worker started afterwards, its
reconciler found the slot in Postgres and enqueued it again:

```
delayed jobs before flush: 1
OK
delayed jobs after flush:  0
{"status":"published","attempts":["succeeded"]}
```

### Probe 4: the scheduler publishes to Discord by itself

Captured on 2026-12-22. A Discord variant was approved in the dashboard and scheduled about two
minutes ahead. The running worker published it at the scheduled time, with no manual publish call:

```
$ curl /api/slots/c4125f9f-ed07-48d5-bd3f-ae642d489bac
{
  "slot": {
    "adapterKey": "discord",
    "createdAt": "2026-12-22T18:10:12.362Z",
    "scheduledAt": "2026-12-22T18:12:00.000Z",
    "publishedAt": "2026-12-22T18:12:01.505Z",
    "status": "published",
    "attemptCount": 1,
    "externalUrl": "https://discord.com/channels/1579911622321766492/1579911623139663964/1584996948640014446", …
  },
  "attempts": [
    { "attemptNo": 1, "adapterKey": "discord", "status": "succeeded",
      "startedAt": "2026-12-22T18:12:00.114Z", "finishedAt": "2026-12-22T18:12:01.505Z", … }
  ]
}
```

The post page after publishing (the variant badges still say `approved` because the page had not
refreshed them; this display bug was fixed afterwards):

![Post page with the Telegram and Discord variants posted](docs/evidence/post-page-discord-telegram.png)

![Post page with all four variants posted](docs/evidence/post-page-all-platforms.png)

The history page links to the live message (times are UTC+5):

![Publish history with the Discord post and its live message link](docs/evidence/publish-history.png)

The message appears once in the channel at 11:12 PM; see `docs/evidence/discord-channel.png`.

## Publish history

Every attempt is a row in `publish_attempts`, with its status, adapter, worker, error and link.

- API: `GET /api/history` (filters `slotId`, `variantId`, `status`) and `GET /api/slots/:id`
  (transcripts above).
- Dashboard: `/history` shows every attempt with a link to the live message or the mock preview,
  refreshed every 5 s. `/calendar` shows slots by day with cancel and resolve buttons.

```
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > lists slots on the calendar with their platform and post
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > cancels a scheduled slot once; a second cancel or a published slot is 409
 ✓ tests/scheduler.test.ts > durable scheduler and reconciler > refuses to resolve a slot that is not uncertain
```

## Secrets clean

`.env` is git-ignored and `.env.example` ships placeholders only. A test scans every file git
would commit for token patterns (Discord webhook, Telegram token, Google and Groq keys, Clerk secret, private
keys) and for the actual secret values in the local `.env`:

```
 ✓ tests/secrets.test.ts > secrets stay out of the repository > ignores .env and ships .env.example
 ✓ tests/secrets.test.ts > secrets stay out of the repository > no committable file matches a token pattern
 ✓ tests/secrets.test.ts > secrets stay out of the repository > no committable file contains a secret value from the local .env
```

Tokens are also stripped from stored error messages, and the logger redacts them
(`never stores the webhook URL in history`, above).

## Optional AI text

AI is used only when `GEMINI_API_KEY` and `LLM_MODEL` are both set. Without a key the app starts with
`Generation: templates` and every variant has `origin: template`, as before.

Live run on 2026-12-22 with `gemini-3.5-flash-lite` (X variant, first call and `?regenerate=true`):

```
We lost scheduled posts when Redis restarted, so we moved our job queue to PostgreSQL. A restart now only delays work instead of losing it. https://example.com/blog/postgres-queue-ke1797965493 #PostgreSQL #Database

Worker restarts used to drop scheduled posts when Redis went down. Moving our job store to PostgreSQL ensures we never lose work, turning dropped posts into minor delays. https://example.com/blog/postgres-queue-ke1797965493 #PostgreSQL
```

Four drafts written by Gemini from one stored post, each marked `ai`, after regenerating (2026-12-23):

![Post page with four AI drafts, one per platform](docs/evidence/ai-generated-variants.png)

The free limit was reached during a later run, and the template took over:

```
"fallbacks": [{"platform":"linkedin","reason":"Gemini rate limit reached"}]
```

Tests use a fake AI, so they need no key:

```
 ✓ tests/ai-generation.test.ts > AI is optional > is off unless both a real key and a model name are set
 ✓ tests/ai-generation.test.ts > number check > blocks a planted statistic
 ✓ tests/ai-generation.test.ts > number check > reads numbers written as words
 ✓ tests/ai-generation.test.ts > AI writer > sends the broken rules back once and accepts the repaired text
 ✓ tests/ai-generation.test.ts > generation API with AI > uses the template when AI text keeps breaking a rule, and logs the blocked text
 ✓ tests/ai-generation.test.ts > generation API with AI > keeps the current AI draft when a regenerate cannot reach the AI
 ✓ tests/ai-generation.test.ts > generation API with AI > uses the template when the AI service is down
```

## Clean run

On 2026-12-22 the project was built from a copy holding only the files git would commit, with
`.env` copied from `.env.example` (host ports changed, because the defaults were in use):

- `docker compose build` and `docker compose up`: all five services started.
- `docker compose exec api pnpm db:seed`: `Seed applied: dev_user demo post and variants.`
- Generation gave a valid variant for all four platforms, a bad X variant returned 422, and scheduling a draft returned 409.
- `docker compose exec api pnpm demo:crash`: all three crash points ended with exactly one successful post.
