# Nightshift Phase 0: build contracts

Interfaces between the parts of Nightshift. The lead wrote this and workers build against it. If something here is wrong or missing, say so in your report.

## 0. Rules

Standing rules live in `AGENTS.md` and nowhere else. Read it first. This file only describes interfaces.

Files only the lead edits: `AGENTS.md`, `CLAUDE.md`, `CONTRACTS.md`, `DECISIONS.md`, `package.json`, `server/env.js`, `server/config.js`, `server/db/pool.js`, `server/events/log.js`, `server/db/migrations/*`, `sample/highsignal/*`, `config/*`, `test/helpers/testdb.js`. Each worker owns the files listed for it in section 9.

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
| POST `/api/chief/message` | `{ text }` (1 to 2000 chars) | 202 `{ ok }`. In `ask` it is the answer and starts the brief draft. In `brief_review`/`working`/`results` it is free chat. 409 `busy` in `drafting` or while a chat reply is pending. |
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
