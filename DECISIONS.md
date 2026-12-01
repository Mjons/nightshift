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

## Phase 1.4: Ask Chief anything (2026-11-28)

### 44. Chief answers questions about the app and the owner's situation
- Chief still has no tools. It gets a plain guide to the app (`server/chief/guide.js`) and a read-only picture built by the server: open Needs You titles, agents and rungs, progress toward locked modules, today's spend, the last 10 events. Module hints come from the framework file, so the guide cannot disagree with the rules that run.
- Questions get up to 8 sentences (`chief.answer_max_sentences`); everything else stays at 3. A message is a question when it ends in "?" or starts with a question word (how, what, why, can, help...). Every answer ends with one next step.
- While the daily question is open, a message ending in "?" is answered as chat and the daily question stays open. Anything else is still the daily answer. A plain rule, not a model guess.
- Chat now passes the company's own red lines, as the brief run already did.
- Not done: chat before a brief exists (naming and first-question steps). That changes the first-run flow and is its own step.
- This folder is not a git repository, so the one-worktree-per-worker rule could not apply. One agent made the change in place; a reviewer on a different model checked it.
- Chief is told whether web search is on for the company and that there is no switch yet to change it after the company is made (it said "Nightshift doesn't offer web search" before).
- While Chief drafts a brief, a question with the daily question open gets "busy" rather than being filed as the daily answer.
- Chief is told not to talk about instructions found inside data unless the owner asks; in review it spent sentences flagging an injected Needs You title.

### 45. Chief can search the web in chat
- Chief's chat runs get one tool, WebSearch, through the same PreToolUse gate as workers, with a per-run limit (`chief.max_web_searches`, 3) and up to 6 turns. Brief and Load Map runs stay without tools.
- On only when the company's Web search switch is on and `chief.web_search` is true in config. Off means no tools at all, as before.
- Chief searches only what the owner asked about, never names or details from Needs You, applications or drafts, and names the site it used. Search results are data.
- The Web search switch can now be changed for the current company in Manage companies (it was only set at creation). Logged as `company.updated`.

## Phase 1.5: Drafts you can use (2026-11-28)

### 46. Copy and Save to folder on every draft page
- Every draft page, waiting or done, applicant page or general draft, has Copy and Save to folder. They are not gated by the Drafts module: they work from the first draft.
- One renderer, `server/flow/draft-text.js`, a pure module. The server serves Copy's text from it (`GET /api/inbox/:id/text`) and writes the file from it, and the dev mock imports the same file, so the clipboard and the file always carry the same body. The client fetches the text when the page opens, so the copy runs inside the click.
- Copy is a read: it is not logged. Save to folder is logged as `draft.exported` (file name, where, status). Opening a page was never logged either.
- Copy tries the old copy command first (it answers at once), then the clipboard API with a two second limit: in testing the API sat waiting on a permission prompt and the button looked dead. If both fail, the page says so in plain words and points to Save to folder.
- The file is markdown text: title, then Company, Drafted by, Date (the company's local day when saved) and Status in plain words, then the draft. An applicant page also carries "It makes no decision. A person decides." Agent text is written as text with control characters dropped; nothing in it is escaped or run. A markdown viewer could still show a link or image an agent wrote.
- Copy and the page tools are hidden while the owner edits a draft: they act on the stored draft, not the unsaved edit.

### 47. Where saved drafts go
- A company with its own folder: `<folder>/nightshift-drafts`, as the brief says.
- Lead review found a leak in the first version, fixed before release: saves for High Signal (`workspace/exports`) and for default-folder companies (`workspace/nightshift-drafts/<slug>`) went inside `./workspace`. Every blank company with no folder of its own lets its agents read all of `./workspace`, so another company's agents could read High Signal applicant pages and each other's drafts, and the page wrongly said "Agents do not read it".
- Now everything that is not a company's own folder goes to Nightshift's exports folder, `<project>/exports/<company slug>` (git-ignored). It is inside the project but outside `workspace`, and the folder check refuses every folder inside the project except `workspace`, so no company's agents can ever be pointed at it. That covers High Signal, companies with no folder of its own, and any target inside the High Signal folder (a folder set to it, or a link inside it).
- A company whose own folder is inside the shared workspace (the project's `workspace` or the configured default folder) also saves to the exports folder, and the page says why: default-folder companies' agents read all of the workspace, so a save there would reach them. Its own agents then cannot read the saved draft; keeping it away from other companies matters more.
- Two companies that set the same own folder on purpose share its `nightshift-drafts`; names never collide because nothing is overwritten.
- A target is refused (409, nothing made, not even a folder) when its real path is inside the High Signal folder or inside the shared workspace. Both checks compare real paths (links followed, nearest existing parent for a folder not made yet, case-insensitive on Windows) before the folder is made and again after. The event and the response carry `reason` (`own_folder`, `highsignal`, `default`, `workspace`, `sample`).
- A company folder that no longer exists is not recreated: the save is refused with a plain message pointing to Manage companies.
- Names: the company's local day, a space, the title made safe (no characters Windows forbids, no control characters, no path separators or "..", no leading or trailing dots or spaces, reserved device names get "Draft " in front, at most 80 characters and 160 bytes, empty becomes "Draft"), then " (2)", " (3)" as needed. Exclusive create, up to 500 tries a day per title.
- Only a save into a company's own folder is readable by agents (that company's), and the page says so. Every other save says "Saved in Nightshift's own exports folder. Agents never read it." Still true and recorded: whatever the owner puts in `./workspace` by hand is read by every default-folder company's agents.
- Only `server/routes/drafts.js` calls `exportDraft`, behind the session and the X-Nightshift header. A test checks that no other server file uses it.

### 48. The Drafts list, earned
- Sixth module `drafts`, second in the framework after the Load Map, so on a day when both hold the Load Map comes first and the Drafts list the next day. It goes before Roster and Trust Ladder because four finished drafts usually come before five hand-offs of one type or five approvals in a row, and the locked outline then shows in the order the owner meets them.
- Rule: four finished drafts, counting `result.approved_untouched` and `result.approved_edited` together. A send-back does not count, nor a result shipped at Solo or Silent. The trigger engine's `when.event` now takes one kind or a list; nothing else in the engine changed.
- The list shows every Needs You draft (`draft_review`) of the company: waiting, approved, approved with edits, sent back. Results shipped without review at Solo or Silent have no draft page today, so they are not listed. Filters: All, Waiting, Approved (with edits included), Sent back, with counts. Search is over the title and the subject (applicant name or Load Map item). 50 a page, "Show more" adds 50; the server caps one request at 100.
- On screen: a Drafts link in the header next to Activity, only once unlocked, opening a drawer like Activity. Unlocking it (offer accepted or asked for in chat) opens the drawer once. A row opens the existing draft page beside the drawer, which stays open for browsing.
- Asking Chief "where are my drafts?", "show me all my drafts" or for an old draft sets `unlock_request: drafts`. The prompt says so; simulated chat and the mock use the same words.
- `test/guide-engine.test.js` makes its test companies with the Drafts list already unlocked, so its approvals keep testing the Roster and Trust Ladder offers they were written for. No assertion changed.

## Growing pieces: direction (2026-11-28)

### 49. Pieces that grow from the owner's work (proposal, not built)
- The design is in `docs/design-growing-pieces.md`. It is a proposal for a later phase; nothing in it is built.
- Michael decided: rules decide whether, when and which kind of piece is offered, and the model only labels and names in the owner's words. AGENTS.md Principle 4 now says so.
- Three shapes, never named on screen: List, Routine, Note.
- The Note is built first (offered after three send-backs or edits on one kind of work, prefilled with the owner's own notes). The List is the second slice.
- Step 2 (the Agents panel) stores "Always do this" rules per agent and per kind of work, so they can become Notes later without redoing them.
- Questions 3 to 10 in section 10 of the design are still open.

## Chief's chat and the truth about briefs (2026-11-28)

### 50. Chief's context beats Chief's own past messages
- Bug: in chat, Chief told Michael a "welcome note" brief was drafted and waiting for Confirm brief. No such brief existed. Chief saw a bare "Brief drafted (2 h ago)" event (it was the money collection brief), matched it to what Michael had just described, then read its own wrong message back as fact in every later reply.
- Chief's chat context now has a `<briefs>` block: the newest 5 briefs that are not discarded, each with its goal, its state in plain words and its age. The prompt says a brief that is not listed was not drafted recently and is not waiting or running.
- Recent events moved into an `<activity>` block, and brief and Load Map events now name what they were about (the brief's goal, the item's title). Both blocks are data, escaped like `<needs_you>`.
- Two new chat rules: Chief's earlier messages can be wrong and the context wins (say so plainly), and Chief cannot start a brief from chat, so it never says a brief exists or waits for Confirm brief unless the list shows it.
- The app guide gained "Starting new work": after the first brief, new briefs start only from a Load Map hand-off, with the real clicks (Add, Move to Hand off, Hand off). Daily answers only add Load Map items (daily.js), so the guide says so, and a locked Load Map can be asked for by name.
- Not changed: chat still cannot start a brief. Letting it would change how work is offered (Principle 4) and is Michael's call, kept for later.
- This folder is not a git repository, so the change was made in place rather than on a worker branch (AGENTS.md section 2). Michael approved the plan.

### 51. Outward actions and agent settings (proposal, not built)
- Michael wants agents to earn real actions (send, post, write) as they gain trust, set per agent. The design is in `docs/design-outward-actions.md`. Nothing in it is built.
- The owner guide (Claude Docs, "Getting started with Nightshift") now says sending is earned per agent and switched on by the owner, instead of "never".
- Michael decided: option (b), every new company starts with the red line "Never contact anyone", the owner can remove it, High Signal stays locked (AGENTS.md section 1 reworded). Mail over SMTP with an app password (nodemailer, to be confirmed when built). 10 minute hold with Undo. "On its own" needs Solo or Silent. Switches live in each agent's settings; Chief may offer one, and accepting opens the setting without flipping it.

## Phase 1.6: Agent settings (2026-11-28)

### 52. Settings open where the agent already is
- Numbered from 52: #50 and #51 were already taken when this step was built (the brief said "from 50").
- Clicking Chief's moon or name, or a row under Working for, opens that agent's settings in a drawer like Activity and Drafts. No header link and no menu. Chief's node is a button only once Chief has a name. Clicking the same agent again closes it; Escape closes it unless the rename or rule editor is open (Escape cancels that first); focus goes back to what opened it.
- Always shown: name, model, what it does, its tools right now, today's spend against its daily cap, the company's red lines, and the playbook (collapsed). Rules show once one exists; until then a quiet "Add a rule" link is the only sign of them, because the owner has to be able to write the first one somewhere. Lessons show once there is one. Rungs show only for workers and only once the Trust Ladder is open.
- Tools are built from `rungs.toolsFor` with the same web search inputs the queue and chat pass (company switch and config), so the page cannot claim a tool the run does not get. Every worker line ends with "It cannot write files, run commands, send anything or contact anyone." That is a statement of fact, not a switch: no contact switch or tool was added.
- Red lines are read only, with a pointer to where they are edited today: the brief card's Edit red lines.
- Spend shows `checkSpend` for that agent, so today's raises are included. Caps stay in config.
- Retired agents are a 404 everywhere, like an agent of another company. They are hidden on screen and never run, so there is nothing to show.
- Every write answers with the fresh settings view, so the drawer never shows a half-saved state.

### 53. Model
- `models.allowed` in config holds the three models; anything else is refused with the plain list. A model already on an agent that is not on the list (old data, tests) shows as "(not on the list)" and cannot be picked again.
- The cost note is one line, "Opus costs the most, Haiku the least", with no figures: the code has no prices to source them from.
- Changing it logs `agent.updated { fields, model: { from, to } }`; the same model again logs nothing. A run already going keeps its model.

### 54. Rename
- Reuses the Roster's `checkName` (1 to 24 characters, one line, no control characters, not another agent's name in any case), with one difference: renaming counts only active agents, so the hidden retired Applicant Reader of a blank company never blocks a name. The Roster still counts retired agents, as before.
- Chief can be renamed once named. An unnamed Chief is named in the message box as before (409 here), so the naming line and `chief.named` stay where they are.
- A rename logs only `agent.renamed`; a model change only `agent.updated`.

### 55. Your rules (stored to become Notes later)
- One `agent_rule` row per rule: agent, kind of work (null = all its work), text, where it came from (`send_back` with the task, or `owner`), who and when, and `removed_at`. Nothing is deleted; the Note in the growing-pieces design can gather these rows by agent and kind of work later.
- The cap of 10 is per agent and kind of work; "all its work" is its own group of 10. So a worker run can carry up to 20 rules.
- Text is tidied to one line (control characters dropped, runs of spaces and line breaks made one space) before the 300 character check, the same way lessons are passed.
- The same words again, any case, in the same group, are not added twice and log nothing.
- Worker runs get the all-work rules, then that kind's, after the lessons. Chief's rules are always all its work and reach its chat and brief runs, after the red lines in the system prompt. Load Map sorting (`chief_loadmap`) does not get them: the brief named chat and brief only.
- The prompt says a rule can narrow what the agent does, never widen it, that red lines and the permission checks always win, and that a rule never gives a tool or an action. The text goes through the same `<`/`>` swap as every other piece of data.

### 56. Always do this
- A switch under the send-back note, off by default. On: in the same transaction the note becomes a rule for that agent and that kind of work, and it still becomes a lesson as before.
- If the rule cannot be kept (over 300 characters, or 10 rules already), the whole send-back is refused with a plain message saying to shorten the note or turn the switch off. Keeping the review and dropping the rule quietly would break what the owner asked for. The page also warns before sending when the note is too long.
- `always: true` with any other action is a 400.

### 57. Lessons
- The owner removes a wrong lesson by its place in the list, with its text: if the two no longer agree (a new lesson landed meanwhile), it is a 409 and nothing is removed. Text alone also works.
- The list on the agent is rewritten (it is agent data, not the log); `agent.lesson_removed` carries the removed text.

### 58. Move down a rung
- Only down. The owner's move logs `trust.demoted` with `reason: 'owner'` and the owner as actor, resets the streak and the Solo sample count like any miss, and Chief says so in the thread. 409 at Shadow, 409 for Chief, 403 before the Trust Ladder is open (the rungs are not shown then either). There is no route or control up.
- Fixed on the way: an accepted promotion offer's subject never comes back, and the key was only agent, kind and rung, so an agent moved down (by a miss or by the owner) could never be offered the same rung again, though Chief's message says "Five clean ones in a row earn it back". The key now gains the number of moves down so far (`...:shadow:1`); with none it is exactly as before, so no existing offer changes.

### 59. Smaller choices
- This folder is not a git repository, so the change was made in place by one worker agent rather than on its own branch (AGENTS.md section 2).
- Activity labels: "Agent model changed: Haiku 5.5", "Standing rule added", "Standing rule removed", "Lesson removed", and "Moved down a rung to Shadow, by you". Chief's recent events use the same words.
- Chief's guide has one paragraph on agent settings, with the model names read from config.

### 60. Review fixes for agent settings
- A server restart no longer puts every agent's model back to the config default. Start-up recovery still syncs caps from config, but only fills the model when the stored one is missing or no longer on `models.allowed`. Found by the second-model review; a test now restarts after a model change.
- Renames take a per-company lock, so two quick renames cannot both take the same name. The Roster's naming has the same gap and is left as it was.
- The promotion offer key now counts moves down, so a rung lost by a miss can be offered again once earned back, as Chief already says. Agents never moved down keep the old key.

## Phase 1.7: Google connection (2026-11-29)

### 61. One connection per company, held by Nightshift only
- A company is "set up for Google" only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. With either missing, nothing Google shows, the module is never offered and the routes answer 409 with the setup doc's name.
- Every sign-in makes a new `connection` row. A live row for the same company (connected or waiting for a reconnect) is marked disconnected first, its token wiped. Rows are never deleted, so the log and the table tell the same story.
- The Drive folder id carries over to the new row when the account email is the same (any case), so a weekly reconnect never makes a second "Nightshift drafts" folder.
- When a reconnect replaces a different Google account, the old account's token is revoked at Google. With the same account it is not: Google can cancel the whole grant for the app on a revoke, which would kill the token just issued.
- Access tokens live only in the server's memory. A restart costs one refresh.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` were added to the variables kept out of agent processes (`runner.js` `PARENT_ONLY_ENV`, `worker.js` `SDK_ENV_DROP`). `rungs.js` and `gate.js` did not change.

### 62. The sign-in
- The state is 32 random bytes. The server stores only its sha256, with the PKCE verifier encrypted (`encryptSecret`), bound to the company and member that pressed Connect, in `oauth_state`, for 10 minutes of real time (not the dev clock: Google's side runs on real time).
- The session cookie is SameSite=Strict, so it does not come back on Google's redirect. The callback finds the flow by its state alone. It claims the state first, in its own transaction, so a state is spent even when the rest fails. Then it checks: not expired, Google did not report an error, the company still exists, is not archived and is not High Signal, and the member is still its owner. Then the code exchange, then a 303 to `/?google=<reason>` with `Referrer-Policy: no-referrer`. The browser's next fetches from the app are same-site, so the normal session takes over.
- The account email comes from the OpenID userinfo endpoint over TLS with the new access token. The id_token is not read, so there is no signature or claim to check.
- Google lets the owner untick a box on the consent screen. Without both Gmail compose and Drive file, nothing is connected, the token is revoked, and the page says to connect again with both ticked.
- Starting a sign-in is not logged (nothing has happened yet). A sign-in that comes back with a valid state but does not finish logs `connection.failed { provider, reason }`. This event was not in the brief; it keeps "every action by a person is logged" true for a denied or expired sign-in.
- Nightshift must be opened at http://127.0.0.1:4747, not localhost: Google returns to 127.0.0.1, and the session cookie belongs to the host it was set on. The setup doc says so.

### 63. Tokens going bad
- A token is refreshed a minute before Google's expiry, and once more on a 401 from Gmail or Drive.
- A 400 or 401 from the token endpoint on refresh (revoked, or expired after about 7 days while the OAuth app is in testing mode) marks the connection `needs_reconnect`, wipes the token and logs `connection.needs_reconnect` (actor system). A network failure or a 5xx is a plain 502 and changes nothing.
- A 403 from Gmail or Drive says to check that both APIs are on in the Google Cloud project. Google's own error text is never passed to the browser or the log.

### 64. Put in Gmail drafts
- The body is only the draft itself (`renderEmailBody` in `draft-text.js`, the one place a draft becomes text): a general draft's `draft` field as plain text. No title line (the title is the subject), no summary, assumptions, questions or sources: those are notes for the owner, not for the reader of the email. Lead review changed this from the first version, which used the full Copy text. There is no From header: Gmail fills in the connected account.
- To: plain addresses only (no display names, quotes or brackets), at most 10, repeats dropped (any case), empty allowed. CR, LF and every control character are taken out of every header value, and a To with any control character is refused outright.
- The event carries the number of recipients, not the addresses: they are other people's personal data and the log is append-only.
- The link is `https://mail.google.com/mail/?authuser=<URL-encoded account email>#drafts`, so the connected account's drafts open even with several Google accounts signed in to the browser (`mail/u/0` opened whichever was first; changed in lead review).

### 65. Save to Drive
- The doc keeps the full Save to folder text (title, Company, Drafted by, Date, Status, the draft, assumptions, questions, sources): it is a document for the owner. It goes up as simple HTML (`renderDraftHtml` in `draft-text.js`) and Google converts it to a Doc, so it reads with real headings and lists instead of "#" and "-" markers. Chosen over stripping the markers from plain text because the structure survives. The HTML is made from the same file text line by line, so the words never drift from Save to folder; every piece of text is escaped, so nothing an agent wrote becomes markup. Named "<company's day> <title>".
- Every save checks the remembered folder (`GET files/:id?fields=id,trashed`). Gone or in the bin means a new folder, remembered. That is one extra call per save, and it keeps docs from landing in the bin.
- Two quick presses share one folder make (an in-process lock per connection).
- `webViewLink` is used only when it is a Google https address; otherwise the plain doc address is built from the id. The client opens links only to google.com addresses.

### 66. Copy is now logged
- DECISIONS #46 said Copy is a read and not logged. Gmail and Drive count copies, and a copy is a person's action, so the client now calls `POST /api/inbox/:id/copied` after the text reached the clipboard. The GET stays unlogged because the page fetches the text when it opens, before any click. A failed log call never fails the copy.

### 67. The seventh piece
- `google` is last in the framework, so every earlier piece keeps its place and order. On a day when another piece also holds, that one comes first.
- Whether a module can exist at all for a company is one rule, `moduleAvailable` in `server/guide/offers.js`, used by the offer loop, unlock on request, the next locked piece and Chief's framework hints. It sits there rather than in `effects.js`, so tests that swap the effects can never make Google offerable by accident.
- High Signal never gets the piece: no offer, no outline, no unlock on request, `State.google` null, and both buttons refused on the server (403 `highsignal`). An applicant-page result in any company is refused too (403 `applicant_page`).
- Asking Chief for it without the setup unlocks nothing, and the server adds one fixed sentence naming `docs/google-setup.md` unless the reply already names it. In High Signal the fixed sentence says the sample never connects. Rules lead; the model's words do not decide.
- Chief's guide for a blank company never names applicants or High Signal (existing tests require it); the High Signal guide says it never connects. The chat context carries whether Google is set up and connected, never the email.

### 68. Where the controls are
- Accepting the offer answers it, then goes straight to Google's sign-in. If the sign-in cannot start, the card keeps a Connect Google button and points to the header.
- Asking Chief unlocks the piece but does not leave the page (the owner would lose Chief's answer mid-read). Connect Google then shows in the line under the company name.
- That line shows "Google: <email>" when connected, Reconnect Google when Google asked again, and Connect Google once unlocked and never connected. After the owner disconnects on purpose it shows nothing, to not nag; Connect stays in Manage companies.
- Manage companies shows the Google row for the current company once the piece is unlocked or a connection existed before. Disconnect asks in the page first.
- On the draft page, Save to Drive sits on its own row above the To field, so To clearly belongs to Gmail. Waiting for a reconnect, the page shows one plain line and Reconnect Google instead of the buttons.

### 69. Smaller choices
- The brief said this folder is not a git repository and not to add git. It is one by now (a snapshot commit, "Gmail and Drive in progress", landed while this was being built). As told, this worker made no commit and no branch: one worker agent made the change in place (AGENTS.md section 2 asks for a worktree per worker).
- The doctor reports only "set" or "not set" for the two Google values, and warns when only one is set.
- Subjects are folded into RFC 2047 encoded words of at most 39 bytes, so even the first line stays under 78 characters.
- `test/helpers/testdb.js` blanks `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, so tests never pick up the owner's real Google client from `.env`. Without that, the Drafts tests failed once the values were set (a Google offer took the day's one offer). `test/google.test.js` sets its own fake client.
- The dev mock has `MOCK_GOOGLE=off|offer|on|connected|reconnect` and a fake Google consent page. Its callback, like the server's, needs no sign-in.

### 70. Review fixes for the Google connection
- Only `invalid_grant` on a refresh wipes the stored sign-in and asks for a reconnect. Any other refusal (a bad request, a changed client secret) keeps the connection and says Google could not be reached, so fixing the setup does not cost a reconnect.
- After Disconnect, the header offers Connect Google again (it only did before the first connect).
- When a different Google account replaces the connected one, `connection.connected` carries `replaced_email`.
- The sign-in callback answers with `Cache-Control: no-store`.
- Left as found by the review: the no-send test is a text scan, so it guards against an obvious send call, not a hidden one; there is no send path today. An access token fetched while a disconnect runs can stay in memory unused until the server restarts.

## Phase 1.8: Starters (2026-11-29)

### 71. Git is back, with a worktree per agent
- The folder had no git since it moved to Laptop Beast. Michael said to set it up. The old history came from `nightshift-history.bundle` (58 commits, up to Phase 1.3). One snapshot commit on `main` holds everything built in the folder since: Phases 1.4 to 1.6, and the Gmail and Drive work as it stood, still in progress. A second commit holds that work finished (decisions 61 to 69).
- `origin` is Michael's GitHub repository. Nothing is pushed until he says so.
- Worktrees live in `C:\projects\nightshift-worktrees\<name>`, outside the project. Each has its own packages (`npm ci`) and its own Postgres cluster (`npm run setup` takes the next free port), so a worker's migrations and test data never touch the main folder's database.
- `.vscode/` stays out of git.
- **Undo:** delete the `.git` folder. No working file was changed.

### 72. Starters: premade pieces for common kinds of work
- **Michael's direction:** Nightshift is custom and modular: you get what you need when you need it. Most owners need the same few things, so those are premade, called on when needed and changed to fit.
- **What:** a catalog of starters in `config/starters`, one JSON file each. A starter is a kind of work (chasing money, a weekly update) plus the List, Routine or Note that fits it, starting points for the brief, and Chief's line for the offer. It sits on top of the three shapes in `docs/design-growing-pieces.md` and fixes that design's weak spot, a grown List that starts with the generic columns Who, Done, Note.
- **Called "starter" in code** because "template" already means the company type (blank or High Signal). The owner never sees either word.
- **Never a menu.** The catalog is not shown or browsed (Principle 2). A starter shows up when the log earns it, or when the owner asks Chief.
- **Rules pick, the model labels** (Principle 4). The model labels the owner's work with a kind. A plain lookup from that kind to its starter decides what is offered.
- **Copied, then the owner's.** Saying yes copies the starter into the company. Changing a starter file later never changes a piece someone already has; the file's `version` is recorded for that reason.
- **A starter never carries a tool, an action, a switch or anything that runs.** The loader refuses every field it does not know, links, markup, formulas and any column kind beyond text, yes or no, date, number and pick one. A bad file stops the server at start with the file and field named.
- **The first 14:** money owed, bills to pay, quotes, customer replies, lead follow-ups, complaints and reviews, regular update, social posts, hiring prep, welcome tasks, rota, meeting follow-ups, supplier orders, deadlines. Money owed, regular update and lead follow-ups carry all three shapes. The hiring list is owner only: no agent reads it.
- **This list is a guess** at what most owners need. `loadmap.item_added` now records which starter the work matched, so the log will show which ones fit and which never come up.
- **Built:** step 1 (the catalog and its loader) and step 2 (kinds of work use it, decision 73). **Not built:** the Note, the List, asking for a piece, the Routine. Nothing on screen changes yet.

### 73. How kinds of work use the catalog
- Chief's Load Map run is given the catalog's kinds of work that the company does not already have. The order of use is: a kind the company already has, then a catalog kind, then a new key. The company's own history comes first so its counts never split.
- A key from the catalog always gets a fixed label, whatever wording the model sent back: the company's own label for that kind when it already has one, else the catalog's. So a Load Map item and its kind of work never disagree.
- `task_type` records `starter_key` and `starter_version` (migration 010). A kind made before the catalog under the same key keeps the label the company knows and is linked the next time it is used.
- No two starters may share a word, so test mode's matching has one answer and whoever writes a starter has to pick words that tell it apart.
- Words are phrases that only mean that work ("unpaid", "order stock", "new lead"), not single common words. The review found "fees", "stock", "lead", "schedule", "meeting", "bid", "estimate", "delivery", "shift", "rent", "bill" and "hiring" pulled ordinary work into a starter ("Paid the referee fees" became a payment reminder). A test keeps those examples out.
- Test mode matches the owner's words against the starters' words (whole words, longest match wins). Real runs are labelled by the model, which reads the same words as hints.
- **Gaps, left as they are:** an item the owner types into the Load Map by hand has no kind, so it goes to general drafting and counts toward no starter. The same holds for the day-one answer. A company that already has its own key for the same work (say `fee_reminder`) keeps counting under it and is not linked to a starter.
- **Review (Sonnet 5.5, its own worktree):** PASS on both steps, in test mode. Fixed from it: the broad words above, the label rule above, and the link check, which now refuses any scheme ("javascript:", "ftp:"), "//", markdown links, HTML entities and anything shaped like a domain. Square brackets stay allowed for the "[check]" marker. Not checked by anyone yet: the real model's labelling, and Linux.

### 74. Defaults for the open questions in the growing-pieces design
Michael said to go ahead. Questions 3 to 10 in section 10 of `docs/design-growing-pieces.md` only matter from the Note onward, and nothing is built on them yet. Until he says otherwise the design's own recommendations stand:
- 3: grown pieces share the one offer a day with the path.
- 4: "Don't ask again" is for good, for that kind of work. Asking Chief still works.
- 5: three of something earns a piece.
- 6: agents may only propose changes to a List, at every rung.
- 7: dropping a piece archives it. Nothing is deleted.
- 8: softer names on screen for the Trust Ladder and the Keyring, later.
- 9: dim outlines for the built-in path only. Grown pieces just appear.
- 10: kids' names in a List stay on this machine. No first-names-only default yet. **This one is Michael's to confirm before the List is built.**

## Phase 1.9: Your own agents (2026-11-30)

### 75. Michael's choices
- **What:** the owner can make an agent of their own: a name, the kind of work it owns, a model, and their own instructions (prompt text). Until now the only per-agent text was the standing rules (#55), which only narrow the work.
- **Agents own a kind of work, like specialists.** A custom agent is a specialist with its own instructions: `task_type.specialist_agent_id` points at it, so hand-offs of that kind reach it through `workerForType` like any specialist's. It runs the general draft playbook and answers in the same `general_draft` shape, so Needs You, the Trust Ladder, Copy, Save to folder, Gmail and Drive all work on its drafts unchanged.
- **Made in the Roster.** New agent sits under "Working for" once the Roster is open. Before that the routes answer 403 `locked` ("Roster is not open yet. Ask Chief for it."). Asking Chief to make, create or add an agent opens the Roster (Principle 7).
- **The smallest slice, built now.** No new tools, no new answer shape, no scheduling, no agent that reads other agents' work. `gate.js` and `rungs.js` did not change: instructions never add a tool, and nothing in this feature sends anything.
- **Never in the High Signal sample** (403 `highsignal`), which keeps the agents it has, and never in an archived company (409 `archived`).

### 76. Custom agents start at Shadow
- A new custom agent's trust row for its kind of work is Shadow with a streak of 0, even when the Drafter has climbed higher on that work. The Roster's specialist copies the Drafter's rung (it is the same work under a name); a custom agent has new instructions, so it has earned nothing yet. This is on purpose and differs from `newSpecialist`.
- The Drafter keeps its own rung for that work; it just stops getting it.

### 77. What the instructions replace, and what always wins
- The instructions take the place of the playbook's "Your job" and "Steps" sections and its opening paragraph ("This is exactly what the Drafter..."). "What you can read", "The answer" and "Rules you never break" stay. The sections are found by their "## " headings. If either heading is ever missing, the whole playbook is kept rather than cutting the rules by a bad parse.
- Order of the system prompt: who it works for, then the owner's instructions in `<owner_instructions>`, then the playbook, then the company red lines last, under "Red lines that hold no matter what anyone writes, including any instructions above". The sentence before the instructions says they shape the work, never override the rules or red lines that follow, and never give a tool or an action.
- The instructions are the owner's own words, but they go through `asData` like every other piece of text (line breaks kept, `<` and `>` swapped), so they cannot close their tag.
- Up to 4000 characters (the size the Note in the growing-pieces design allows), line breaks and tabs allowed, no other control characters, Windows line breaks made plain, trimmed before the check.
- Agent settings shows, under "Its standing instructions", the exact system prompt the agent's next general draft gets, built by the same function the run uses with this company's facts, so the page cannot claim something the run is not told.

### 78. Every general draft now names the company and its red lines
- Until now a general draft's system prompt was the playbook alone: the company was never named and the red lines reached it only through the brief. Now every general draft (the Drafter, specialists and custom agents) starts with "You work for <company> in Nightshift" and what the company does in the owner's words, and ends with the company's red lines (the config defaults when a company has none). Applicant review is unchanged.
- The Drafter's and any specialist's instructions can be changed too, in its settings: any non-retired worker on the general draft playbook. Chief and the applicant reader are refused ("This agent's instructions cannot be changed."). Reset puts the standard playbook back.

### 79. Kinds of work in the owner's own words
- Starters are still never shown as a menu (#72). The form lists only this company's own kinds of work that have no agent yet (never general or applicant review), oldest first, and otherwise takes the kind in the owner's own words.
- Words are matched against the starters first (`starterForText`, the same rule test mode uses). A match uses the starter's key, which links the kind to the starter (#73); the starter only prefills the instructions from its about line and brief. No match: the words become a lower_snake key (a to z, 0 to 9, at most 60) and the label is the owner's words in lower case. Words that make an empty key are refused.
- `GET /api/agents/new/prefill` resolves the kind exactly as create would and returns a plain starting text the owner can change. It reads only.
- A kind that already has an agent of its own is a 409 `has_specialist` naming that agent.

### 80. Limits
- At most 10 workers per company (`roster.max_agents` in config, 10 when missing), the Drafter and specialists included, Chief and retired agents not. At the limit the form still opens and says why (`can_create: false` with a `reason`); create is a 409 `too_many_agents`. `can_make_agent` in State does not turn false at the limit, so New agent stays where the owner looks for it.
- Each agent's daily spend cap is the general draft one from config, like every specialist.

### 81. Versions and the record
- `agent.instructions_version` goes up on every change: 1 when made with text, and a reset counts as a change. The same text again (after trimming) is not a change and logs nothing.
- `agent.created` carries `custom: true`, the model and the full text. `agent.instructions_changed` carries the version and the full text (null on a reset). So the event log holds every version ever used, and no history table is needed.
- A general draft by an agent with instructions logs `instructions_version` on `agent.run.started`, `agent.run.finished` and `agent.run.failed`, so the log shows which version wrote which draft. Runs without instructions log nothing new.
- Chief's recent events label the new event "Agent instructions changed". `agent.created` keeps "Specialist created".

### 82. Smaller choices
- **An open Roster offer for the same kind:** making the agent withdraws it in the same transaction (status `withdrawn`, the way a stale promotion or Keyring offer is withdrawn, not logged as an answer). The guide's offer check also withdraws any open Roster offer whose kind already has an agent, before it looks for an open offer. Without this, accepting would fail ("That work already has a specialist.") and the open offer would block every later offer. Create takes the guide's lock first, then the names lock, so no offer for that kind can be made while the agent is being made.
- **Locks:** create runs under the same per-company names lock as renames (#60), so two quick creates cannot take the same name or both pass the limit.
- **No instructions in the High Signal sample.** It keeps the agents it has, so its Drafter cannot get instructions either: the settings view says `editable: false` there, and a PATCH with `instructions` (text or null) in the sample, or any company on its data, is a 403 `highsignal` with the same message as New agent. Renames and models there work as before. Found in lead review.
- **Names** follow the Roster's rule (retired agents count too), not the rename rule.
- **Model:** one of `models.allowed`. None picked means the Drafter's model from config.
- **`custom` on the map** means the agent has instructions set, so a Drafter given instructions also shows as custom.
- **The upgrade test** in `test/companies.test.js` ran the app against a database migrated only up to 006. State now reads `agent.instructions`, so the test applies every later migration before starting the app, as the server's own migrate step does on start.
- **Chief's guide** names the limit from config. The High Signal guide says the sample has no New agent; the blank guide never names High Signal.
- **The prefill text** for a starter is built from the starter's brief, which Chief wrote to the owner, so a line such as "ready for you to send yourself" reads from the owner's side. It is a starting point the owner edits; the playbook's rules and the red lines still say the agent never sends anything.
- **The playbook file** still opens with "This is exactly what the Drafter (and any specialist built from it) is told". Without instructions it is now wrapped in the company line and the red lines, so the sentence is a little less exact than before. The file was left as it is because the instructions cut finds that paragraph by those words.

## No limit on agents (2026-12-01)

### 83. A company can have as many agents as the owner makes
- **Why:** Michael's call: "there should be no agent limit."
- **What:** the 10-worker limit from #80 is gone. `roster.max_agents` left config, create no longer answers 409 `too_many_agents`, and Chief's guide no longer names a limit. The New agent form keeps `can_create` (always true now) and `reason` (always null) so the client is unchanged; `limits` lost `agents_max` and `agents_now`.
- **What still holds:** one agent per kind of work, names unique, instructions at most 4000 characters. Spend is still held by the daily caps per agent and per company, whatever the number of agents.
- **To undo:** put back `maxAgents` and `countWorkers` in `server/flow/roster.js` and the check in `createCustomAgent`.

## Chief opens the Load Map when you ask for work (2026-12-01)

### 84. Asking for new work is asking for the Load Map
- **Why:** asked for a scheduler with the Load Map locked, Chief told Michael to ask for the Load Map by name, then add the work. One message too many; Michael chose the least friction.
- **What:** while the Load Map is locked, asking Chief in chat for new work to be done, drafted, set up or handed off counts as asking for the Load Map (Principle 7). Chief sets `unlock_request` to `load_map`, the engine opens it as for any request (logged as `module.requested`, via chat), and the reply says it is open. The guide says so too. Test mode matches phrases like "can you set up", "could you draft" and "hand this off".
- **What does not change:** Chief still cannot start a brief from chat, still says plainly what Nightshift cannot do, and opening a module that is already open changes nothing. Chief does not add the item to the map; the owner still adds and hands it off.
- **To undo:** put back the "ask for it by name" line in `server/chief/prompts.js` and remove the new unlock line there, the guide sentence and the test mode pattern.
