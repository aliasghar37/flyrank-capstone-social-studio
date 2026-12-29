# Build Log

How I used AI on this project: where it helped, where it was wrong, and what I changed.

I used Claude Code as a coding assistant and together we both followed SPEC DRIVEN DEVELOPMENT (SDD), where I first created a very detailed spec mentioning each and everything related to this project, so agents don't hallucinate and produce the result/output I am expecting. I also designed the database schema at the start so that later changes don't affect the schema and don't require changes again and again in db. AI wrote most of the first drafts of code and tests. 
But as a software engineer, I read the changes, modified them where needed, ran the tests, checked results by hand, and approved every change myself.

## Phase 1 – Design and scaffolding

**AI helped:** set up the monorepo (API, web app, shared package), Docker Compose, CI, and the first
draft of the design document and data model.

**AI was wrong:**
- The Redis and pino-http imports did not work with the NodeNext module setting.
- The web app's tsconfig used the wrong `rootDir`.

**What I did:** both were corrected during scaffolding, before the first commit.

## Phase 2 – Ingestion and generation

**AI helped:** wrote the ingest endpoint (Markdown and URL), the template generator, the constraint
validator, and their tests.

**AI was wrong:**
- `turndown.remove(['img'])` did not remove images from fetched pages, because images have their own
  rule in Turndown. A unit test caught it, and it was replaced with a custom rule.
- A scripted edit broke a line that Prettier had already reformatted, which caused a syntax error.
- When a URL fetch timed out, the error message was empty ("Could not fetch the URL: "). It now falls
  back to the error code.

**What I did:** I checked the generated variants by hand and found two more bugs:
- Sentences were split on dots inside file names like `routes.rb`.
- Nested bold and italic text left stray underscores.

Both were fixed and covered by tests.

## Phase 3 – Review workflow

**AI helped:** wrote the approve, reject, edit and schedule endpoints, the slot repository, and the
review tests.

**AI was wrong:** I asked for an audit of Phases 1–3 against the assignment and the spec. It found
places where the earlier code did not match the spec:
- Sending the same post twice returned 200. The spec says 409 with the existing post id.
- URL fetch errors returned 502, 504 or 400. The spec says 422.
- Generating variants again returned 200. The spec says 409 unless `?regenerate=true`.
- The posts route called the database layer directly, skipping the service layer.

All four were fixed, and the tests were updated.

**What I did:** while collecting proof for EVIDENCE.md, the first test run failed with 22 errors. The
cause was that Postgres was not running, not a code bug. After starting it, all 86 tests passed.


## Phase 4 – Adapters and idempotent publish

**AI helped:** in writing and fixing the Discord, Telegram and two mock adapters, the adapter registry, the publish processor (claim, approval re-check, attempt journal, send, record), the history and preview endpoints, and the tests.

**AI was wrong:**
- One test set a variant back to `draft` with a direct SQL update but did not clear the reviewer   fields, so the database rejected it with a check constraint error. The test was fixed; the constraint was right.

**What I did:** Telegram's BotFather would not let me create a bot, so I chose Discord as the real
platform, which the assignment allows. I also had to decide what happens when the worker stops
right after sending to Discord, before the result is saved. Discord cannot tell us if the message
went out. I chose to mark the slot `uncertain` and resolve it by hand, so it never posts twice.

## Phase 5 – Scheduling, history and hardening

**AI helped:** in writing the reconciler (cancel unapproved, lease recovery, lookup for mock adapters, re-enqueue due slots), the BullMQ wake-up job on schedule, the calendar, cancel and resolve endpoints, the crash demo that kills real worker processes, the calendar and history pages, the secrets scan test, and the tests for every crash point. It also found a gap in the spec's job id `{slotId}_{attemptCount}`: a retry job that fires a few milliseconds before `next_attempt_at` would find nothing to claim and use up its id, leaving the slot stuck. The worker now checks the slot first and moves an early job back to delayed.

**AI was wrong:**
- The Phase 4 tests left slots behind in the local database, including five `discord` slots in `retry_wait`. They were harmless while nothing retried them, but the new reconciler would have retried them against the real webhook. The test files now cancel their own pending slots, and the leftovers were cancelled.

**What I did:**
I tested the whole flow in the browser: added a post, generated variants, approved four of them and scheduled them. All four were published once: one real Discord message and three mock previews.
- BotFather still refused to create a bot, so I decided to use a mock Telegram adapter and keep Discord as the only real platform.
- I noticed that regenerating drafts returns the same text, because the templates are fixed. I left this as a later improvement (an optional AI model).

## Optional feature – AI text with Gemini

**AI helped:** in writing the Gemini client, the prompt, the check that every number is in the source post, the template fallback, and the tests.

**AI was wrong:**
- The first prompt let Gemini write "last year" and "earlier this year" for something the post dates to
  2025. The prompt now tells it to keep dates as written.
- When the free limit was reached, regenerating replaced a good AI draft with template text. It now
  keeps the AI draft.
- The number check read only digits, so "fifteen minutes" was never checked. It now reads number words too.
- LinkedIn text came out as one block. Gemini now returns a list of paragraphs, which the code joins.

**What I did:** I chose Gemini 3.5 Flash Lite, and decided that AI must stay fully optional: with no API key, the app works exactly as before.
