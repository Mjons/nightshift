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
- **Effect on the trust table:** Shadow = `dontAsk` + allowlist. `canUseTool` is not passed because it would never be reached. (Superseded for Co-pilot and up by decision 23: every rung keeps `dontAsk`, and outward actions are requests the server performs.)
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

### 11. API keys and plan limits (updated for the rule added 2026-11-28)
- **Rule (AGENTS.md):** if the plan login hits its limit, stop and ask. Never switch to an API key on your own.
- **How the app does it:**
  - Claude Code never receives `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_USE_*` from Nightshift's environment.
  - If Claude Code still reports an API key as its credential (for example a Console login on the machine), the run is stopped before the first model request and the queue asks in Needs You (`api_key_refused`).
  - A plan limit (`plan_limit`, `rate_limit`) or the account sliding into paid extra usage stops the queue the same way. Tasks stay queued. Retry resumes them.
  - `npm run doctor` fails if `ANTHROPIC_API_KEY` is set, and its test call follows the same refusal.
- **The only switch:** `auth.mode: "api_key"` (and `auth.allow_overage`) in `config/nightshift.config.json`, set by Michael.
- **Not verified on a real login:** whether a plan login reports `oauth` or `none` as its credential source. Both are treated as "not a key".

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

### 16. The `StructuredOutput` tool
- **What:** The SDK returns a structured answer by having the model call an internal tool named `StructuredOutput`. The gate allows exactly that name at both rungs, so Chief has "no tools except handing back its answer".

### 17. The agent never sees an applicant's email address
- **What:** `get_applicant` and `list_applicants` leave `email` out.
- **Why:** The agent has no use for it, and it cannot contact anyone.

### 18. The gate is stricter than the spec list
- **What:** Red-line matching also catches accept, reject, approve, contact, publish, push, fetch, http, shell, exec, sql and similar words in a tool name. Files that look like secrets (`.env`, keys, credentials) are denied even inside the readable folder.
- **Watch:** a folder-wide Grep can still surface text from such files. Check this before pointing the agent at the real High Signal folder.

### 19. Server choices the spec left open
- A spend cap hit while Chief drafts a brief fails that draft and asks in Needs You. Retry redraws it.
- Chat failures are posted as a notice in the thread.
- A page must carry the applicant id of its own task, or it is refused.
- On startup, tasks left running go back to queued, and blocked tasks resume if today's cap allows.
- The server checks the Host header as well as binding to 127.0.0.1.
- Login allows 5 tries a minute.

### 20. Worktrees: what happened on the first build
- **Rule (AGENTS.md):** one git worktree and branch per worker agent, never two agents in one checkout.
- **What happened:** the rule arrived after the four Phase 0 workers had started in one folder, each on its own files. They were allowed to finish. Their work is in four separate commits. Every agent after that (starting with the reviewer) ran in its own worktree and branch.

### 21. Review before showing
- **Rule (AGENTS.md):** a reviewer on a different model than the author runs the app and walks the "done when" test.
- **Phase 0:** authors were Opus 5.5 workers and the Fable 5.2 lead. The reviewer was Sonnet 5.5, in its own worktree on branch `review/phase0`.
- **Round 1: FAIL.** `npm start` printed a URL and exited without listening (the start script imported the server but never started it). Fixed, along with the Confirm brief button sitting below the fold, a red "not shown" badge that read like a verdict, and send-back copy that promised a redraft.
- **Round 2: PASS** through the real start script, from a clean copy.
- **Limit:** there was no Claude login in the build workspace, so both rounds used simulated agent runs. The first live agent run happens on Laptop Beast. Also unverified there: `npm install`, the doctor's test call, and Windows 11 itself.
- **Sending a draft back** records the note and resets the streak. It does not trigger a redraft in Phase 0.

## Phase 1, 2026-11-28

### 22. Picks for Phase 1
- **Work that feeds the week:** the sample High Signal, plus two invented applicants a day from `sample/highsignal/applicants.pool.json` (16 people, so 8 days). Swapping to real data is still two lines in `.env`.
- **Where the week runs:** Laptop Beast for now. It has to be awake for the offline afternoon.
- **Lead model:** the lead moved from Fable 5.2 to Opus 5.5 at the start of Phase 1. Workers stay Opus 5.5 and the reviewer stays Sonnet 5.5, so the reviewer is still on a different model than every author.

### 23. Co-pilot without handing agents a credential
- **Handoff said:** Co-pilot = `default` permission mode, `canUseTool` posts each call to Needs You.
- **Built instead:** every rung keeps `dontAsk` + allowlist + the `PreToolUse` hook. From Co-pilot up, an agent gets one extra tool that only *requests* an action (`request_mark_reviewed`). The server stores the request, waits for the owner when the rung says so, and performs it with the Keyring grant.
- **Why:** an agent process never holds a credential or writes anything, at any rung. A paused SDK process would also have to stay alive for hours while the owner is away. The SDK's `defer` hook decision was not needed.

### 24. The first outward action: mark an applicant reviewed
- **What:** `update applicant set status = 'reviewed' where id = $1 and status = 'new'`, through a database role that can see `id` and `status` and change `status`, nothing else (`highsignal_status_writer`, created by `scripts/upgrade.js`).
- **Why this one:** it is real, reversible by hand and touches no person. It is not accepting, rejecting or contacting anyone.

### 25. Fake clock
- **What:** `server/clock.js` is the only clock for days, offers, bosses and spend. `NIGHTSHIFT_DEV_CLOCK=1` turns on `POST /api/dev/clock` and a small DEV CLOCK control in the header. Off by default.
- **Why:** the reviewer and tests run the seven-day path in minutes.

### 26. Event timestamps come from the clock
- **What:** `logEvent` stamps `ts` from `clock.now()` instead of the database default. With the dev clock off the two are the same.

### 27. Upgrades on start
- **What:** `npm start` now runs `scripts/upgrade.js` after migrating. It adds `KEYRING_KEY` and `SAMPLE_STATUS_URL` to an existing `.env` and creates the status-only role. Existing data is kept. The Phase 0 applicant brief becomes a standing brief.

### 28. No offers on day 1
- **What:** `limits.first_offer_day: 2` in the Founder file. Day 1 is the Phase 0 sitting, which already unlocked briefs and Needs You. Without it, finishing Phase 0 would trigger the Roster offer in the same sitting.

### 29. Offers that go stale are withdrawn
- A promotion offer is withdrawn if the agent's rung moved since it was made. A Keyring offer is withdrawn once nothing is blocked on that access. Otherwise a stale offer would block every later offer.
- Keyring offers are keyed per grant generation, so an expired or revoked grant can be asked for again.

### 30. How actions fail closed (Worker 2b)
- A request at Shadow is dropped and logged as `tool.denied`. A request that does not fit its task (unknown action, wrong type, another applicant) is stored and failed at once. At most 5 requests per run.
- An action runs only if the owner approved it, or the task ran at Solo or Silent unsampled and the agent is still at one of those rungs. A demotion while waiting fails it.
- The grant must match the agent, action and task type exactly. A grant that will not decrypt, a refused login or any database error fails the action, with a plain sentence, never the raw database message. Revoked and expired grants have their ciphertext wiped.

### 31. Load Map and daily question (Worker 2a)
- The daily question is skipped on a day Chief already asked anything, and not repeated while the last one is unanswered.
- Hand-off waits (409) while another brief is drafting or in draft. An item with no type goes to `general`. A new type starts at Shadow.
- A new specialist takes over queued and blocked tasks of its type and open briefs of that type. A name that clashes with any agent, Chief included, is refused.

### 32. Guide engine details (Worker 1)
- `{count}` in the Scoreboard line is all tasks finished so far: seven active days can stretch past a calendar week.
- The boss window only counts owner events after the start; signing in or out does not break it. Ending early still writes a report.
- `GET /api/score` and the Keyring routes answer 403 `locked` until their module is unlocked.

### 33. Agents (Worker 3)
- The playbook is chosen by purpose, so the answer format always matches. A failed run never carries actions. At Shadow the action tool does not exist at all.
- Text from the owner, lessons and Load Map items has `<` and `>` swapped for look-alikes so it cannot close the tags that mark it as data.

### 34. From the Phase 1 review
- The Scoreboard offer counts the same 7-day window as the Scoreboard panel.
- The boss report's "waited for you" lists everything still open in Needs You at the end, including items that were open when the owner left.
- The sample feed starts on day 2. Day 1 keeps its six applicants.
- A demotion posts one line from Chief saying why, and how to earn the rung back.
- An agent appears on the map once it has produced any result.
- The Scoreboard offer's number is taken when the offer is made and says "so far", because work keeps finishing while the offer waits.

## Phase 1.1: your company, not High Signal (2026-11-28)

### 35. Setup names the company; High Signal is a template
- **Why:** set up for a kids' basketball club, everything was bent back into High Signal applicant review.
- **What:** setup asks for the company name, a one-line description, a template (`blank` by default, or the High Signal sample), the folder agents may read, red lines and web search. A blank company's first answer becomes a general brief for the Drafter. The Applicant Reader, sample feed, standing applicant brief and "mark reviewed" exist only in the High Signal template.
- **Defaults:** web search off, three generic red lines (no sending, no contacting, no paying or deleting), the folder is Nightshift's own `workspace/`. Setup offers two more lines for work with children.
- **Folder rules:** absolute, exists, not a drive root, not the home folder itself, not the Nightshift folder or anything inside it except `workspace/`.
- **Older installs** become the High Signal template and keep their data.

### 36. Server details (C1 server worker)
- Template checks sit inside the feed, the standing poll and the action code, and read the template fresh from the database.
- A Chief job with no template is read as High Signal so older callers behave as before. The server always sends `template`, `company_description` and `web_search`.
- High Signal setup keeps the sample's red lines and adds the owner's. A blank company with an empty list gets the defaults. Editing the list down to nothing is refused.
- In a blank company, applicant review is not offered to Chief as a task type; a stray applicant task fails with a plain message. A retired agent is refused before any run is logged.

## Phase 1.2: Claude connection in the app (2026-11-28)

### 37. The connection is visible and checkable
- A header chip shows Claude's state (connected, not connected, test mode, blocked). The Claude panel checks the connection, opens Claude Code's sign-in window on Windows (or shows the command to run), and switches test mode.
- **Light check** (on start and after "Check again"): asks Claude Code which account it is signed in to, without a model request, so it costs nothing. Claude Code sends no init message before a prompt, so the account info is read directly.
- **Full check** (the "Check connection" button and `npm run doctor`): one tiny Haiku call, counted toward the spend cap. Skipped when the account already shows a key or no sign-in.
- Agents do not start while Claude is "not connected" or "blocked" and test mode is off; the queue stops and asks, as before. An unclear answer is "unknown" and does not block.
- Test mode is a switch in the app, unless `NIGHTSHIFT_SIMULATE=1` is in `.env`, which locks it on.
- Nightshift never sees the password or the sign-in token.

### 38. Security fix found during this work
- Agent processes and Claude Code were receiving `KEYRING_KEY` and `SAMPLE_STATUS_URL` in their environment. Both are now removed, along with the database URLs and session secret.

### 39. Review fixes for the Claude connection
- **Try again works after signing in.** A stored "not connected" or "blocked" is re-checked (free light check, at most every 15 seconds) before a run is refused. Before, Try again kept failing on the old status until the owner pressed Check again. Pressing Try again clears the 15-second wait, so a press right after signing in always re-checks.
- **Real runs update the chip.** A run that fails to sign in marks Claude "not connected"; a run that works marks it "connected".
- `ANTHROPIC_BASE_URL` is no longer passed to Claude Code, so it cannot be pointed at another server past the plan login.

## Phase 1.3: Companies (2026-11-28)

### 40. Several companies, switched from the profile picture menu
- The owner signs in once (`owner_account`, the one table above companies). The session holds the current company; every per-company table and route is unchanged.
- The profile picture menu (top right) lists companies with their Needs You counts, switches, makes a new company (the setup form) and opens Manage companies (rename, archive, restore). Sign out moved there.
- A new company is created exactly as a fresh install has it after setup for its template.
- Only one High Signal company: they would share the one sample database.
- Archiving hides a company and stops new work in it. Nothing is deleted (the log is append-only).
- Every active company keeps running in the background; switching only changes what the owner sees.

### 41. Spend across companies
- Each company keeps its $10/day cap. All companies together have a $10/day total (`spend.total_daily_cap_usd`). Checks run agent, then company, then total.
- Raising a company's cap also lifts the total by the same amount, so a one-company install is not stuck behind the total after a raise.
- Raising the total in one company resolves the total-cap items in every other company and restarts their queues; the total is raised once.
- Archived companies' spend still counts toward today's total.

### 42. Claude connection and test mode
- The Claude sign-in is per computer: a check or a run outcome updates every active company, and one check runs at a time. The start-up check runs once.
- Test mode stays per company. A new company starts with it off (unless `.env` locks it on).

### 43. Smaller choices
- The avatar's dot refreshes on any event in the current company, when the tab regains focus and when the menu opens. Other companies' events do not reach this company's live stream.
- Archive and restore of a company already in that state succeed and do nothing.
- Raising the total also resolves archived companies' total-cap items; their work waits until they are restored.
- The sign-in page names the last company ("Hoops Club. Welcome back."). Nightshift runs only on the owner's own computer, so the name is not private there.
- Review polish: the profile menu scrolls when there are many companies; an archived High Signal points to Restore; "too many companies" points to Manage companies; the second spend line reads "All companies".
