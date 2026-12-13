# Evidence

Proofs for the Requirements list (assignment section 5) and the phase gates.
Everything below was captured on 2026-12-08 from a local run.

Setup used:

```
docker compose up -d postgres            # Postgres on host port 5433
TEST_DATABASE_URL=postgresql://studio:studio@localhost:5433/studio npx vitest run --reporter=verbose
```

Full suite result (after Phase 4):

```
 Test Files  9 passed (9)
      Tests  100 passed (100)
```

The curl transcripts were run against the API started locally on port 4010
(`AUTH_MODE=dev`, `LLM_PROVIDER=template`). Long JSON bodies are trimmed with `…`;
nothing else is edited.

| Requirement | Status |
|---|---|
| Ingestion | Done, proof below |
| Constraint profiles enforced by code | Done, proof below |
| Review workflow | Done, proof below |
| Adapter layer | Done, proof below |
| Idempotent publish | Done for repeated and concurrent calls, proof below. Crash and restart proof comes with Phase 5 |
| Durable scheduling | Not yet (Phase 5) |
| Publish history | Recorded and readable through the API (below). Dashboard page comes in Phase 5 |
| Secrets clean | To be checked before submission |
| README | To be finished in Phase 5 |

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

<!-- Add a screenshot of the Discord channel here showing the single message. -->

Publish history (`GET /api/history?limit=3`), newest first:

```
{"platform":"x","adapterKey":"mock_x","status":"succeeded","externalUrl":"http://localhost:4010/preview/mock_x/620ae548-4cb6-48a4-91c5-fb44cd890c0c"}
{"platform":"discord","adapterKey":"discord","status":"succeeded","externalUrl":"https://discord.com/channels/1579911622321766492/1579911623139663964/1579914113881210972"}
{"platform":"x","adapterKey":"mock_x","status":"succeeded","externalUrl":"http://localhost:4000/preview/mock_x/5b52ae94-d47d-4aab-b4a3-2caeaf5dd1b2"}
```

The third row comes from the test suite, which uses port 4000 in its preview links.

---

## Still to prove

- **Idempotent publish under a crash**: worker killed mid-publish and restarted, still one post (Phase 5 crash demo).
- **Durable scheduling**: slots publish at their time; worker killed mid-batch and restarted with zero duplicates (Phase 5).
- **Publish history page** in the dashboard (Phase 5). The API part is above.
- **Real adapter `uncertain` -> resolve -> one success** sequence (Phase 5, needs the resolve endpoint).
- **Secrets clean**: `git grep` for tokens and a check of `.env.example` (before submission).
