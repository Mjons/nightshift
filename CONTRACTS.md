# Nightshift Phase 0: build contracts

Interfaces between the parts of Nightshift. The lead wrote this and workers build against it. If something here is wrong or missing, say so in your report.

## 0. Rules

Standing rules live in `AGENTS.md` and nowhere else. Read it first. This file only describes interfaces.

Files only the lead edits: `AGENTS.md`, `CLAUDE.md`, `CONTRACTS.md`, `DECISIONS.md`, `package.json`, `server/env.js`, `server/config.js`, `server/db/pool.js`, `server/events/log.js`, `server/db/migrations/*`, `sample/highsignal/*`, `config/*`, `server/starters.js`, `test/helpers/testdb.js`. Each worker owns the files listed for it in section 9.

Installed packages: express 5, pg, zod 4, react 19, react-dom, vite 7, @vitejs/plugin-react, @fontsource/space-grotesk, @fontsource/ibm-plex-mono, @anthropic-ai/claude-agent-sdk 0.3.332.

## 1. Shared modules (already written, import them)

```js
import { ROOT, env, loadEnv, resolveFromRoot } from './server/env.js';   // .env is loaded on import
import { config, agentConfig } from './server/config.js';                // config/nightshift.config.json
import { pool, query, tx, adminPool, samplePool, closePools } from './server/db/pool.js';
import { logEvent, bus } from './server/events/log.js';
```

- `query(text, params)` runs as `nightshift_app`. `tx(async (client) => {...})` wraps a transaction.
- `samplePool()` connects as `highsignal_readonly` to the sample applications database. SELECT only.
- `logEvent(e, client?)` is the **only** way to write to `event`. `bus.on('event', row => ...)` fires after each insert.
- Schema: read `server/db/migrations/001_init.sql`. Seed: `002_seed_highsignal.sql` (company High Signal, an unnamed chief, worker "Applicant Reader", task_type `applicant_review`, trust row at `shadow`, module_state rows).
- Sample data: `sample/highsignal/` (`entry-rules.md`, `schema.sql`, `applicants.seed.sql`, table `applicant`).

## 2. Dev environment in this workspace

- A dev Postgres 16 is already running on `127.0.0.1:5433` with both databases migrated and seeded. `.env` exists and points at it, with `NIGHTSHIFT_SIMULATE=1`. **Do not edit or overwrite `.env`.**
- You are root here. Postgres refuses to run as root, so anything that runs `initdb`/`pg_ctl` must be tested with `runuser -u nsdev -- ...`. Binaries: `/usr/lib/postgresql/16/bin`. On Linux pass `-c unix_socket_directories=` (TCP only), the default socket dir is not writable.
- Tests that need a clean database: `import { createTestDb } from './test/helpers/testdb.js'` (see that file). It makes a throwaway database with all migrations applied and sets `process.env.DATABASE_URL` to it. Call it **before** importing anything that calls `pool()`.
- Ports: server tests use `PORT=0` or 4750+. Vite dev 5173. Do not start anything on 4747 and leave it running.
- There is no Claude login in this workspace. Real SDK calls cannot run here. Everything is tested through simulate mode (section 5.5) and unit tests.

## 3. Event kinds

`actor_type` is `member`, `agent` or `system`. Use exactly these `kind` strings:

| kind | actor | subject | details |
| --- | --- | --- | --- |
| `owner.created` | member | member | |
| `session.login`, `session.logout` | member | member | |
| `chief.named` | member | agent | `{ name }` |
| `chief.asked` | agent | | `{ question }` |
| `owner.answered` | member | | `{ text }` |
| `message.posted` | member/agent | message | `{ thread_id }` (free chat only) |
| `module.state_changed` | system | | `{ module, from, to }` |
| `brief.drafted` | agent | brief | `{ matched_answer }` |
| `brief.edited` | member | brief | `{ fields: [...] }` |
| `brief.confirmed` | member | brief | |
| `brief.completed` | system | brief | `{ tasks }` |
| `task.created` | system | task | `{ type, subject_ref }` |
| `task.handed_off` | member | task | `{ type, agent_id }` |
| `task.started`, `task.finished`, `task.failed` | agent | task | `{ error? }` |
| `agent.run.started` | agent | task or brief | `{ run_id, purpose, rung, simulated }` |
| `agent.run.finished` | agent | task or brief | `{ run_id, purpose, num_turns, duration_ms, web_searches, api_key_source, simulated }` + model, tokens_*, cost_usd columns |
| `agent.run.failed` | agent | task or brief | `{ run_id, purpose, error: { code, message } }` + model, tokens_*, cost_usd columns when known |
| `tool.called` | agent | task or brief | `{ run_id, tool, input_summary }` |
| `tool.denied` | agent | task or brief | `{ run_id, tool, input_summary, reason, red_line }` |
| `draft.delivered` | agent | task | `{ needs_you_id }` |
| `draft.exported` | member | task | `{ file, needs_you_id, where: 'company'|'exports', reason, status }` (Phase 1.5, D.2: the owner pressed Save to folder) |
| `result.approved_untouched`, `result.approved_edited`, `result.sent_back` | member | task | `{ agent_id, type, note? }` |
| `needs_you.opened` | system | needs_you | `{ kind }` |
| `needs_you.resolved` | member | needs_you | `{ kind, action }` |
| `spend.cap_hit` | system | | `{ scope: 'agent'|'company', agent_id?, today_usd, cap_usd }` |
| `spend.cap_raised` | member | | `{ amount_usd }` |

## 4. Structured shapes

### 4.1 BriefDraft (Chief output for `chief_brief`)
```json
{ "say": "one short line Chief says with the card",
  "matched_answer": true,
  "goal": "", "done_looks_like": "", "limits": "", "check_in": "", "access_needed": "" }
```
`matched_answer` is false when the owner's answer was not about reviewing applications. Chief then still drafts the application review brief (the only task Phase 0 can run) and `say` says so plainly.

### 4.2 ChatReply (`chief_chat`)
```json
{ "reply": "Chief's reply, short" }
```

### 4.3 ApplicantPage (worker output for `applicant_review`)
```json
{ "applicant_id": "app-1001",
  "headline": "one line: who they are",
  "summary": "2 to 3 sentences, facts from the application only",
  "rule_checks": [
    { "rule": "revenue", "status": "shown", "evidence": "what the application says", "note": "" },
    { "rule": "role", "status": "not_shown", "evidence": "", "note": "" },
    { "rule": "track_record", "status": "unclear", "evidence": "", "note": "" }
  ],
  "unverified": ["claims nobody has checked"],
  "questions": ["what the reviewer may want to ask or confirm"],
  "web_checks": [ { "query": "", "finding": "" } ],
  "sources": ["application record", "entry-rules.md"] }
```
- `rule` is one of `revenue`, `role`, `track_record`. Exactly these three entries, in this order.
- `status` is one of `shown`, `not_shown`, `unclear`.
- **There is no recommendation, verdict, score or ranking field, and none may be added.** The page never says accept or reject. A person decides.

## 5. Agents interface (Worker 3 provides, Worker 2 consumes)

### 5.1 `server/agents/runner.js`
```js
export async function runJob(job, { onEvent } = {})  // -> Promise<RunResult>, never throws for agent failures
```
Forks `server/agents/worker.js` (one process per run, `child_process.fork`), sends the job over IPC, relays events, enforces a wall-clock timeout (default 240 s, `job.timeout_ms` overrides), kills the child when done. The runner and worker **do not touch the Nightshift database**. The server logs events.

Child env: copy of `process.env` **minus** `DATABASE_URL`, `ADMIN_DATABASE_URL`, `SESSION_SECRET`. The Claude Code subprocess env (SDK `env` option) additionally drops `SAMPLE_DATABASE_URL`.

### 5.2 Job
```js
{ run_id,                // uuid; runner fills it in if missing
  company_id,
  agent: { id, name, kind, playbook, model },
  purpose: 'chief_brief' | 'chief_chat' | 'applicant_review',
  rung: 'none' | 'shadow', // 'none' = no tools at all (Chief). 'shadow' = read and draft.
  input: { ... },          // see 5.3
  max_budget_usd, max_turns, timeout_ms }
```

### 5.3 `input` per purpose
- `chief_brief`: `{ owner_name, chief_name, company_name, answer, red_lines: [..], day_one_task: { key, label, description } }` -> `structured` is a BriefDraft.
- `chief_chat`: `{ owner_name, chief_name, company_name, history: [{ author: 'owner'|'chief', body }], text, context: { stage, inbox_open, brief_goal } }` -> ChatReply.
- `applicant_review`: `{ applicant_id, applicant_label, brief: { goal, done_looks_like, limits, check_in, access_needed }, sample_dir, web_search: bool, max_web_searches }` -> ApplicantPage. `sample_dir` is an absolute path the agent may read.

### 5.4 RunResult and live events
```js
{ ok, run_id, simulated,
  structured,            // validated object or null
  text,                  // final text
  error,                 // null or { code, message }
                         // code: 'auth'|'api_key_refused'|'plan_limit'|'rate_limit'|'budget'|'max_turns'|
                         //       'invalid_output'|'timeout'|'crashed'|'sdk'
  usage: { model, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write,
           cost_usd, web_searches, num_turns, duration_ms },
  tool_calls: [ { tool, decision: 'allow'|'deny', reason, red_line, input_summary } ],
  api_key_source }       // from the SDK init message ('oauth' on a plan login), null when simulated
```
`onEvent(evt)` is called in the parent as things happen: `{ type: 'started' }` and `{ type: 'tool', tool, decision, reason, red_line, input_summary }`. `input_summary` is a short string (max 200 chars) safe to store: file path, applicant id, or search query. Never the whole input.

### 5.5 Simulate mode
`NIGHTSHIFT_SIMULATE=1` makes the worker skip the SDK. It still goes through the same `gate.decide()` for a scripted list of tool calls and reads the applicant through the same read-only DB tool handlers. Results carry `simulated: true`, zero tokens, zero cost. Delay per run: `NIGHTSHIFT_SIMULATE_DELAY_MS` (default 1200). The UI shows a SIMULATED banner. This is for tests and for checking the UI. It must be impossible to mistake for a real run.

### 5.6 The permission gate (`server/agents/gate.js`, `rungs.js`)
```js
export function decide({ tool_name, tool_input, policy })  // -> { decision: 'allow'|'deny', reason, red_line }
export function policyFor(rung, job)                        // rungs.js -> policy object
```
Pure, synchronous, unit-tested. Order:
1. **Red lines first.** Deny with `red_line: true` any tool that could accept, reject or contact: tool names matching send/email/mail/sms/slack/message/webhook/n8n/post/notify/invite (case-insensitive, also inside `mcp__server__tool` names), any Bash, any WebFetch, any DB tool that is not on the read-only list.
2. Tool not on the rung's allowlist -> deny.
3. `Read`/`Glob`/`Grep` whose path resolves outside `policy.read_dirs` -> deny. Resolve relative paths against `policy.cwd`. Compare case-insensitively on Windows. Reject `..` escapes and symlink tricks as far as is practical (`path.resolve` + prefix check with a trailing separator).
4. `WebSearch` beyond `policy.max_web_searches` in one run -> deny (the caller keeps the count in `policy`).
5. Otherwise allow.

SDK options at **Shadow** (this replaces `plan` mode, see DECISIONS.md):
```js
{ model, systemPrompt: <playbook text>, cwd: sample_dir,
  tools: ['Read', 'Glob', 'Grep', 'WebSearch'],                    // what exists at all
  allowedTools: ['Read', 'Glob', 'Grep', 'WebSearch',
                 'mcp__highsignal__list_applicants', 'mcp__highsignal__get_applicant'],
  disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Agent', 'Task'],  // deny rules
  permissionMode: 'dontAsk',                                       // anything else is refused, no prompt
  hooks: { PreToolUse: [{ hooks: [gateHook], onFailure: 'block' }] },
  mcpServers: { highsignal: createSdkMcpServer({ name: 'highsignal', tools: [...] }) },
  strictMcpConfig: true, settingSources: [], persistSession: false,
  outputFormat: { type: 'json_schema', schema }, maxBudgetUsd, maxTurns, env, stderr }
```
- The hook returns `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow'|'deny', permissionDecisionReason } }`.
- Do **not** pass `canUseTool` at Shadow: with `dontAsk` it is never reached and the SDK warns. `rungs.js` keeps a clearly marked stub for Co-pilot, where `canUseTool` posts to Needs You.
- `web_search: false` removes `WebSearch` from `tools` and `allowedTools`.
- Rung `none` (Chief): `tools: []`, no MCP servers, `permissionMode: 'dontAsk'`, same hook, `outputFormat` for the purpose.
- The SDK hands back structured answers through an internal tool called `StructuredOutput`. Both rungs allow exactly that one extra tool name, so rung `none` denies everything else.
- Credentials: unless `config.auth.mode` is `api_key`, the Claude Code subprocess env drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_USE_*`, and a run whose init message reports an API key source is stopped before the first model request (`api_key_refused`). A `rate_limit_event` that is `rejected`, or that shows paid extra usage in use (unless `config.auth.allow_overage`), stops the run (`plan_limit`).
- DB tools are `list_applicants({ status? })` and `get_applicant({ id })`, built with `tool()` and zod, running in the worker process on `SAMPLE_DATABASE_URL`. No free-form SQL tool.
- Result handling: read the `result` message. `subtype === 'success'` -> `structured_output` (validate it; fall back to parsing JSON from `result` text). Usage: sum `modelUsage[*]` (`inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `webSearchRequests`) and use `total_cost_usd`. `error_max_budget_usd` -> `budget`, `error_max_turns` -> `max_turns`. An assistant message with `error: 'authentication_failed'` (or billing/oauth errors) -> `auth` with a message telling the owner to log in to Claude Code on this machine. The init system message carries `apiKeySource`.

## 6. Flow (Worker 2)

Scripted lines (rules lead, the model only words the brief and free chat). Exact strings:

| When | Chief says |
| --- | --- |
| Chief named | `{name}. Good. What did you do yesterday that you shouldn't have?` |
| Owner answered | `Let's hand that off. I'll draft the brief.` |
| Brief drafted | the model's `say` (message kind `brief_card`, `meta: { brief_id }`) |
| Brief confirmed, n > 0 | `On it. {n} applicants. Drafts land in Needs You as they finish.` |
| Brief confirmed, n = 0 | `No new applicants right now. Nothing to draft.` |
| All tasks finished | `All {n} drafts are in Needs You. Nothing was sent to anyone.` |
| Brief draft failed | `I couldn't draft that brief. It's in Needs You with the reason.` |

`stage` (derived, never stored):

| stage | condition |
| --- | --- |
| `setup` | no owner member exists |
| `login` | owner exists, request has no valid session |
| `name_chief` | chief `name` is null |
| `ask` | chief named, no brief in `drafting`/`draft`/`confirmed`/`completed` |
| `drafting` | latest brief is `drafting` |
| `brief_review` | latest brief is `draft` |
| `working` | latest brief `confirmed`/`completed`, no task has a result yet |
| `results` | at least one task has a result |

Runs go through one helper, `server/flow/runs.js`: spend check -> `agent.run.started` -> `runJob` (log `tool.called`/`tool.denied` from `onEvent`) -> `agent.run.finished` or `agent.run.failed` with model, tokens and cost. Agent `status` is `running` during a run.

Spend (`server/flow/spend.js`): today's spend = sum of `cost_usd` on events since local midnight in the company's timezone. Caps come from `config` (`spend.company_daily_cap_usd`, `agents[playbook].daily_cap_usd`) plus today's `spend.cap_raised` amounts (a raise lifts the company cap and every agent cap by that amount for today). Before every run: if agent or company spend >= cap, do not run. Log `spend.cap_hit`, mark the task `blocked`, open one `spend_cap` Needs You item (never two open at once). Per run `max_budget_usd = min(spend.per_run_max_usd, remaining agent cap, remaining company cap)`.

Task queue: one applicant run at a time per company, in order. A failed run marks that task `failed`, opens an `agent_error` item and the queue moves on. The exceptions are `auth`, `api_key_refused`, `plan_limit` and `rate_limit`: the task goes back to `queued`, the queue stops, and one `agent_error` item (with `body.code`) asks the owner. `retry` on it resumes the queue. Nothing falls back to another credential. When every task for the brief is out of `queued`/`running`/`blocked`: brief -> `completed`, log `brief.completed`.

On server start: tasks left `running` from a crash go back to `queued`; resume the queue if anything is queued. Agent `status` resets to `idle`.

## 7. HTTP API (Worker 2 provides, Worker 4 consumes)

All JSON. Server binds `127.0.0.1` only. Session cookie `ns_session` (httpOnly, SameSite=Strict). Every non-GET request must carry header `X-Nightshift: 1` (CSRF guard) or gets 403. Errors: `{ "error": "code", "message": "plain words" }` with a 4xx/5xx status. Everything except `/api/state`, `/api/setup`, `/api/login` needs a session (401 otherwise).

| Method and path | Body | Returns |
| --- | --- | --- |
| GET `/api/state` | | State (below). Without a session: only `stage`, `simulate`, `company.name`. |
| POST `/api/setup` | `{ name, password }` (password 8+ chars) | 201 `{ ok }`, sets cookie. 409 if an owner exists. |
| POST `/api/login` | `{ password }` | 200 `{ ok }` or 401. Max 5 tries a minute. |
| POST `/api/logout` | | 200 `{ ok }` |
| GET `/api/thread` | | `{ thread_id, messages: [Message] }` |
| POST `/api/chief/name` | `{ name }` (1 to 24 chars) | 200 `{ ok }`. 409 unless stage is `name_chief`. |
| POST `/api/chief/message` | `{ text }` (1 to 2000 chars) | 202 `{ ok }`. In `ask` it is the answer and starts the brief draft. In `brief_review`/`working`/`results` it is free chat. While the daily question is open, a message ending in "?" is free chat and the daily question stays open; any other message is the daily answer. 409 `busy` in `drafting` or while a chat reply is pending. |
| GET `/api/briefs/:id` | | `{ brief: Brief }` |
| PATCH `/api/briefs/:id` | any of `goal, done_looks_like, limits, check_in, access_needed` | `{ brief }`. 409 unless state is `draft`. |
| POST `/api/briefs/:id/confirm` | | `{ ok, tasks: n }`. 409 unless `draft`. |
| GET `/api/inbox` | | `{ items: [InboxItem] }` open first (oldest first), then the last 20 resolved. |
| GET `/api/inbox/:id` | | `{ item: InboxItem, task: Task or null }` |
| POST `/api/inbox/:id/resolve` | `{ action, edited_result?, note? }` | `{ ok }` |
| GET `/api/events?limit=100` | | `{ events: [EventRow] }` newest first |
| GET `/api/stream` | | Server-sent events. `event: change`, `data: { "kinds": ["..."] }`, debounced 150 ms. Comment heartbeat every 25 s. |

Resolve actions by item kind:
- `draft_review`: `approve` (result untouched -> `approved_untouched`, trust streak +1), `approve_edited` (needs `edited_result`, must be a valid ApplicantPage -> `approved_edited`, streak 0), `send_back` (needs `note` -> `sent_back`, streak 0). Task -> `done`. **Approving a page is not accepting the applicant.** Nothing is sent anywhere.
- `spend_cap`: `raise_cap` (logs `spend.cap_raised` with `spend.raise_step_usd`, blocked tasks -> `queued`, queue resumes) or `wait`.
- `agent_error`: `retry` (re-queue the task, or redo the brief draft when `body.brief_id` is set) or `dismiss`.

Shapes:
```js
State = {
  stage, simulate,
  me: { id, name },
  company: { id, name, red_lines: [..] },
  chief: { id, name, status, model },
  worker: { id, name, status, model },
  modules: { briefs: 'locked'|'unlocked', needs_you: 'locked'|'unlocked', load_map: 'locked' },
  show_load_map_card: bool,          // true once the first draft has been delivered
  brief: Brief | null,               // latest brief that is not discarded
  tasks: { total, queued, running, needs_you, done, failed, blocked },
  inbox_open: number,
  chat_pending: bool,
  spend: { today_usd, cap_usd },
  auth: { api_key_source, warning }  // warning is a plain sentence when an API key is in use, else null
}
Brief = { id, state, goal, done_looks_like, limits, check_in, access_needed, chief_note, source_answer, created_at, confirmed_at, completed_at }
Message = { id, author_type, author_id, author_name, kind, body, meta, created_at }
InboxItem = { id, kind, title, state, resolution, created_at, resolved_at, task_id, subject_label, body }
  // body for spend_cap and agent_error carries { code, message } (message is one plain sentence).
  // resolution is the action name that resolved it.
Task = { id, state, subject_ref, subject_label, result, result_state, review_note, error, simulated, created_at, finished_at, reviewed_at }
EventRow = { id, ts, actor_type, actor_name, kind, subject_type, details, model, tokens_in, tokens_out, cost_usd }
```
`modules.briefs` and `modules.needs_you` flip to `unlocked` on the first `owner.answered` (log `module.state_changed`). `load_map` stays `locked` in Phase 0.

The server also serves `client/dist` (static) with an SPA fallback for non-`/api` GETs.

## 8. Client (Worker 4)

Vite + React in `client/`, built to `client/dist`. Talks only to `/api/*` (vite dev proxies `/api` to `http://127.0.0.1:4747`). Refetch on SSE `change`.

Look (match exactly):

| Token | Value | Use |
| --- | --- | --- |
| Ink | `#0A0F1E` | Background |
| Panel | `#0E1528` | Cards, side panels |
| Text | `#F3F6FF` | Primary words |
| Amber | `#FFB648` | Chief, and the one primary action on a card |
| Teal | `#4FDBC9` | Agents |
| Blue | `#7FB4FF` | People |
| Coral | `#FF7A6B` | Load still on the owner, red lines |
| Green | `#62E6A4` | Done, approved |
| Display type | Space Grotesk 500/700 | Names, headings, numbers |
| Label type | IBM Plex Mono 500 | Small-caps labels, counters |

- Fonts come from the `@fontsource` packages (bundled, no CDN).
- Shape carries meaning: circle = person, rounded square = agent, moon = Chief.
- **Day one shows three things: You, Chief, one text box.** Nothing else until activity earns it.
- One primary (amber) button per card.
- Locked modules: dim dashed outline with a small lock.
- Things move from where they come from (a brief flies to Chief, a task dot travels the line between You and Chief). Motion 200 to 400 ms. Respect `prefers-reduced-motion`. Sound off.
- Screens by stage: `setup` (name + password), `login`, then the map for everything else.
- What appears when: text box asks for Chief's name (`name_chief`); Chief's question (`ask`); a "drafting" state (`drafting`); the brief card with five editable fields and one primary button "Confirm brief" (`brief_review`); the Needs You inbox once `modules.needs_you` is unlocked; task dots while `working`; draft pages open from the inbox; the locked card "Tomorrow: your Load Map" once `show_load_map_card`.
- Draft page: headline, summary, the three rule checks (`shown` green, `not_shown` neutral grey, `unclear` amber outline, with evidence), unverified claims, questions, web checks, sources. Primary button "Approve page". Secondary: "Edit", "Send back". Under the buttons, small: "This approves the draft, not the applicant. Nothing is sent to anyone."
- Red lines are visible on the brief card (coral), read from `company.red_lines`.
- A small mono counter shows today's spend against the cap. When `simulate` is true, a coral SIMULATED banner is always visible. When `auth.warning` is set, show it.
- No markdown rendering and no `dangerouslySetInnerHTML`. All agent text is rendered as plain text.

## 9. Who owns what

| Worker | Files |
| --- | --- |
| 1 Data and setup | `scripts/lib/pg-bin.js`, `scripts/setup.js`, `scripts/db-start.js`, `scripts/db-stop.js`, `scripts/start.js`, `server/db/migrate.js`, `test/db.test.js`, `README.md` |
| 2 Server | `server/index.js`, `server/app.js`, `server/auth/*`, `server/routes/*`, `server/flow/*`, `server/sse.js`, `test/api-flow.test.js`, `test/spend.test.js` |
| 3 Agents | `server/agents/*`, `server/chief/*`, `scripts/doctor.js`, `test/gate.test.js`, `test/runner.test.js` |
| 4 Client | `client/*` |

Interfaces between workers are sections 4, 5 and 7. Code against them, not against each other's drafts.

---

# Phase 1 contracts

Everything above still holds unless this part changes it. Rules live in `AGENTS.md`. Phase 1 ships: guide engine and offers, the daily question and Load Map, a general Drafter and standing briefs, Roster (specialists), the Trust Ladder (all four rungs), Keyring, Scoreboard and the first boss. Not in Phase 1: coaches, invites, pods, morning brief, bigger bosses, Vacation Test, hosting.

## P1.0 Already in place (lead)

- `server/clock.js`: `now()`, `dayKey(timeZone, date?)` ('YYYY-MM-DD' local), `daysBetween(a, b)`, `advance(ms)`, `setOffset(ms)`, `offset()`, `devClockEnabled()`. **Every "today", "how long ago" or timestamp the guide, offers, bosses, load items, pending actions, grants and spend rely on comes from `clock.now()`, passed into SQL as a parameter. Never `now()` in SQL and never `new Date()` for those.** Plain bookkeeping columns with a DB default (`updated_at` on old tables) may stay as they are.
- `logEvent` stamps `ts` from `clock.now()` (override with `e.ts`).
- Migration `003_phase1.sql` (read it): `load_item`, `pending_action`, `boss`; new columns on `task_type`, `agent`, `brief`, `task`, `trust`, `module_state`, `offer`, `access_grant`, `needs_you`; a `general` task type and a `Drafter` worker (playbook `general-draft`) per company; the Phase 0 applicant brief marked `standing`.
- `.env` gains `KEYRING_KEY` (64 hex chars) and `SAMPLE_STATUS_URL` (role `highsignal_status_writer`: SELECT (id, status) and UPDATE (status) on `applicant`, nothing else). `scripts/upgrade.js` adds both on every start. Dev: both are in this workspace's `.env`.
- `config/nightshift.config.json`: `agents['general-draft']`, `general_draft`, `chief.chat_max_sentences`, `chief.answer_max_sentences`, `chief.web_search`, `chief.max_web_searches`, `trust`, `keyring`, `boss`, `sample_feed`, `guide`.
- `config/frameworks/founder.json`: the five Phase 1 unlocks with `title`, `hint`, `when`, `say`, `cta`, `repeat`.
- `sample/highsignal/applicants.pool.json`: 16 invented applicants for the sample feed.
- `server/guide/effects.js` maps a module to the handler that runs when its offer is accepted.
- `server/flow/phase1-state.js` merges `guideState`, `workState`, `trustState` into State.
- Stub files (one export each, listed in P1.9) so everything imports today. **Each owner replaces its stubs whole, keeping the export names and signatures.**
- `app.js` mounts `guideRouter`, `devRouter`, `loadMapRouter`, `keyringRouter`. `server/index.js` calls `startTicker()` after listen and `stopTicker()` on stop.

## P1.1 New event kinds (exact strings)

| kind | actor | subject | details |
| --- | --- | --- | --- |
| `day.started` | system | | `{ day }` (dayKey). Once per company per local day, from the ticker. |
| `offer.made` | agent (Chief) | offer | `{ module, kind, subject_key, say }` |
| `offer.answered` | member | offer | `{ module, kind, answer, tweak }` (`answer`: accepted, tweaked, snoozed) |
| `module.requested` | member | | `{ module, via: 'chat' }` (asked early) |
| `chief.asked` | agent | | Phase 0 shape plus `{ daily: true, day }` for the daily question |
| `owner.answered` | member | | Phase 0 shape plus `{ daily: true, day }` |
| `loadmap.item_added` | member or agent | load_item | `{ title, bucket, source }` |
| `loadmap.item_moved` | member | load_item | `{ from, to }` |
| `loadmap.item_dropped` | member | load_item | |
| `loadmap.item_handed_off` | member | load_item | `{ brief_id, type }` |
| `agent.created` | member | agent | `{ name, type, specialist: true, from_agent_id }` |
| `agent.renamed` | member | agent | `{ from, to }` |
| `task.handed_off` | member, or system for standing briefs | task | Phase 0 shape `{ type, agent_id }`, plus `standing: true` when a standing brief picked it up. `type` is the task_type key. |
| `task.blocked_on_access` | system | task | `{ agent_id, agent_name, type, action, action_label, scope_label, days }` |
| `result.approved_untouched`, `result.approved_edited`, `result.sent_back` | member | task | Phase 0 shape `{ agent_id, type, note? }`. `type` is the task_type key. |
| `result.shipped` | system | task | `{ agent_id, type, rung }` (Solo or Silent, not reviewed) |
| `result.sampled` | system | task | `{ agent_id, type }` (Solo picked it for review) |
| `trust.promoted` | member | agent | `{ type, from, to }` |
| `trust.demoted` | system | agent | `{ type, from, to, reason }` |
| `action.requested` | agent | task | `{ pending_action_id, action, summary }` |
| `action.approved`, `action.declined` | member | task | `{ pending_action_id, action }` |
| `action.executed` | system | task | `{ pending_action_id, action, grant_id }` |
| `action.failed` | system | task | `{ pending_action_id, action, error }` |
| `grant.created` | member | | `{ grant_id, agent_id, action, scope, days, expires_at }` |
| `grant.expired`, `grant.revoked` | system / member | | `{ grant_id, action }` |
| `sample.fed` | system | | `{ count, ids }` |
| `boss.started` | member | | `{ boss_id, kind, ends_at }` |
| `boss.ended` | system or member | | `{ boss_id, state, shipped, stalled, waited }` |

"Activity" for `day.active` = any `member` event. `distinct_days` counts distinct local days (company timezone) that have one.

## P1.2 Trust rungs, actions and the Keyring

| Rung | Agent may | Review | Outward actions |
| --- | --- | --- | --- |
| shadow | read, draft | every result goes to Needs You (`draft_review`) | none: action tools are not given |
| copilot | read, draft, **request** actions | every result goes to Needs You | each request waits: it rides on the result's `draft_review` item; approving the page approves its actions |
| solo | same | 1 in `trust.solo_sample_every` results is sampled into Needs You, the rest ship (`result_state = 'shipped'`, task `done`) | run without asking, when a live grant covers them |
| silent | same | none, all ship | run without asking, when a live grant covers them |

- **Agents never hold credentials and never write.** An action tool only *asks*: it returns "requested" to the model and reports `{ action, params }` to the server. The server stores a `pending_action` row and performs it later with the Keyring grant. This replaces the handoff's "Co-pilot = default mode + canUseTool" (recorded in DECISIONS.md): the SDK stays at `dontAsk` + allowlist + PreToolUse hook at every rung.
- Phase 1 has one action: `mark_reviewed` with params `{ applicant_id }`, tool name `mcp__highsignal__request_mark_reviewed`, only for task type `applicant_review`, only at copilot and above. Label: "mark applicants reviewed". Scope label: "Status only". It runs `update applicant set status = 'reviewed' where id = $1 and status = 'new'` through `SAMPLE_STATUS_URL`, decrypted from the grant. It never accepts, rejects or contacts anyone.
- A grant: `access_grant` row, `action = 'mark_reviewed'`, `scope = 'Status only'`, `credential` = AES-256-GCM ciphertext of `SAMPLE_STATUS_URL` under `KEYRING_KEY`, stored as `v1:<iv hex>:<tag hex>:<data hex>`. Live = `revoked_at is null and expires_at > clock.now()`. Never returned by any API.
- No live grant when an action must run (approved at copilot, or immediately at solo/silent): the pending action goes to `blocked`, the task's `block_reason = 'access'` (task stays `needs_you`/`done` as it was, the block is on the action), log `task.blocked_on_access` once per (agent, action) while blocked. The guide engine turns that into a Keyring offer. When the grant is created, blocked actions for that agent and action run.
- Promotion: offer accepted -> rung up one, `streak = 0`, `promoted_at = now`, log `trust.promoted`. Demotion: `approve_edited` or `send_back` on that agent+type -> rung down one (not below shadow), `streak = 0`, log `trust.demoted` with `reason`. `approve` -> `streak + 1`. Lessons: `send_back` note, and a one-line summary of what changed on `approve_edited`, are pushed onto `agent.lessons` (keep the last 10 strings).

## P1.3 Agents (Worker 3)

Job changes:
- `rung`: `'none' | 'shadow' | 'copilot' | 'solo' | 'silent'`. Chief is always `none`.
- `purpose` adds `chief_loadmap` and `general_draft`.
- New `input` fields: `lessons: string[]` (the agent's lessons, may be empty) on `applicant_review` and `general_draft`; `worker_name` on both.

Inputs and outputs:
- `chief_brief` input: Phase 0 shape, but `day_one_task` is now named `task: { key, label, description }`, plus `worker_name`, plus optional `item: { title, detail }` when the brief comes from a Load Map item. Phase 0 callers pass `task` = the applicant review task. Output: BriefDraft, unchanged.
- `chief_chat` output: `{ reply, unlock_request }`. `reply` is at most `config.chief.chat_max_sentences` sentences (the prompt says so; the server trims anything longer at a sentence boundary). `unlock_request` is one of `load_map`, `drafts` (Phase 1.5, D.4), `roster`, `trust_ladder`, `keyring`, `scoreboard` or `null`: set only when the owner plainly asks to see or use that module now. Chief never claims something will happen that has no rule or tool behind it (for example that new applicants are prepped automatically, unless `context.standing` says a standing brief exists).
  - New `context` fields: `day`, `modules` (module -> status), `open_offer` (say or null), `standing` (bool), `load_map_counts` (or null).
  - Phase 1.4 (ask Chief anything): input adds `red_lines`, `max_sentences` (the cap the server chose: `config.chief.answer_max_sentences` for a question, else `chat_max_sentences`; the server trims to the same number) and `framework: { limits: { first_offer_day }, unlocks: [{ title, hint }] }` (what earns each module, for the guide in `server/chief/guide.js`). `context` adds `daily_question_open` (bool), `needs_you: [{ kind, title }]` (open, oldest first, at most 8), `agents: [{ name, role: chief|worker|specialist, task, rung, streak }]`, `progress: { briefs_done, most_handed_off_one_type, active_days }`, `spend: { today_usd, cap_usd }` and `recent: [{ what, when }]` (at most 10 plain-labelled events, newest first; run, tool and message events left out). All read only.
  - Phase 1.4 web search: input adds `company_web_search` (the switch) and `web_search` + `max_web_searches` (whether Chief may search in this run: switch on and `config.chief.web_search`, limit `config.chief.max_web_searches`). Then `chief_chat` at rung `none` gets the tool WebSearch only, gated per run like workers; `max_turns` 6. Every other Chief purpose has no tools. GET /api/companies rows add `web_search`.
- `chief_loadmap`: input `{ owner_name, chief_name, company_name, text, existing: [{ title, bucket, state }], task_types: [{ key, label }] }` -> LoadMapDraft `{ say, items: [{ title, detail, bucket: 'keep'|'hand_off', reason, type_key, type_label }] }`, at most 8 items, titles at most 80 characters, `type_key` lower_snake (an existing key when one fits, else a new short one), `type_label` short singular noun phrase, lower case ("member follow-up"), read as "6 member follow-up tasks". Items already in `existing` are not repeated. Something only the owner should do (pricing, refunds, relationships, red lines) is `keep`.
- `general_draft`: input `{ item: { title, detail }, brief: {...five fields}, worker_name, lessons, sample_dir, web_search, max_web_searches }` -> GeneralDraft `{ title, summary, draft, assumptions: string[], questions: string[], sources: string[] }`. `draft` is plain text, at most 6000 characters. Tools at shadow and up: Read, Glob, Grep inside `sample_dir`, WebSearch (capped). No DB tools, no action tools.
- `applicant_review` at copilot, solo, silent: Shadow tools plus `mcp__highsignal__request_mark_reviewed({ applicant_id })`. The playbook tells it to request the mark only after the page is written and only for the applicant it was given.
- RunResult gains `actions: [{ action, params }]` (empty array when none). The worker drops any request whose `applicant_id` is not the job's applicant.
- Gate: action tool names are allowed only at their rungs and only by exact name. Everything in Phase 0's red-line rules stays.
- Simulate covers every purpose. Simulated `chief_loadmap` splits the text on sentence and "and" boundaries into up to 4 items; simulated `general_draft` writes a short draft headed `[SIMULATED]`; simulated `applicant_review` at copilot+ requests `mark_reviewed`; simulated `chief_chat` sets `unlock_request` when the text contains "load map", "keyring", "scoreboard", "trust" or "specialist"; Phase 1.5 adds `drafts` for "where ... draft(s)", "all/my/old/past/every drafts" and "drafts list".

## P1.4 Guide engine (Worker 1)

- `evaluate(company)`: reads the framework and the event log, and makes **at most one** offer. No offer while one is `open`. At most `limits.offers_per_day` offers per local day (count `offer.made` events today, including ones already answered). Walk `unlocks` in file order and make the first one whose trigger holds and that is not blocked:
  - blocked when the module is `unlocked` and the entry has no `repeat`;
  - blocked when an offer with the same `module` and `subject_key` was snoozed and `snoozed_until > now`, or was accepted (an accepted subject never comes back; promotions use a new subject key per rung);
  - blocked when the module itself is `snoozed` and `snoozed_until > now`.
- Triggers (`when`): `event` (kind) with `count` (>=), `same` (`type` = `details.type`; `agent+type` = `details.agent_id` + `details.type`; one subject per group), `streak` (consecutive `result.approved_untouched` for that agent+type with no `result.approved_edited`, `result.sent_back`, `trust.promoted` or `trust.demoted` for it in between), `next_day` (the matching event happened on an earlier local day than today), `distinct_days`. Subject keys: `roster:<type>`, `trust_ladder:<agent_id>:<type>:<rung>`, `keyring:<agent_id>:<action>:<grants so far>` (so an expired or revoked grant can be asked for again), plain module name otherwise.
- No offers before `limits.first_offer_day` (day 1 is the Phase 0 sitting, which already unlocked briefs and Needs You).
- Extra blocks: roster never offers for a type that already has `task_type.specialist_agent_id`, nor for `general` (the Drafter is the generalist); trust_ladder never offers past `silent`; keyring only offers while the matching action is still `blocked`.
- Placeholders in `say`: `{count}`, `{type}` (task_type label, lower case), `{agent}`, `{streak}`, `{next_rung}` (Co-pilot, Solo, Silent), `{action_label}`, `{scope_label}`, `{days}` (config default). Filled from the log and tables. No model call.
- Making an offer: insert `offer` (`kind`, `module`, `subject`, `subject_key`, `say`, `trigger`, `day`, `created_at = now`), set the module `offered` if it was `locked`, post a Chief message `kind = 'notice'` with `meta: { offer_id }`, log `offer.made`. One transaction.
- `answerOffer({ companyId, memberId, offerId, answer, tweak })`: `accepted` or `tweaked` runs `EFFECTS[module].accept(client, { company, offer, tweak, memberId })` (if not null), sets the module `unlocked` (`unlocked_at`), logs `module.state_changed`. A module with `requires_tweak` needs `tweaked` with valid fields (400 otherwise). `snoozed` sets `snoozed_until = now + snooze_days` on the offer and, for a module that was `offered`, the module goes to `snoozed` with the same date. Logs `offer.answered`, sets `status = 'answered'`. Then `evaluate` again (the daily limit usually stops it).
- `unlockOnRequest(client, { company, module, memberId })`: Principle 7, asking unlocks early. Unlocks a locked/offered/snoozed module now, withdraws its open offer (`status = 'withdrawn'`), runs its accept effect only for `load_map`, logs `module.requested` and `module.state_changed`. Returns true when something changed. For `roster`, `trust_ladder`, `keyring` it only unlocks the panel (no subject to act on).
- Evaluate runs: on each ticker pass, and debounced 300 ms after any event on the bus for that company (ignore `offer.*` and `day.started` events to avoid loops).

## P1.5 Ticker, day, feed, score, boss (Worker 1)

- `startTicker()` runs `tickNow()` every `config.guide.tick_seconds`; `tickNow()` for the company: (1) on a new local day log `day.started`, call `askDailyQuestion(company)`, then feed the sample; (2) `pollStanding(company)`; (3) `expireGrants(company)`; (4) end a running boss whose `ends_at` passed; (5) `evaluate(company)`. Errors are logged without secrets and never stop the ticker. Ticks never overlap.
- Sample feed: only when `config.sample_feed.per_day > 0` and `SAMPLE_DATABASE_URL` is the local `highsignal_sample` (same host and port as `ADMIN_DATABASE_URL`). Inserts the next `per_day` applicants from the pool that are not already in the table, `status = 'new'`, `submitted_at = now`, through the admin connection to `highsignal_sample`. Logs `sample.fed`. Stops when the pool is used up. This is the only code that writes to the sample database besides a Keyring action.
- Dev clock: `routes/dev.js` exists only when `devClockEnabled()` (404 otherwise): `GET /api/dev/clock` -> `{ now, offset_ms, day }`; `POST /api/dev/clock { hours }` (0.25 to 240) advances, then runs `tickNow()` before answering.
- Score: tasks moved off you = `task.finished` events by agents plus `result.shipped`... count each task once: distinct `subject_id` of `task.finished` in the window. `this_week` = last 7 local days including today, `last_week` the 7 before, `by_day` 7 entries `{ day, n }`, `by_agent` `[{ agent_id, name, n }]`.
- Boss: the scoreboard offer's accept effect is null; once `scoreboard` is unlocked, `boss_available` is true until a boss has been cleared. `POST /api/boss/start` (409 if one is running or none is available) inserts `boss` (`afternoon`, `ends_at = now + config.boss.afternoon_hours`), logs `boss.started`, Chief posts "Go. I'll keep the list." `POST /api/boss/end` ends it early (`ended_early`). At `ends_at` the ticker ends it: report = `{ shipped: [{ task_id, label }], stalled: [{ task_id, label, why }], waited: [{ needs_you_id, title }] }` built from the log in the window (finished or shipped tasks; failed or blocked tasks; Needs You items opened in the window and still open). State `cleared` when there are no member events in the window other than `session.login` and `session.logout`, else `interrupted`. Logs `boss.ended`, Chief posts one line with the counts.

## P1.6 Work: daily question, Load Map, hand-offs, Drafter, Roster (Worker 2a)

- Daily question: `askDailyQuestion(company)` posts Chief's Phase 0 question again ("What did you do yesterday that you shouldn't have?"), logs `chief.asked { daily: true, day }`, at most once per local day, and only once the company is past the Phase 0 `ask` stage (a brief exists). Returns true if it asked.
- An open daily question = the latest `chief.asked { daily: true }` is newer than the latest `owner.answered`. While it is open, `POST /api/chief/message` is the answer: post the message, log `owner.answered { daily, day }`, Chief replies with a scripted line and `chief_loadmap` runs in the background to turn the answer into `load_item` rows (`source = 'answer'`, `source_event_id`), each logged `loadmap.item_added` (actor agent). Lines: Load Map unlocked: "Got it. {n} new on your Load Map." Locked: "Noted. I'm keeping a list." Otherwise the message is free chat as in Phase 0.
- `onLoadMapUnlocked`: when there are no load items yet, run `chief_loadmap` over every earlier `owner.answered` text (Phase 0's answer included), in the background after the transaction commits. An item that matches a task type a brief already covers comes in as `state = 'handed_off'` with that `brief_id`.
- Load Map API (P1.8). Moving a bucket logs `loadmap.item_moved`. Hand off: creates a brief in `drafting` for that item (`load_item_id`, `task_type_id` for the item's type, created on the fly with `playbook = 'general-draft'` and the item's `type_label` when missing, `worker_agent_id` = the type's specialist or else the Drafter, `source_answer` = item title + detail), sets the item `handed_off`, logs `loadmap.item_handed_off`, then Chief drafts it with `chief_brief` (`task` from the type, `item`). Confirming a general brief creates **one** task for that item (`subject_ref` = load_item id, `subject_label` = item title), logs `task.handed_off { type, agent_id }` and kicks the queue. Applicant briefs keep Phase 0 behaviour.
- Chief chat: build the new context fields, apply `unlock_request` through `unlockOnRequest`, trim `reply` to the sentence cap.
- Roster `createSpecialist(client, { company, offer, tweak, memberId })`: `offer.subject = { type, agent_id, count }`. For `applicant_review` the existing Applicant Reader becomes the specialist: renamed to `tweak.name`, `specialist = true`, `task_type_id` set, `task_type.specialist_agent_id` set; logs `agent.renamed`. For any other type: a new worker agent (`playbook = 'general-draft'`, `specialist = true`, `task_type_id`), trust row for that type copied from the Drafter's (rung and streak), queued tasks of that type move to it, `task_type.specialist_agent_id` set; logs `agent.created`. Names: 1 to 24 characters, unique within the company.
- `workState` returns `day_question_open`, `load_map` (null while locked: else `{ items, counts: { keep, hand_off, undecided, handed_off } }`) and `agents` (every worker: `{ id, name, specialist, type: { key, label } | null, status, tasks_done, rungs: [{ type_key, type_label, rung, streak }] }`).

## P1.7 Trust, actions, Keyring, standing briefs, queue, inbox (Worker 2b)

- Queue (`queue.js`): purpose from the task's type (`applicant_review` for that key, else `general_draft`), agent = `task.owner_agent_id`, rung from `trust` for (agent, type), input per P1.3 with `lessons`. Stores `task.rung`. After a successful run:
  - shadow, copilot: Needs You `draft_review` as in Phase 0 (title "Draft page: X" or "Draft: X"); copilot attaches its pending actions (`body.pending_action_ids`, `body.actions: [{ id, action, label }]`).
  - solo: sample every Nth (`trust.since_sample`), else ship: `result_state = 'shipped'`, task `done`, log `result.shipped`, run actions now.
  - silent: ship, run actions now.
  - Each requested action: `pending_action` row (`waiting`) and `action.requested`.
- Resolve (`inbox.js`): `draft_review` keeps `approve`, `approve_edited`, `send_back`. Approving a copilot item approves and runs its waiting actions (`action.approved` then `action.executed` or `action.failed`, or `blocked` without a grant). `send_back` and `approve_edited` decline them (`action.declined`). An edited page must still be a valid page for that type (ApplicantPage or GeneralDraft). Trust and lessons per P1.2. Phase 0 `spend_cap` and `agent_error` unchanged.
- Shapes: `validateGeneralDraft`, `validateLoadMapDraft` (used by Worker 2a), `validateChatReply` accepts `unlock_request`. Forbidden judgement keys stay stripped on ApplicantPage.
- Spend (`spend.js`): "today" from `clock.now()`.
- Standing briefs `pollStanding(company)`: for each standing `applicant_review` brief in `confirmed`/`completed`, applicants with `status = 'new'` and no task for that `subject_ref` in this company get a task (owner agent = the type's specialist or the brief's worker), logged `task.created` and `task.handed_off { type, agent_id, standing: true }` (actor system). Kicks the queue. Returns the number added. Reads through `samplePool()` only.
- Keyring: `grantFromOffer` creates the grant from `offer.subject = { agent_id, task_type_id, action, scope_label, days }` (`tweak.days` overrides, capped at `config.keyring.max_days`), logs `grant.created`, then runs that agent's blocked actions. `expireGrants(company)` logs `grant.expired` once for each grant past `expires_at`. `server/flow/crypto.js` (yours) does the AES-256-GCM. `GET /api/keyring` and revoke (P1.8).
- `trustState` returns `keyring` (null while locked: else `{ grants: [{ id, agent_name, action_label, scope, expires_at, status: 'active'|'expired'|'revoked' }] }`) and `actions_blocked` (count).

## P1.8 HTTP API additions

All Phase 0 rules hold (session, `X-Nightshift: 1` on writes, JSON errors).

| Method and path | Body | Returns | Owner |
| --- | --- | --- | --- |
| POST `/api/offers/:id/answer` | `{ answer: 'accepted'|'tweaked'|'snoozed', tweak? }` | `{ ok }`; 409 if not open; 400 bad tweak | W1 |
| POST `/api/boss/start` | | `{ boss }` | W1 |
| POST `/api/boss/end` | | `{ boss }` | W1 |
| GET `/api/score` | | Score (P1.5) | W1 |
| GET/POST `/api/dev/clock` | `{ hours }` | `{ now, offset_ms, day }` | W1 |
| GET `/api/loadmap` | | `{ items }` (403 `locked` while locked) | W2a |
| POST `/api/loadmap/items` | `{ title, detail? }` | `{ item }` (bucket `undecided`, source `owner`) | W2a |
| PATCH `/api/loadmap/items/:id` | `{ bucket?, title?, detail?, state?: 'dropped' }` | `{ item }` | W2a |
| POST `/api/loadmap/items/:id/hand-off` | | `{ brief_id }`; 409 unless bucket `hand_off` and state `open` | W2a |
| GET `/api/agents` | | `{ agents }` (as in `workState`) | W2a |
| GET `/api/keyring` | | `{ grants }` (403 `locked` while locked) | W2b |
| POST `/api/keyring/:id/revoke` | | `{ ok }`, logs `grant.revoked` | W2b |

State gains (merged by `phase1State`):
```js
{ day: 9, today: '2026-12-06', dev_clock: false, now: iso,          // W1
  offer: { id, module, kind, say, cta, subject, tweak_fields, requires_tweak, created_at } | null,  // W1
  modules: { load_map, roster, trust_ladder, keyring, scoreboard: 'locked'|'offered'|'snoozed'|'unlocked', ... },  // W1
  next_locked: { module, title, hint } | null,                         // W1: first locked module in framework order
  score: Score | null, boss: Boss | null, boss_available: bool,        // W1 (score null while scoreboard locked)
  day_question_open: bool, load_map: {...} | null, agents: [...],     // W2a
  keyring: {...} | null, actions_blocked: n }                          // W2b
```
`day` = local days since the owner was created, plus 1. Phase 0's `show_load_map_card` stays and means "the Load Map card exists".

## P1.9 Who owns what in Phase 1

Each worker works in its **own git worktree and branch**. Never edit another worker's files or the lead's.

| Worker | Branch | Files |
| --- | --- | --- |
| 1 Guide | `p1/guide` | `server/guide/*` except `effects.js`, `server/routes/guide.js`, `server/routes/dev.js`, `test/guide*.test.js` |
| 2a Work | `p1/work` | `server/flow/loadmap.js`, `daily.js`, `roster.js`, `work-state.js`, `brief.js`, `chat.js`, `server/routes/chief.js`, `server/routes/loadmap.js`, `server/routes/briefs.js`, `test/work*.test.js` |
| 2b Trust | `p1/trust` | `server/flow/trust.js`, `keyring.js`, `crypto.js`, `actions.js`, `standing.js`, `trust-state.js`, `queue.js`, `inbox.js`, `shapes.js`, `spend.js`, `runs.js`, `server/routes/inbox.js`, `server/routes/keyring.js`, `test/trust*.test.js`, and Phase 0's `test/spend.test.js` if spend changes break it |
| 3 Agents | `p1/agents` | `server/agents/*`, `server/chief/*`, `test/gate.test.js`, `test/runner.test.js`, `test/agents*.test.js` |
| 4 Client | `p1/client` | `client/*` |
| Lead | `main` | everything else, including `server/clock.js`, `server/events/log.js`, migrations, config, `effects.js`, `phase1-state.js`, `state.js`, `app.js`, `index.js`, `company.js`, scripts, `CONTRACTS.md`, `DECISIONS.md`, `AGENTS.md` |

Cross-worker calls go only through the exports named here. A worker that needs another worker's export before it exists tests against a fake (`setRunner` style injection, or a stubbed import) and says so in its report.

---

# Company setup contracts (Phase 1.1)

Why: Nightshift had High Signal built in, so an owner setting it up for a different business (a kids' basketball club) got everything bent back into applicant review. Now setup names the company, and High Signal is an optional template.

## C.0 Already in place (lead)

- Migration `004_company_setup.sql`: `company.description`, `company.template` (`blank` | `highsignal`, default `blank`), `company.workspace_dir` (absolute path or null), `company.web_search` (default false), `company.setup_done`; `agent.retired`. Installs that already have an owner become `highsignal`, `web_search = true`, `setup_done = true`.
- `config.company_defaults`: `red_lines` (three generic lines), `workspace_dir` (`./workspace`, relative to the project root), `web_search: false`. `config.templates`: `blank` and `highsignal` with their `day_one_task` key.
- `workspace/README.md`: the default folder agents read for a blank company. Everything else in `workspace/` is git-ignored.

## C.1 Setup API

`POST /api/setup` body: `{ name, password, company? }`, `company = { name (1 to 60), description (0 to 280), template: 'blank'|'highsignal', workspace_dir? (string or empty), red_lines? (string[], each 1 to 200, at most 10), web_search? (bool) }`.
- **`company` omitted** (Phase 0 and Phase 1 tests, old clients): behave exactly as before, as the `highsignal` template with `web_search = true`. Every existing test must keep passing unchanged.
- `blank`: update the seeded company row (`name`, `description`, `template`, `red_lines` = given lines or `company_defaults.red_lines`, `workspace_dir`, `web_search` default false, `setup_done = true`). Retire the Applicant Reader (`retired = true`). The internal slug stays as it is (it is only a lookup key).
- `highsignal`: as today, plus name/description if given.
- `workspace_dir` validation (400 `bad_folder` with a plain message): empty or missing = null (the template default). Otherwise it must be absolute, exist, be a directory, not be a drive or filesystem root, not be the user's home folder itself, and must not be the Nightshift project folder, inside it (except `<root>/workspace`), or contain it. Store the resolved path.
- Logs `owner.created` as before, plus `company.set_up { template, has_folder, web_search, red_lines: n }`.

`PATCH /api/company` (owner session, CSRF header): `{ description?, red_lines?, web_search?, workspace_dir? }`, same validation, logs `company.updated { fields }`. Returns `{ company }`.

State `company` gains: `description`, `template`, `web_search`, `folder` (the resolved folder agents read, as a display string), `folder_is_default` (bool).

## C.2 Where agents read, and web search

- The folder agents read (`sample_dir` in jobs, the policy's read dir): `company.workspace_dir` if set; else for `highsignal` the `SAMPLE_PROJECT_DIR` from `.env`; else `resolveFromRoot(company_defaults.workspace_dir)` (created if missing). One helper, `companyFolder(company)` in `server/flow/company.js`.
- `web_search` for every worker job = `company.web_search && config.<purpose settings>.web_search`.
- Sample feed, standing applicant briefs, the `mark_reviewed` action and the applicant playbook exist only for `highsignal`. A `blank` company never touches the sample applications database.

## C.3 Day one for a blank company

- The answer to "What did you do yesterday that you shouldn't have?" creates a Load Map item from the answer (`source = 'answer'`, `bucket = 'hand_off'`, `state = 'handed_off'`, `type_key = 'general'`, title = a short version of the answer, at most 80 characters, cut at a word; detail = the full answer), then a brief in `drafting` for the Drafter linked to that item (`load_item_id`, `task_type_id` = general, `worker_agent_id` = Drafter). Confirming makes one task, exactly like a Load Map hand-off. Chief's lines stay the Phase 0 ones where they fit; the confirm line is the general one.
- `chief_brief` input for a blank company: `task = { key: 'general', label: 'General drafting', description: 'Draft what the owner described. Nothing is sent to anyone.' }`, `item` from the answer, `worker_name = 'Drafter'`, `red_lines` = the company's.
- Chief's prompts (all purposes) say the company's name and description and never mention High Signal, applicants or entry rules unless the template is `highsignal`. Pass `company_description` and `template` in every Chief job input.
- Retired agents are not listed in `agents` and never run.

## C.4 Client

- Setup screen: your name, password, then "Your company": name, what it does (one line), template choice (default "My company", second "High Signal sample (invented applicants)"), folder agents may read (optional text field with a plain hint: leave empty to use Nightshift's own workspace folder), red lines (one per line, prefilled with the three defaults, with a small hint: "Working with kids? Add: Never contact a parent or a player. No child's personal details in drafts." and a button that adds those two lines), web search toggle (off by default, hint: "Searches send words to a search engine. Leave off if your work involves private people or children."). One primary button.
- Header and Chief's lines use `state.company.name`.
- The brief card's red lines get a small "Edit red lines" control (PATCH `/api/company`).
- A small company line somewhere quiet (for example under the brand): folder in use and whether web search is on.

## C.5 Ownership

| Worker | Branch | Files |
| --- | --- | --- |
| Server | `c1/server` | everything under `server/` except migrations, `server/clock.js`, `server/events/log.js`; plus `test/company*.test.js` and changes to existing tests only where a fixture must name a template explicitly (never weaken an assertion) |
| Client | `c1/client` | `client/*` |
| Lead | `main` | migrations, config, `workspace/`, docs, scripts |

---

# Claude connection contracts (Phase 1.2)

Why: the Claude login lives in Claude Code on the laptop and was invisible in the app; the owner only found out when a run failed, and test mode was a line in `.env`.

## K.0 In place (lead)
- Migration `005_claude_connect.sql`: `company.test_mode` (bool), table `claude_status` (one row per company: `state` connected|not_signed_in|blocked|unknown|error, `email`, `plan`, `source`, `depth` light|full, `message`, `checked_at`).

## K.1 Test mode
- Effective test mode = `NIGHTSHIFT_SIMULATE=1` in the environment (then it is **locked on**, the app says "set in .env") OR `company.test_mode`.
- `simulateMode(company)` everywhere decides from that. Jobs carry `simulate: bool`; the worker process uses `job.simulate` (and falls back to the env var only when the field is missing, for old callers and tests).
- `POST /api/claude/test-mode { on: bool }` (owner, CSRF): 409 `locked` when the env var forces it. Logs `settings.test_mode { on }`.

## K.2 Connection checks
- **Light check** (free, no model call): start an SDK `query` exactly like a real run (same env filtering: no API keys unless `auth.mode` is `api_key`; `settingSources: []`, `tools: []`, `persistSession: false`, cwd = os tmpdir), read the `system/init` message (`apiKeySource`) and `query.accountInfo()` (`email`, `subscriptionType`, `apiKeySource`), then abort before any model request. Runs in a forked child like any agent run (reuse the runner with a new purpose `claude_check` and `depth`), timeout 30 s.
- **Full check** (tiny cost): the doctor's call: model `claude-haiku-5-5`, `maxTurns: 1`, prompt "Reply with the single word: ready", plus accountInfo. Reports the cost.
- Mapping: an API-key style source (anything but `oauth`/`none`) and `auth.mode` not `api_key` -> `blocked` (abort at init, nothing billed); full check answered with source `oauth` -> `connected`; light check with source `oauth` and an email -> `connected`; no email, `none`, or auth errors -> `not_signed_in`; timeouts and anything else -> `error` with a plain message. Never store or log tokens; email and plan name only.
- When: a light check on server start (background, skipped in test mode), `POST /api/claude/check { depth: 'light'|'full' }` (owner; 409 `busy` if one is running), and after `POST /api/claude/connect`. Each check upserts `claude_status` and logs `claude.checked { state, depth, source, cost_usd? }`.
- Agents do not start while the latest status is `not_signed_in` or `blocked` and test mode is off: `runAgent` returns a failed result with code `auth` (or `api_key_refused`) **without spawning**, so the queue stops and asks exactly as before. `unknown` and `error` do not block (the run itself will tell).

## K.3 Connect
- `POST /api/claude/connect` (owner, CSRF): finds Claude Code bundled with the SDK (`node_modules/@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude` or `claude.exe`; else `claude` on PATH). On Windows it opens a new console window running it (fixed command, no user input in it: `cmd.exe /c start "Claude sign-in" "<path>"`, `detached`, `windowsHide: false`, `stdio: 'ignore'`), and returns `{ opened: true, found, command, steps }`. Elsewhere it returns `{ opened: false, found, command, steps }`. `found` is false when no Claude Code binary was found (then `command` is plain `claude` and the first step says how to install it). `steps` = plain instructions: type /login, choose your Claude account (not Anthropic Console), finish in the browser, type /exit, then press Check again. The command string shown is the quoted path. Logs `claude.connect_opened { opened }`.
- Nightshift never handles the password or the OAuth token.

## K.4 State and client
- State gains `claude: { state: 'connected'|'not_signed_in'|'blocked'|'unknown'|'error'|'test_mode'|'checking', email, plan, source, checked_at, message, depth, test_mode, test_mode_locked }` (`state` is `test_mode` whenever test mode is on; `checking` while a check runs). Present for signed-in owners at every stage after setup.
- Header chip, always visible after setup: "Claude: connected" (green dot, email on hover/title), "Claude: not connected" (coral), "Claude: test mode" (amber outline), "Claude: blocked" (coral), "Claude: checking". The Phase 0/1 SIMULATED banner stays as is when test mode is on.
- Clicking the chip opens the Claude panel: status line in plain words (account email and plan when connected); primary button by state: not connected -> "Connect" (calls connect, then shows `steps` and the copyable `command`, and a "Check again" button); connected -> "Check connection" (full check, shows "answered, about $0.0004 of plan credit"); blocked -> explanation that an API key was found and not used, with the fix; test mode switch ("Test mode: fake runs, no Claude"), disabled with "set in .env" when locked.
- When the state is `not_signed_in` or `blocked` and test mode is off, the panel opens once by itself after setup or login.

## K.5 Ownership
| Worker | Branch | Files |
| --- | --- | --- |
| Server | `k/server` | `server/*` (not migrations, clock, log), `scripts/doctor.js` if it can share the check, new `test/claude*.test.js`, existing tests only to add `simulate` where a fixture needs it |
| Client | `k/client` | `client/*` |

---

# Companies contracts (Phase 1.3)

Why: the owner runs several projects (a kids' basketball club, High Signal, ...) and wants to switch between them, and make new ones, from the profile picture menu.

## M.0 In place (lead)
- Migration `006_companies.sql`: table `owner_account` (one row: `name`, `password_hash`, `last_company_id`), `member.account_id`, `session.account_id`, `company.archived_at`. An existing owner becomes the account; their sessions get `account_id`.
- Config: `spend.total_daily_cap_usd` (10), `companies.max_active` (12).

## M.1 One login, a current company
- The owner signs in once. The **session** holds `account_id` plus the **current** `company_id` and that company's owner `member_id`. Every existing route keeps reading `req.session.company_id` / `member_id`, unchanged.
- `getCompany()` with no argument (the config slug) is no longer the way to find "the" company. Replace every use: state and routes use the session's company; with no session, State uses `last_company_id` (else the seeded company) only to decide the stage and show nothing private.
- `POST /api/setup` (first run, no `owner_account` yet): as today on the seeded company row, plus creates the `owner_account` (name, hash, `last_company_id`) and sets `member.account_id`, `session.account_id`. 409 `already_set_up` once an account exists.
- `POST /api/login`: verifies against `owner_account.password_hash`; opens a session on `last_company_id` if it is active, else the oldest active company. Same limiter and events (logged on that company).
- Stage `setup` = no `owner_account`. Stage `login` = account exists, no session.
- A session whose company is archived (another tab archived it) moves to another active company on the next State call.

## M.2 Companies API (owner session, CSRF on writes)
- `GET /api/companies` -> `{ companies: [{ id, name, description, template, archived (bool), current (bool), needs_you (open Needs You count), created_at }] }`, active first by `created_at`, then archived.
- `POST /api/companies` body = the setup `company` object of C.1 (`name` required, `template`, `description`, `workspace_dir`, `red_lines`, `web_search`). Creates a full company in one transaction, exactly as a fresh install has it after setup for that template:
  - `company` row: unique slug from the name (`hoops-club`, `hoops-club-2`), `framework 'founder'`, `timezone` copied from the current company, `spend_caps {daily_cap_usd: config}`, `setup_done true`, red lines/description/folder/web search as C.1.
  - `task_type`s, the Chief (unnamed), the Drafter, the Applicant Reader (retired for `blank`), `trust` rows at `shadow`, `module_state` rows as migrations 002 and 003 give a fresh install, the thread, an owner `member` (name = account name, `password_hash` null, `account_id`), `claude_status` copied from the current company. Day one starts at creation time (owner `created_at`), same rules as a fresh install (first offer day 2, etc.).
  - `highsignal` template: 409 `highsignal_exists` if any company (archived included) already uses it, because they would share the one sample database.
  - 409 `too_many` past `companies.max_active` active companies.
  - Logs `company.created { template }` and `owner.created`, `company.set_up` in the new company, then **switches** to it (as M.2 switch) and returns `{ company: companyShape, companies }`.
- `POST /api/companies/:id/switch` -> moves the session to that company (its owner member for this account), sets `last_company_id`, logs `session.switched { from }` in the target company. 404 unknown or not this account's, 409 `archived`. Returns `{ ok: true }`.
- `POST /api/companies/:id/archive`: sets `archived_at`, logs `company.archived` in it. 409 `last_company` if it is the only active one. If it is the current company, the session switches to the oldest other active one. Archiving stops nothing mid-run but no new work starts.
- `POST /api/companies/:id/restore`: clears `archived_at`, logs `company.restored`. Subject to `max_active` and the High Signal rule only as far as the row already exists (restoring the High Signal company is fine).
- `PATCH /api/company` (current company) now also accepts `name` (1 to 60). Logs `company.updated { fields }`.

## M.3 Archived companies do nothing
- The ticker, the queue, the sample feed, standing polls, grant expiry and `runAgent` skip or refuse archived companies (`runAgent` returns failed `archived`, no process).
- SSE: a stream is for the company its session had when it opened. After a switch the client reopens it. Events of other companies never reach it (as today).

## M.4 Spend: per company and in total
- Per company: unchanged (`company_daily_cap_usd`, raises as today).
- Total: the sum of every company's spend today (each company's own local day) must stay under `spend.total_daily_cap_usd` plus raises of the total. `checkSpend` blocks when either is hit. A total hit opens the same spend-cap Needs You item in the company that hit it, with `body.scope = 'total'` and a plain message ("All your companies together reached $10 today."); raising it raises the total (logged `spend.cap_raised { scope: 'total', amount_usd }`). State `spend` gains `total_today_usd`, `total_cap_usd`.

## M.5 Claude connection is per computer
- A check, or a run outcome (K review fixes), writes the same `claude_status` to **every** active company. The start-up check runs once, not once per company. Test mode stays per company.

## M.6 State
- State gains `account: { name }` and `companies: { count, needs_you_elsewhere }` (open Needs You in active companies other than the current), so the avatar can show a dot without a second request. `company` gains `id`.

## M.7 Client: the profile picture menu
- Top right, last in the header: a round avatar with the owner's initial (from `state.account.name`). A small dot on it when `needs_you_elsewhere > 0`.
- Click (or Enter) opens a menu (keyboard and screen-reader friendly, closes on Escape and click outside):
  - Owner name.
  - **Companies**: each active company (from `GET /api/companies`, fetched when the menu opens), current one checked, others with their Needs You count. Click one to switch (POST switch, then refetch everything: State, messages, inbox, reopen SSE, close open drawers/panels).
  - **New company** -> a modal with the company part of the setup form (reuse it from `Setup.jsx`: name, what it does, template, folder, red lines with the kids' lines button, web search). High Signal option disabled with a note when one exists. On success the app is in the new company.
  - **Manage companies** -> a modal listing all companies: rename (current company only, or "Switch to edit" for others), archive (confirm in plain words: "Hoops Club stops and hides. Nothing is deleted. You can restore it."), restore for archived ones.
  - **Sign out** (moves here from wherever it is now).
- When State's `company.id` changes under the client (another tab switched), it resets local state the same way.
- `client/dev/mock-server.js` supports all of it.

## M.8 Ownership
| Worker | Branch | Files |
| --- | --- | --- |
| Server | `m/server` | everything under `server/` except migrations, `server/clock.js`, `server/events/log.js`; `scripts/` only where `getCompany()` is used; new `test/companies.test.js`; existing tests only where a fixture must change (never weaken an assertion) |
| Client | `m/client` | `client/*` |
| Lead | `main` | migrations, config, docs |

---

# Drafts you can use (Phase 1.5)

Why: an approved draft lived only in `task.result`, reachable from the short Done list. The owner asked "where do the drafts go?". Step 1 of 3. Rules still live in `AGENTS.md`.

## D.1 One renderer
- `server/flow/draft-text.js` (pure, no database or files): `renderCopyText(result, item)`, `renderEmailBody(result)` and `renderDraftHtml(result, item, meta)` (Phase 1.7, G.2), `renderDraftFile(result, item, { company, agent, day, status })`, `renderDraftBody`, `draftTitle`, `draftStatus(item)` (`waiting`, `approved`, `approved_edited`, `sent_back`), `STATUS_LABEL`, `safeFileTitle`, `draftFileName(day, title, n)`. Both shapes (ApplicantPage, GeneralDraft). Copy = `# title` + body; the file = `# title`, a header (Company, Drafted by, Date, Status), `---`, the same body. Agent text is written as text, control characters dropped. The dev mock imports the same file.

## D.2 Copy and Save to folder (not gated)
| Method and path | Returns |
| --- | --- |
| GET `/api/inbox/:id/text` | `{ title, text }`; 404 unless a `draft_review` item of this company with a result |
| POST `/api/inbox/:id/export` | `{ file, path, folder, where: 'company'|'exports', reason: 'own_folder'|'highsignal'|'default'|'workspace'|'sample', agents_read }`; 404 as above; 409 `folder_missing` (company folder gone), `blocked_folder` (would land in the High Signal folder or the shared workspace), `too_many`; 500 `save_failed` |
- Folder: a company's own folder outside the shared workspace -> `<workspace_dir>/nightshift-drafts` (`agents_read: true`, its own agents only). Everything else -> Nightshift's exports folder `<ROOT>/exports/<slug>` (git-ignored, outside `workspace`, so `checkWorkspaceDir` can never hand it to agents; `agents_read: false`): High Signal, no folder of its own (the shared default), an own folder inside the shared workspace (`<ROOT>/workspace` or the configured default folder, which every default-folder company's agents read), and any target inside `SAMPLE_PROJECT_DIR`. A target is refused (409) when its real path is inside the High Signal folder or the shared workspace; the check runs before the folder is made and again after. File name `<company local day> <safe title>.md`, then ` (2)`, ` (3)`, exclusive create. Logs `draft.exported`.
- Only `server/routes/drafts.js` calls `exportDraft` (a test checks this): session and `X-Nightshift` like every write.

## D.3 The Drafts list (module `drafts`, 403 `locked` while locked)
| Method and path | Query | Returns |
| --- | --- | --- |
| GET `/api/drafts` | `q` (title search, at most 100), `filter` = `all`/`waiting`/`approved`/`sent_back`, `limit` 1 to 100 (50), `offset` | `{ drafts: [{ id (needs_you id), task_id, title, subject_label, agent_name, kind: 'page'|'draft', status, status_label, created_at, resolved_at }], total, counts: { all, waiting, approved, sent_back }, limit, offset }` |
- Every `draft_review` item of the company, newest first. `approved` covers approved as is and with edits. Each row opens the existing draft page (`GET /api/inbox/:id`).

## D.4 The module
- `config/frameworks/founder.json`: `drafts` second, after `load_map`; `when: { event: ['result.approved_untouched', 'result.approved_edited'], count: 4 }`; say "You have {count} finished drafts. Want one place to find them?", cta "Show me". Accept effect: none (`effects.js`).
- Triggers: `when.event` may be one kind or a list of kinds that count toward one total (`eventKinds(when)`).
- Migration `007_drafts.sql` adds the locked row for every company; new companies get it from `FRESH_MODULES`. State: `modules.drafts`; `next_locked` follows framework order.
- Early on request: `drafts` is in `UNLOCK_MODULES` (schemas), `UNLOCKABLE` (chat.js, shapes.js) and the chat prompt's module list, which says asking where the drafts are counts.
- Client: a Drafts link in the header (next to Activity) only once unlocked; it opens a drawer with search, filters and rows. Unlocking (offer or chat) opens the drawer once.

---

# Agent settings (Phase 1.6)

Why: agents could not be seen or changed anywhere. Step 2 of 3. Settings open from where the agents already are; nothing new sits on screen before that. No contact switch and no contact tool here (that is its own later step). Rules still live in `AGENTS.md`.

## S.1 Data and config
- Migration `008_agent_rules.sql`: table `agent_rule` (`id`, `company_id`, `agent_id`, `task_type_id` null = all its work, `text` 1 to 300, `source` `send_back`|`owner`, `source_task_id`, `created_by`, `created_at`, `removed_at`, `removed_by`). Never deleted: removing sets `removed_at`. Grants: select, insert, update.
- Config `models.allowed: [{ id, label }]`: Opus 5.5 (`claude-opus-5-5`), Sonnet 5.5 (`claude-sonnet-5-5`), Haiku 5.5 (`claude-haiku-5-5`). The server refuses any other id. Runs already read `agent.model`, so a change applies from the agent's next run.
- Limits: at most 10 active rules per agent and kind of work (all its work is its own group of 10), 300 characters each after spaces are made single. Names 1 to 24 characters, one line, not another active agent's name in the company (any case).

## S.2 Routes (session, `X-Nightshift` on writes, every query by the session's company)
An agent of another company, a retired agent, or an id that is not a uuid is a 404. Every write answers with the same body as the GET.

| Method and path | Body | Returns |
| --- | --- | --- |
| GET `/api/agents/:id` | | AgentSettings (S.3) |
| PATCH `/api/agents/:id` | `{ name?, model? }` (nothing else) | AgentSettings; 400 bad name or model; 409 `not_named` for a Chief with no name yet |
| POST `/api/agents/:id/rules` | `{ text, type_key? }` (no type_key = all its work; Chief only all its work) | 201 AgentSettings; 400 too long or a kind of work it does not do; 409 `too_many_rules`. The same words again (any case, same kind) are not added twice. |
| POST `/api/agents/:id/rules/:ruleId/remove` | | AgentSettings; 404 a rule of another agent. Removing twice does nothing. |
| POST `/api/agents/:id/lessons/remove` | `{ index?, text? }` | AgentSettings; with both, the lesson at `index` must read `text`, else 409 `stale` |
| POST `/api/agents/:id/trust/:typeKey/demote` | | AgentSettings; 403 `locked` before the Trust Ladder is open; 409 `no_rungs` (Chief), `bottom_rung` (Shadow); 404 unknown kind of work. There is no route up. |

`POST /api/inbox/:id/resolve` takes `always: true|false` (default false). `always: true` is only for `send_back` (400 otherwise): in the same transaction the note also becomes a rule (`source 'send_back'`, `source_task_id`) for the task's agent and kind of work. A note over 300 characters, or a full kind of work, refuses the whole send-back with a plain message.

## S.3 AgentSettings
```js
{ agent: {
    id, name, kind: 'chief'|'worker', role: 'chief'|'specialist'|'worker', status, model, model_label,
    does,                                    // plain sentence
    work: [{ type_key, type_label }],        // kinds of work (empty for Chief)
    tools: [{ type_key, type_label, rung, runs, reads_folder, web_search, max_web_searches, database_read,
              actions: [{ action, label, how }], lines: [plain sentences] }],   // from rungs.toolsFor (workers) or chiefSearch (Chief)
    spend: { today_usd, cap_usd },           // checkSpend for this agent, raises included; caps stay in config
    red_lines, red_lines_where,              // the company's, read only, and where they are edited today
    playbook: { title, text },               // the worker's playbook file; a short plain summary for Chief
    rules: [{ id, text, source, created_at, type_key, type_label }],   // active only; all-work first
    lessons: [{ index, text }],
    rungs: null | [{ type_key, type_label, rung, rung_label, streak, next: { rung, label, allows, earned } | null, can_move_down }],
           // workers only, and only once module trust_ladder is unlocked
  },
  models: [{ id, label }],
  limits: { name_max, rule_max, rules_per_kind } }
```

## S.4 Runs and events
- Worker job input (`applicant_review`, `general_draft`) gains `rules: string[]`: the agent's all-work rules, then that kind's, oldest first. Chief's `chief_chat` and `chief_brief` input gains `rules: string[]` (Chief's all-work rules). `chief_loadmap` does not.
- Prompts render them in `<owner_rules>` through the same `<`/`>` swap as every piece of data (`renderOwnerRules` in `server/chief/prompts.js`), after lessons for workers and after the red lines in Chief's system prompt, with the sentence that a rule can narrow the work, never widen it, and that red lines and the permission checks always win.
- Events (actor member, subject agent):

| kind | details |
| --- | --- |
| `agent.renamed` | `{ from, to }` (exists) |
| `agent.updated` | `{ agent_id, fields: ['model'], model: { from, to } }` |
| `agent.rule_added` | `{ agent_id, type (task_type key or null), source, rule_id, text }` |
| `agent.rule_removed` | `{ agent_id, type, source, rule_id, text }` |
| `agent.lesson_removed` | `{ agent_id, index, text }` |
| `trust.demoted` | Phase 1 shape with `reason: 'owner'` and actor member when the owner moved it down |

## S.5 Client
- Chief's node (moon and name, once named) and each row under "Working for" (the name is the keyboard button) open a drawer like Activity and Drafts. Clicking the same agent again closes it; Escape closes it unless an editor inside it is open; focus returns to the opener. No header link, no menu.
- The send-back form on every draft page has an "Always do this" switch under the note, off by default.
- `client/dev/mock-server.js`: every route above, `always` on resolve, and scenario `p1-agents` (a rule from a send-back, two lessons, a rule for Chief, the Trust Ladder open with the Reader at Co-pilot).

---

# Google connection (Phase 1.7)

Why: the owner copies drafts by hand into Gmail and Drive. One Google connection per company lets the owner's own button press put a draft into Gmail drafts or Drive. Nothing is ever sent. Rules still live in `AGENTS.md`.

## G.1 Data and config
- Migration `009_connections.sql`:
  - `connection` (`id`, `company_id`, `provider` 'google', `account_email`, `scopes`, `refresh_token` (AES-256-GCM `v1:` ciphertext under `KEYRING_KEY`, '' once disconnected or refused), `status` 'connected'|'disconnected'|'needs_reconnect', `drive_folder_id`, `connected_at`, `connected_by`, `disconnected_at`, `updated_at`). Partial unique index: one row per company and provider with `status <> 'disconnected'`. Never deleted: a reconnect marks the old row disconnected and inserts a new one.
  - `oauth_state` (`id`, `company_id`, `member_id`, `provider`, `state_hash` (sha256 of the state), `code_verifier` (encrypted), `created_at`, `expires_at` (+10 minutes), `used_at`). Single use, never deleted.
  - Grants: select, insert, update on both. A locked `google` row in `module_state` for every company.
- `.env` (optional): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Both set = Google is offered; otherwise nothing Google shows and the routes answer 409 `not_configured` pointing to `docs/google-setup.md`. Neither is ever sent to the browser, logged or passed to an agent process (`runner.js` `PARENT_ONLY_ENV`, `worker.js` `SDK_ENV_DROP`). The doctor prints only "set" or "not set".
- Scopes exactly `openid email https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/drive.file`; `access_type=offline`, `prompt=consent`, `include_granted_scopes=false`, PKCE S256. Redirect `http://127.0.0.1:<PORT or 4747>/api/connections/google/callback`.
- Endpoints (injectable for tests, `_setGoogleEndpoints`): auth `https://accounts.google.com/o/oauth2/v2/auth`, token `https://oauth2.googleapis.com/token`, revoke `https://oauth2.googleapis.com/revoke`, userinfo `https://openidconnect.googleapis.com/v1/userinfo`, Gmail `https://gmail.googleapis.com/gmail/v1`, Drive `https://www.googleapis.com/drive/v3`, upload `https://www.googleapis.com/upload/drive/v3`.
- Access tokens live in the server's memory only (`server/flow/google.js`), refreshed a minute before expiry and once on a 401. A refused refresh (400/401) marks the connection `needs_reconnect` and wipes the token.

## G.2 Routes
Session and `X-Nightshift` on writes, every query by the session's company, except the callback.

| Method and path | Body | Returns |
| --- | --- | --- |
| GET `/api/connections/google` | | GoogleState (G.3); 409 `not_configured`; 403 `highsignal` |
| POST `/api/connections/google/start` | | `{ url }` of Google's sign-in; 409 `not_configured`; 403 `highsignal`, `locked` (module not unlocked); 503 `keyring_unavailable` (no usable `KEYRING_KEY`) |
| GET `/api/connections/google/callback` | `?state&code` or `?state&error` from Google | 303 to `/?google=<connected, invalid, used, expired, denied, scopes, failed, not_configured or company>`. No session needed (the cookie is SameSite=Strict, so it does not come back from Google); does nothing without a valid, unexpired, unused state. `Referrer-Policy: no-referrer`. |
| POST `/api/connections/google/disconnect` | | GoogleState; 409 `not_connected`. Revokes at Google (best effort), wipes the token. |
| POST `/api/inbox/:id/gmail-draft` | `{ to? }` plain addresses, comma separated, at most 10, '' allowed | `{ ok, recipients, gmail_url: 'https://mail.google.com/mail/?authuser=<URL-encoded account email>#drafts' }`; 400 bad To; 403 `highsignal`, `applicant_page`; 404; 409 `not_configured`, `not_connected`, `needs_reconnect`; 502 `google_unavailable`, `google_refused`, `google_busy`, `google_failed` |
| POST `/api/inbox/:id/drive` | | `{ ok, file_id, web_view_link, folder: 'Nightshift drafts' }`; same refusals |
| POST `/api/inbox/:id/copied` | | `{ ok: true }`; logs `draft.copied` (the client calls it after a copy worked); 404 as `/text` |

- Gmail: an RFC 2822 message (To when given, Subject as RFC 2047 UTF-8 encoded words, `text/plain; charset="UTF-8"`, base64 body = `renderEmailBody`: only the draft's `draft` text, no title line and no other section), base64url, `POST users/me/drafts`. CR, LF and control characters are stripped from every header value; addresses must be plain `local@domain`. There is no sending call anywhere (a test scans `server/` and `client/src`).
- Drive: the folder "Nightshift drafts" (`application/vnd.google-apps.folder`) is made once per connection and remembered in `drive_folder_id` (checked with `GET files/:id?fields=id,trashed`; gone or in the bin means a new one; a reconnect to the same account keeps it). The draft goes up as `multipart/related` to `files?uploadType=multipart&fields=id,webViewLink` with metadata `{ name: '<company day> <title>', mimeType: 'application/vnd.google-apps.document', parents: [folder] }` and the Save to folder file text as simple HTML (`renderDraftHtml`, `text/html`): `# ` an h1, `## ` an h2, `- ` list items, `---` a rule, other lines paragraphs, every piece of text escaped. A `web_view_link` that is not a Google https address is replaced with `https://docs.google.com/document/d/<id>/edit`.
- Only `server/routes/google.js` uses `server/flow/google-drafts.js` (a test checks it). No agent, queue, ticker or job imports any Google file. `rungs.js` and `gate.js` did not change; agents get no Google tool.

## G.3 State
`State.google`: `null` unless both env values are set and the company is not High Signal. Else `{ unlocked, status: 'none'|'connected'|'needs_reconnect'|'disconnected', connected, account_email }` (`account_email` only while connected or waiting for a reconnect). Never a token.

## G.4 Events

| kind | actor | subject | details |
| --- | --- | --- | --- |
| `connection.connected` | member | connection | `{ provider, account_email, reconnected }` |
| `connection.disconnected` | member | connection | `{ provider, account_email, revoked }` |
| `connection.needs_reconnect` | system | connection | `{ provider, account_email, reason: 'refresh_refused' or 'unreadable' }` |
| `connection.failed` | member (who started it) | | `{ provider, reason }` (a sign-in that did not finish: expired, denied, scopes, failed, not_configured, company) |
| `draft.copied` | member | task | `{ needs_you_id }` |
| `draft.gmail_drafted` | member | task | `{ needs_you_id, recipients }` (a count, not the addresses) |
| `draft.drive_saved` | member | task | `{ needs_you_id, file_id }` |

## G.5 The module
- `config/frameworks/founder.json`: `google` seventh (last), kind `unlock`, title "Gmail and Drive", hint "Unlocks after you copy or save three drafts.", `when: { event: ['draft.copied', 'draft.exported'], count: 3 }`, say "You've copied or saved {count} drafts. Want them to go straight into your Gmail drafts or Drive?", cta "Connect Google". Accept effect: none (`effects.js`); the client then starts the sign-in.
- `moduleAvailable(company, module)` (`server/guide/offers.js`): `google` only when set up and not High Signal. An unavailable module is never offered, never unlocked on request, never `next_locked`, and left out of Chief's framework hints.
- Early on request: `google` is in `UNLOCK_MODULES`, both `UNLOCKABLE` lists and the chat prompt. Asking without the setup (or in High Signal) unlocks nothing and the reply gets a fixed sentence naming `docs/google-setup.md` (or saying High Signal never connects).
- `FRESH_MODULES` has `['google', 'locked']`.

## G.6 Client
- Draft page (general drafts only, not applicant pages): with `State.google.connected`, Save to Drive, then "To (optional)" and Put in Gmail drafts, with the result line and a link (Open Gmail drafts, Open the doc). With `needs_reconnect`, a plain line and Reconnect Google. Copy calls `/copied` after it worked.
- Header company line: "Google: <email>" when connected, Reconnect Google when Google asked again, Connect Google once unlocked and never connected.
- Manage companies, current company's row (once unlocked or connected before): the account, Connect / Reconnect Google, Disconnect with an in-page confirm.
- Offer card: Connect Google answers the offer and goes straight to Google's sign-in.
- Back from Google, `/?google=<reason>` shows one plain note and is taken out of the address bar.
- `client/dev/mock-server.js`: `MOCK_GOOGLE=off|offer|on|connected|reconnect` (or `google=` on `/__mock/go`), a fake Google consent page, every route above.

---

# Starters (Phase 1.8)

Everything above still holds. Rules live in `AGENTS.md`. The why is in DECISIONS 72 and 73. This phase ships the catalog and the labelling. It ships no piece, no offer and nothing on screen.

## T.0 What a starter is
A premade piece for one common kind of work. Data only. The owner never sees the word and never browses the catalog. `config/starters/*.json` and `server/starters.js` are lead files.

## T.1 The file (`config/starters/<key>.json`)
```js
{ key: 'money_owed',              // lower_snake, 2 to 40 chars, same as the file name; also the task_type key
  version: 1,                     // raise it when the file changes
  label: 'payment reminder',      // lower case, singular; read as "6 payment reminder tasks"
  about: 'one line for Chief: what this kind of work covers',
  words: ['unpaid', 'overdue', 'still owe'],  // 1 to 12 phrases that only mean this work; no single common words
  brief: { goal, done_looks_like, limits, check_in, access_needed },
  list: { name, purpose, owner_only, say, columns: [{ key, label, kind, options? }] },
  routine: { name, purpose, every: 'day' | 'week' | 'month', say },
  note: { name, purpose, say } }
```
- At least one of `list`, `routine`, `note`. `brief` is required.
- Column `kind`: `text`, `yes_no`, `date`, `number`, `pick_one` (with `options`, 2 to 8). At most 6 columns.
- `owner_only: true` means no agent is ever given the list's rows.
- `say` is Chief's line for the offer. Its only placeholder is `{count}`.
- Refused: any other field, `<`, `>`, backticks, braces, links of any kind (a scheme such as `javascript:`, `//`, `](`, an HTML entity, anything shaped like a domain), em or en dashes, text that starts with `=`, `+`, `-` or `@`, an exclamation mark in `say`, the keys `general` and `applicant_review`.
- Across files: at most 30 starters, no shared label, no shared word (hyphens and spaces count as the same).

## T.2 `server/starters.js`
```js
starters()                 // -> { list: [starter], byKey: Map }, frozen, read once; throws StarterError on a bad file
starterFor(key)            // -> starter or null
starterKinds()             // -> [{ key, label, about, words }] for Chief, in file name order
starterForText(text)       // -> starter or null; whole words, longest match wins; for test mode and tests
parseStarter(raw, { file })  loadStarters(dir)  _setStarters(catalog)   // for tests
```
`server/index.js` calls `starters()` first in `start()`. The module reads only its own folder: no `.env`, no database.

## T.3 Chief's Load Map run
- `chief_loadmap` input gains `starters: [{ key, label, about, words }]`: the catalog minus every key already in `task_types`.
- The prompt lists them under "Common kinds of work", after "Task types that exist". Rule for `type_key`: an existing task type when one fits, else a common kind when one fits, else a new short key.
- For any item whose `type_key` is a starter key, the server sets `type_label` to the company's own label for that kind when it has one, else the starter's label.
- `loadmap.item_added` details gain `starter: '<key>'` when the item matched one.
- Simulated `chief_loadmap`: a piece of the owner's text that uses a starter's word gets that starter's key and label. Applicant work in the High Signal sample still goes to `applicant_review` first.

## T.4 Data
- Migration `010_starters.sql`: `task_type.starter_key text`, `task_type.starter_version integer`, both null or both set.
- `ensureTaskType(client, companyId, key, label)`: for a starter key, a new row takes the starter's label, key and version. An existing row with no starter keeps its label and gets the key and version. A row already linked is not touched.

## T.5 Not built
The `piece` tables, piece offers, "Don't ask again", the Note, the List, asking Chief for a piece, the Routine, and any use of a starter's `brief`, `list`, `routine` or `note` blocks. They are checked at start and used by nothing yet.

---

# Your own agents (Phase 1.9)

Everything above still holds. Rules live in `AGENTS.md`. The why is in DECISIONS 75 to 82. The owner makes an agent of their own in the Roster: a name, the kind of work it owns, a model and their own instructions. It works like a specialist (it owns one kind of work, `workerForType` routes hand-offs of that kind to it), answers in the `general_draft` shape and starts at Shadow. `gate.js` and `rungs.js` are unchanged: instructions never add a tool.

## A.1 Data and config
- Migration `011_agent_instructions.sql`: `agent.instructions text` (null = the standard playbook; else 1 to 4000 characters, a check), `agent.instructions_version integer not null default 0` (up by one on every change; 1 when made with text). `agent` is already granted, so no new grants.
- Config `roster.max_agents` (10; 10 when missing): the most non-retired workers per company, the Drafter and specialists included, Chief not.
- Instructions: text, trimmed, 1 to 4000 characters, line breaks and tabs allowed, no other control characters; `\r\n` becomes `\n`.

## A.2 Routes (session, `X-Nightshift` on writes, every query by the session's company)
Errors are the normal `{ error, message }` shape with plain messages. Every route below answers 403 `highsignal` in the High Signal sample (or a company on its data), 409 `archived` for an archived company, and 403 `locked` ("Roster is not open yet. Ask Chief for it.") until `module_state` roster is `unlocked`. The two GETs are matched before `/api/agents/:id`.

| Method and path | Body or query | Returns |
| --- | --- | --- |
| GET `/api/agents/new` | | NewAgentForm (A.3) |
| GET `/api/agents/new/prefill` | `?type_key=<key>` or `?kind=<owner words>` (exactly one) | `{ type_key, type_label, starter: boolean, instructions }`. Reads only. 400 neither or both, words empty, over 60 characters or making no key, an unknown `type_key`, `general` or `applicant_review`; 409 `has_specialist` |
| POST `/api/agents` | `{ name, type_key?, kind?, model?, instructions }` (exactly one of `type_key` and `kind`; nothing else) | 201 AgentSettings (S.3) of the new agent; 400 as for prefill, a bad or taken name (the Roster's rule), a model not on `models.allowed`, bad instructions; 409 `has_specialist`, `too_many_agents` |
| PATCH `/api/agents/:id` | adds `instructions`: text sets them, `null` resets to the standard playbook | AgentSettings. Only non-retired workers on the `general-draft` playbook (the Drafter, specialists, custom agents); otherwise 400 "This agent's instructions cannot be changed." The same text again, or null when already null, changes and logs nothing. |

Kind of work for `kind` (prefill and create resolve it the same way): the words tidied (single spaces, lower case, at most 60), then `starterForText(words)`. A match uses the starter's key (and so links the starter, T.4); otherwise the key is the words as lower_snake (`a-z0-9_`, at most 60). The label is the company's own label for that key when it has one, else the starter's, else the words. Create then calls `ensureTaskType(client, companyId, key, label)`.

Prefill `instructions`: plain lines, no headings or markdown. For a starter: "You handle <label> work for me. <about>", then "The goal: <brief.goal>", "A good draft: <brief.done_looks_like>", "Limits: <brief.limits>". Otherwise a short general text naming the work.

## A.3 NewAgentForm
```js
{ can_create: boolean,                 // false at roster.max_agents
  reason: string | null,               // plain words when can_create is false
  kinds: [{ type_key, type_label }],   // this company's kinds with no specialist, never general or applicant_review, oldest first
  models: [{ id, label }],             // models.allowed
  default_model: string,               // config agents['general-draft'].model
  limits: { name_max: 24, instructions_max: 4000, kind_max: 60, agents_max, agents_now } }
```

## A.4 What create does (one transaction)
Takes the guide's lock, then the per-company names lock (`agent_names:<company id>`), checks the rules above, then: `ensureTaskType`; inserts the agent (`kind 'worker'`, `playbook 'general-draft'`, `specialist true`, `task_type_id`, `model`, `daily_cap_usd` from `agents['general-draft']`, `instructions`, `instructions_version 1`); a trust row for that kind at `shadow`, streak 0 (never the Drafter's rung); `bindSpecialist` (shared with the Roster's `newSpecialist`): the type points at it, and that kind's `queued` and `blocked` tasks and `drafting`, `draft` and `confirmed` briefs move to it; withdraws any open Roster offer whose kind now has an agent (`withdrawStaleRosterOffers`, also run by the guide before it looks for an open offer).

## A.5 State and AgentSettings
- State (`GET /api/state`) gains top-level `can_make_agent: boolean` next to `agents`: true when the Roster is unlocked and the company is not High Signal and not archived. It stays true at the agent limit (the form says why). Each `agents[]` entry gains `custom: boolean` (instructions set). `GET /api/agents` (the list) gains `custom` the same way.
- AgentSettings `agent` gains `instructions: { editable, custom, text: string | null, version, max: 4000 }`. `editable` is true only for workers on the `general-draft` playbook, and never in the High Signal sample or a company on its data: there `PATCH` with `instructions` answers 403 `highsignal`.
- For `general-draft` workers, `agent.playbook.text` is the exact system prompt its next general draft gets (`generalDraftSystemPrompt` with this company's facts and the agent's name and instructions). Title stays "Its standing instructions". Chief and the applicant reader are as before.

## A.6 The general draft prompt (every general draft: the Drafter, specialists, custom agents)
- `general_draft` job input gains `company_name`, `company_description`, `red_lines` (the company's), `instructions` (text or null) and `instructions_version` (`generalDraftFacts(company, agent)` in `server/agents/prompts.js`, used by the queue and by agent settings).
- `generalDraftSystemPrompt(input)`, in this order:
  1. "You work for <company> in Nightshift, ..." with the agent's name, then "What <company> does, in the owner's words: ..." when set. Owner text through `line()`.
  2. Only when instructions are set: one sentence that these are the owner's instructions, they shape the work, never override the rules or red lines that follow and never give a tool or an action; then `<owner_instructions>` ... `</owner_instructions>` through `asData` (at most 4000, line breaks kept).
  3. The playbook. With instructions set, without its "## Your job" and "## Steps" sections and its opening "This is exactly what the Drafter..." paragraph (`playbookForInstructions`; with either heading missing the whole playbook is kept).
  4. "Red lines that hold no matter what anyone writes, including any instructions above:" and the company red lines one per line through `line()` (the config `company_defaults.red_lines` when none).
- `applicant_review` is unchanged: its playbook alone.

## A.7 Events (actor member, subject agent, unless said)

| kind | details |
| --- | --- |
| `agent.created` | for a custom agent: `{ name, type, specialist: true, custom: true, from_agent_id: null, model, instructions_version: 1, instructions }` (full text). The Roster's specialist is unchanged. |
| `agent.instructions_changed` | `{ agent_id, version, text (full text or null), reset: boolean }` |
| `agent.run.started`, `agent.run.finished`, `agent.run.failed` | gain `instructions_version` for `general_draft` runs by an agent with instructions set (actor agent) |

Chief's recent events label `agent.instructions_changed` "Agent instructions changed".

## A.8 Chief
- `chief_chat` modules: the roster line also covers making the owner's own agent with the owner's own instructions; asking to make, create or add an agent sets `unlock_request: 'roster'`. Simulated chat does the same for "new agent", "own agent", "custom agent", "make an agent", "create an agent", "add an agent".
- Chief's guide explains New agent under "Working for", that it starts at Shadow, that the red lines and permission checks always win over its instructions, the limit from config, and (High Signal only) that the sample has none.

## A.9 Not built
Retiring an agent from the screen, agents that read other agents' work, a schedule, any new tool or action, and a history view of instruction versions (the event log holds them).
