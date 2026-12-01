# Nightshift

A local dashboard where you hand work to AI agents and review what they draft.
Phase 0: you, Chief, one brief, and one worker that drafts applicant review pages for High Signal.

## The three commands

```
npm install
npm run doctor
npm start
```

Then open http://127.0.0.1:4747

## What `npm start` does

1. First run only: finds your PostgreSQL install, creates Nightshift's own database cluster in `.pgdata` (port 5433, or the next free port), creates the roles and databases, loads six sample applicants, and writes `.env` with fresh random passwords.
2. Starts that database if it is not running.
3. Applies any new database migrations.
4. Builds the web client if it is missing or out of date.
5. Starts the server on 127.0.0.1 only.

Ctrl+C stops the server and the database cleanly.

Nightshift never touches your system Postgres or its `postgres` password. It only borrows the programs.

## First run walk-through

1. Create the owner: your name and a password (8+ characters).
2. Name Chief.
3. Chief asks what you did yesterday that you shouldn't have. Answer in a sentence.
4. Chief drafts a brief. Read the five fields, edit anything, then press **Confirm brief**.
5. The worker reads each applicant. Drafts land in **Needs You**. Open one, read it, then approve, edit or send it back.

Approving a page approves the draft, not the applicant. Nothing is sent to anyone.

## The first week (Phase 1)

Nothing new shows on day 1. From day 2, Chief makes at most one offer a day, and each one unlocks the next piece:

1. **Load Map.** Everything still on you, sorted into keep or hand off. Hand an item off and the Drafter writes a first draft.
2. **Drafts.** After four finished drafts (approved as is or with your edits): one list of every draft, with search and filters. A Drafts link appears in the header.
3. **Roster.** After five hand-offs of one kind, you name a specialist for it. Once the Roster is open, New agent under "Working for" makes an agent of your own: a name, the kind of work it owns in your own words, a model and your own instructions. It starts at Shadow, and the red lines always win over its instructions (not in the High Signal sample).
4. **Trust Ladder.** Five untouched approvals in a row earns a promotion: Shadow, Co-pilot, Solo, Silent. One edit or send-back drops a rung.
5. **Keyring.** From Co-pilot up, an agent can ask to mark an applicant reviewed. The first time that needs access, Chief asks you for a scoped grant (status only, 7 days). Agents never hold the login; Nightshift does the change itself.
6. **Scoreboard.** After seven active days: the week's score and your first afternoon offline.
7. **Gmail and Drive.** After you copy or save three drafts (only once Google is set up, see below).

Every draft page, from the first draft, has **Copy** (the draft as plain text) and **Save to folder** (a .md file in `nightshift-drafts` inside your company's own folder, where its agents can read it later; with no folder of its own, and for High Signal, in Nightshift's own `exports` folder, which agents never read and which is never the High Signal folder). The page shows the full path. Nothing is overwritten and nothing is sent anywhere.

**Gmail drafts and Save to Drive (optional).** With a one-time setup in your own Google Cloud project (follow [docs/google-setup.md](docs/google-setup.md), then add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to `.env` and restart), each company can connect a Google account. Its draft pages then get **Put in Gmail drafts** (a draft in your Gmail, with an optional To; Nightshift never sends it, you press Send in Gmail) and **Save to Drive** (a Google Doc in a "Nightshift drafts" folder). Only your own button press reaches Google; agents never can. Applicant pages and the High Signal sample never go to Google. Connect, Reconnect and Disconnect are in Manage companies. Open Nightshift at http://127.0.0.1:4747 (not localhost) so Google's sign-in comes back to your session. Without the setup, nothing Google shows.

Click Chief, or an agent's row under "Working for", to open its settings: rename it, pick its model (Opus 5.5, Sonnet 5.5 or Haiku 5.5), see its tools, today's spend and its playbook, add or remove your own rules for it, remove a wrong lesson, and (once the Trust Ladder is open) move it down a rung. When you send a draft back, **Always do this** keeps your note as a standing rule for that agent on that kind of work.

Chief asks the daily question again each morning. Ask Chief for any piece by name to unlock it early. You can also ask Chief anything about the app or what to do next; end it with a question mark if the morning question is still waiting, so it is not taken as your answer. Two invented applicants arrive in the sample data each day.

To try the week in minutes, add `NIGHTSHIFT_DEV_CLOCK=1` to `.env`. A DEV CLOCK control appears in the header (+4 h, +1 day). Remove the line for real use.

## Swap in the real High Signal data later

Change two lines in `.env`:

```
SAMPLE_PROJECT_DIR=C:\path\to\the\real\highsignal\folder
SAMPLE_DATABASE_URL=postgres://<readonly user>:<password>@<host>:<port>/<database>
```

The real database needs a read-only role (SELECT only) and an `applicant` table, or a view with the same columns as `sample/highsignal/schema.sql`. Restart with `npm start`.

## Claude login

Phase 0 runs agents on the Claude plan login on this machine.

- `npm run doctor` checks the login with one tiny test call and tells you which credential answered.
- If it reports an auth failure, sign in to Claude Code in VS Code, or run `claude` in a terminal and type `/login`.
- Nightshift ignores `ANTHROPIC_API_KEY` and stops a run if Claude Code tries to use any API key. The doctor still wants the variable unset.
- If your plan hits its usage limit, the queue stops and a card in Needs You says so. Press Retry after the limit resets. Nothing switches to an API key or paid extra usage by itself.
- Agent SDK usage on a plan draws from a monthly Agent SDK credit, separate from your chat limits.

## Spend caps

Daily caps live in `config/nightshift.config.json`: a company cap, a cap per agent, and a max per run. When a cap is hit, work pauses and a card in Needs You lets you raise it for today.

## Simulate mode

Add `NIGHTSHIFT_SIMULATE=1` to `.env` to fake agent runs. For checking the UI only. Every simulated run is labelled SIMULATED and a banner stays on screen. Remove the line for real runs.


## Troubleshooting

- **Postgres programs not found.** Add `PG_BIN=C:\Program Files\PostgreSQL\17\bin` to `.env` (use your version number).
- **Port busy.** Another program holds the database port. Change `PGPORT` and the port in the three URLs in `.env`, or stop that program. The web port is `PORT` (4747).
- **"lock file already exists" or "nothing answers".** Postgres was cut off by a crash or power loss. If no `postgres.exe` is running, delete `.pgdata\postmaster.pid` and start again.
- **Project inside OneDrive.** Sync can lock database files. Keep the project in a folder OneDrive does not sync.
- **Start over from scratch** (deletes all Nightshift data): run `npm run db:stop`, delete the `.pgdata` folder and the `.env` file, then `npm start`.
- **Database log:** `.pglog/postgres.log`.

## Rules

Standing rules (red lines, how agents work on this repo, sign-in and spend) live in `AGENTS.md` and nowhere else.

## Where things live

```
scripts/          start, setup, doctor, db-start, db-stop
server/           Express API, flow, auth
server/agents/    agent runner, permission gate, playbooks
server/db/        connection pools, migrations, migrate.js
client/           React app (built to client/dist)
config/           nightshift.config.json (models, caps, auth mode)
AGENTS.md         standing rules (CLAUDE.md imports it)
DECISIONS.md      choices made along the way
sample/highsignal sample applicants and entry rules
.pgdata/          Nightshift's own database (git-ignored)
.env              passwords and URLs (git-ignored, never share)
```

## Tests

```
npm test
```

Tests need the database running (`npm run db:start`).
