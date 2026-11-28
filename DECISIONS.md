# Decisions

Choices the handoff file did not cover, or where the build departs from it. Newest at the bottom. Each one says what, why, and how to undo it.

## Phase 0, 2026-11-28

### 1. Sample project instead of the real High Signal code
- **What:** The High Signal code and applications database are not on Laptop Beast. Michael said to use a fresh sample. `sample/highsignal/` holds the three entry rules and six invented applicants. They live in their own database, `highsignal_sample`, read through a SELECT-only role.
- **Why:** Keeps the day-one task (application review prep) and the red line intact, with no real applicant data on a laptop.
- **Undo:** Point `SAMPLE_PROJECT_DIR` and `SAMPLE_DATABASE_URL` in `.env` at the real folder and a read-only login. The real source needs an `applicant` table or view shaped like `sample/highsignal/schema.sql`.
- **Still open:** where real High Signal applications land today (table, inbox or form tool). Not found. Leads: `mascot/intakes/luck-dna-*.json` (member intakes, not applications), `docs/ELEVENLABS_INTAKE_HANDOFF.md`, and the card captured at application.

### 2. Nightshift runs its own Postgres cluster
- **What:** `npm start` creates a data folder (`.pgdata`) inside the project using the installed Postgres binaries, on port 5433 (next free port if busy), with generated passwords written to `.env`.
- **Why:** The laptop has PostgreSQL 17 but nobody had the superuser password to hand. This also keeps Nightshift from touching any existing database.
- **Undo:** Put your own `DATABASE_URL`, `ADMIN_DATABASE_URL` and `SAMPLE_DATABASE_URL` in `.env` before first start and delete `.pgdata`.

### 3. Shadow rung uses `dontAsk` plus an allowlist, not `plan` mode
- **What:** At Shadow the agent gets `permissionMode: 'dontAsk'`, a fixed tool list (Read, Glob, Grep, WebSearch, two read-only database tools), deny rules for Bash, Write, Edit, NotebookEdit, WebFetch, Agent and Task, and a `PreToolUse` hook that checks every call. The draft is the agent's final structured answer, which the server stores in Needs You. There is no write tool at Shadow.
- **Why:** `plan` mode makes the agent produce a plan and ask to leave plan mode. We want a finished page. Anthropic's permissions docs recommend the allowlist plus `dontAsk` pairing for locked-down agents: anything off the list is refused without a prompt. The red lines still sit in the `PreToolUse` hook, which runs before every other permission step.
- **Effect on the trust table:** Shadow = `dontAsk` + allowlist. Co-pilot stays as the handoff says (`default` mode, `canUseTool` posts to Needs You). `canUseTool` is not passed at Shadow because it would never be reached.
- **Undo:** `server/agents/rungs.js`.

### 4. WebFetch is denied at Shadow
- **What:** WebSearch is allowed (capped per run in config). WebFetch is on the deny list.
- **Why:** The handoff grants web search. A fetch can carry data out in a URL, which breaks "nothing is sent anywhere".
- **Watch:** a web search on a real applicant's name sends that name to a search provider. Fine for invented people. Decide before real data goes in (`applicant_review.web_search` in config turns it off).

### 5. No recommendation on an applicant page
- **What:** A page lists each entry rule as `shown`, `not_shown` or `unclear` with evidence. It has no accept or reject field, no score, no ranking. The server strips such fields if an agent adds them.
- **Why:** The red line, and High Signal's own "no scores or rankings" rule.

### 6. "Approve page" approves the draft, not the applicant
- **What:** Needs You actions are Approve page, Edit, Send back. They feed the trust streak (`result.approved_untouched`). Nothing is sent to anyone and the sample database is never written.

### 7. One task per applicant, one run per task
- **What:** Confirming the brief creates one task per new applicant. The worker runs them one at a time, each in its own process, each logged with tokens and cost.
- **Why:** Drafts appear in the inbox as they finish, the spend cap is checked between runs, and one bad run does not sink the batch.

### 8. When a brief counts as completed
- **What:** `brief.completed` is logged when the agent has finished every task for the brief (delivered, failed or reviewed), not when the owner has reviewed them all.
- **Why:** "Handed off and returned in one sitting." The Load Map trigger in Phase 1 reads this event.

### 9. A `needs_you` table
- **What:** The inbox has its own table (draft reviews, spend cap asks, agent errors). The handoff's record list did not name one.

### 10. Spend on the plan login
- **What:** Every run logs the SDK's cost estimate. Caps: $10 a day for the company, $5 per agent, $1.50 per run, all in `config/nightshift.config.json`. At a cap the queue stops and asks in Needs You.
- **Why it matters on the plan login:** since June 15, 2026 Agent SDK usage on a subscription draws from a monthly Agent SDK credit that is separate from interactive limits. No extra cash, but not unlimited. The logged dollar figure is an API-price estimate, not a bill.

### 11. `ANTHROPIC_API_KEY`
- **What:** `npm run doctor` fails if the variable is set (override: `NIGHTSHIFT_ALLOW_API_KEY=1`). `npm start` warns loudly, and the app shows a warning while a key is in use. Each run logs which credential the SDK used.
- **Why:** Phase 0 runs on the Claude plan login. A stray key would silently bill the API.

### 12. Chief when the answer is not about applications
- **What:** Phase 0 can run exactly one task type. If the owner's answer to the first question is about something else, Chief says so plainly, keeps the answer in the log for the Load Map, and drafts the application review brief.

### 13. Simulate mode
- **What:** `NIGHTSHIFT_SIMULATE=1` fakes agent runs so the app can be tested without a Claude login. Results are marked `simulated`, cost nothing, and the UI shows a SIMULATED banner the whole time. Off by default.

### 14. Agent text is rendered as plain text
- **What:** No markdown or HTML rendering of anything an agent writes. Application text is treated as untrusted data in the agent's instructions.
- **Why:** An application can contain text aimed at the agent or at the reviewer's browser.

### 15. Server listens on 127.0.0.1 only
- **What:** Not reachable from the network. One owner, password login, session cookie, a custom header on every write.
- **Changes in Phase 2** when the team joins and it moves to a hosted server.
