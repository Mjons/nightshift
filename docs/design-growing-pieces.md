# Growing pieces: a design proposal

For Michael. About ten minutes. A proposal for a later phase; nothing here is built.

## Michael's decisions (2026-11-28)

1. **Option (a): rules decide, the model only names.** The added sentence is now in AGENTS.md, Principle 4.
2. **Three shapes:** List, Routine, Note.
3. **The Note is built first**, not the List. The first slice in section 9 is replaced by: one Note, offered after three send-backs or edits on one kind of work, prefilled with the owner's own notes, read by every draft of that kind of work. The List moves to the second slice.

Questions 3 to 10 in section 10 are still open. This stays a proposal for a later phase; nothing here is built yet.

## Lead's notes (read these first)

Written by an Opus 5.5 worker, reviewed by the lead. The claims about the code were spot-checked and hold. Two things the doc does not say:

1. **Step 2 (the Agents panel) already builds half of the Note.** The "Always do this" switch on a send-back makes a standing rule for one agent. The Note in this doc is the same idea for one kind of work, shown as its own card. Step 2 will store rules so they can become Notes later without redoing the work.
2. **I would build the Note first, not the List.** The doc's first slice offers a List after any three hand-offs of one kind, with default columns Who, Done, Note. Without the "about a group" label, which the doc pushes to a later slice, that offer will often miss: three "email the parents" hand-offs do not need a table. The Note's signal (three send-backs or edits on one kind of work) needs no label from the model, the owner's own words fill it, and step 2 has already built its storage. If you want the List first anyway, the "about a group" label should be in the first slice.

## 1. The recommendation

Yes, Nightshift can grow new pieces with the user, and it should do it like this:

- **Three shapes, not four.** A **List** (rows with a few columns, such as "Payments": who, paid, note), a **Routine** (the same hand-off on a clock, such as "draft the parent update every Monday"), and a **Note** (a short page of the owner's own rules that agents read, such as "How I want parent emails"). The lead's tracker, checklist and saved list are all the same thing: a List.
- **Each signal in the log points to one shape.** Plain rules decide when an offer is made *and* which shape it is. The same kind of work on three separate weeks means a Routine. Three send-backs or edits on one kind of work means a Note. Work that keeps pointing at the same group of people or things means a List.
- **The model names it, from the owner's own words, and the owner can change the name before saying yes.** The name, and for a List the column names, are wording. Wording is the model's job.
- **The model never decides whether there is an offer or when.** I recommend keeping the rule "Rules lead, the model speaks", with one sentence added to say openly what the model already does today: it labels the owner's work. Details in section 5.
- **Build first:** one List grown from repeated hand-offs of one kind of work, which the agents doing that work can read. No new model call, no new agent tool, no change to the permission gate.

## 2. What the user experiences

### The basketball club ("Basketballers")

**Day 3.** The owner answers Chief's morning question: "chased parents for fees again." It lands on the Load Map as "Collect money from the remaining kids", marked hand off. The Drafter writes a reminder. It waits in Needs You. Nothing is sent.

**Days 6 and 10.** Two more hand-offs of the same kind: "Remind the U12 parents who still owe", "Fees for the spring camp".

**Day 11, morning.** Chief, in the thread:

> That's three times this month you've handed me money chasing. Want a list of who has paid? I'd use it when I draft the reminders.

The offer card shows the name **Payments**, three columns (**Child**, **Paid**, **Note**), and three buttons: **Make it**, **Not now**, **Don't ask again**. The name and the columns can be edited right there.

The owner presses **Make it**. A card called **Payments** slides out of Chief and settles in the left column, under the Load Map. It is empty, with one line: "Add the kids, or paste a list." The owner pastes 14 names.

**A week later.** Nine rows are ticked Paid. The owner hands off "remind the rest". The Drafter's draft names the five who have not paid, because it read the list. The draft waits in Needs You like any other. The owner never saw the words "module", "List" or "shape".

**If the owner says Not now:** Chief says "Fine, I'll leave it." The offer can come back in 3 days, as today.
**If the owner says Don't ask again:** Chief says "Got it. Ask me for a list any time." That offer never comes back for money chasing.

**If the owner asks for something Chief has not offered:** "Can you keep track of who brings snacks each game?" Chief replies "I can make a list called Snack rota: Game, Family, Done. Look right?" with the same card. One press and it is there. Asking always works, any day, and does not use up the day's one offer.

### High Signal (applicant review)

**Days 2 to 8.** The Applicant Reader drafts review pages. The owner sends three back with notes: "say where the funding number came from", "don't guess the city", "quote the source for the award".

**Day 9.** Chief:

> You've sent back three pages this week, all about claims with no source. Want a short page of your rules that the Reader follows on every draft?

The card shows a Note called **How I want applicant pages**, already holding the three notes, word for word, as three lines. The owner tidies one line and presses **Make it**.

**A week later.** The Note sits in the left column. Under its title: "Read on 23 drafts." Send-backs for sources have stopped. The owner adds a fourth line. This is the agent's existing "lessons" made visible and owned by the owner, instead of hidden in the database.

**The owner asks:** "Can I keep a list of applicants I want to call back?" Chief: "I'll make a list called Call back: Applicant, Why, Called. Only you see it. The Reader never reads it." It is owner-only because it records a decision about people, and no agent accepts, rejects, ranks or contacts an applicant. Chief cannot call anyone, and the list has no button that does.

## 3. The shapes

| | List | Routine | Note |
|---|---|---|---|
| In plain words | A small table you keep | The same hand-off, on a schedule | Your own rules for one kind of work |
| Example | Payments, Snack rota, Call back | "Every Monday, draft the parent update" | "How I want applicant pages" |
| What it shows | Rows and up to 6 columns. Column kinds: text, yes/no, date, number, pick-one | When it runs next, the last 5 results, Pause | A short page of plain lines, and how many drafts read it |
| What it stores | One row per thing, in its own table | A schedule and a standing brief | Up to about 4,000 characters of text |
| What feeds it | The owner types or pastes. Agents may **propose** row changes (later slice), which the owner approves in Needs You | A clock | The owner types. Send-back and edit notes are offered as lines to add |
| What agents may do | Read it, if it is linked to the work they do | Nothing new. Each run is an ordinary hand-off at the agent's own rung | Read it on every draft of that kind of work |

**Why these three.** They match the three things owners do over and over in the log: point at the same group of things (List), do the same work on a rhythm (Routine), and correct the same mistake (Note). A checklist is a List with a yes/no column. A saved list is a List. A tracker is a List with a status column. One shape with good column kinds covers all of them and is one panel to build, not three.

**Left out, on purpose:**
- **Forms and anything that takes input from outside.** That is a door into the machine, and text from outside is data.
- **Calendars, reminders by email or text, anything that sends.** Outward. Red line.
- **Charts and dashboards.** The Scoreboard covers this for now. A count on a List ("9 of 14 paid") is enough.
- **Formulas, links that run, automations with "if this then that".** That is a way for a piece to act. A piece never acts.
- **File storage.** Agents already read the company folder.

**Existing pieces, honestly:**
- **The standing applicant brief is already a Routine**, fed by new applicants instead of a clock (`server/flow/standing.js`). Routines should reuse it.
- **`agent.lessons` is already a Note**, just hidden (`server/flow/trust.js` keeps the last 10). The Note shape makes it visible and the owner's.
- **The Load Map is a List** with special buttons (hand off, keep). Keep it hand-built; its hand-off logic in `server/flow/loadmap.js` and `brief.js` is real work, not display.
- **The Drafts list** (being added now) is a view of agent results, not owner data. Keep it hand-built.
- **Roster, Trust Ladder, Keyring** are controls over agents and access. They must stay hand-built and must never become a shape. A user-grown piece must never be able to change a rung or grant access.
- **Scoreboard** is a computed view. Keep it hand-built.

## 4. How a pattern is spotted and offered

### The rules

All of these are plain rules over the event log, written in the framework file next to today's five entries, and run by the guide engine (`server/guide/engine.js`, `triggers.js`), which stays free of model calls.

| Signal | Rule | Offers |
|---|---|---|
| Same kind of work, on a rhythm | `task.handed_off` by the owner, same type, in 3 different weeks within 6 weeks | Routine |
| Work that points at a group | 3 hand-offs by the owner of one type within 30 days, where Chief's Load Map run marked at least 2 of them as "about a group" (see below) | List |
| The same correction | 3 of `result.sent_back` or `result.approved_edited` on one type within 14 days | Note |
| The same question to Chief | 3 chat questions Chief labelled with the same topic within 14 days | List or Note, depending on the topic label (later slice) |
| Items sitting on keep | Not used to grow a piece. It is a nudge to hand off, which the Load Map already does | Nothing new |

Only the owner's own hand-offs count. Today `standing.js` also logs `task.handed_off` as the system for every new applicant; those must not count, or High Signal would get a "list" offer from its sample feed alone.

### The limits (all existing, plus one)

- **One offer a day, shared** with the path (Load Map, Roster and the rest). Growing pieces do not get their own budget. Principle 1 stays whole.
- **No offer while one is open.** Unchanged.
- **Order:** blocked work first (Keyring), then promotions, then grown pieces, then the rest of the path. Today the engine walks the framework file top to bottom; the new entries go in the file at that spot.
- **Snooze:** Not now waits 3 days, as today (`limits.snooze_days`).
- **New: Don't ask again.** Today an offer can only be accepted, tweaked or snoozed (`offer.answer` in `001_init.sql` and `ANSWERS` in `engine.js`). A declined offer is remembered by its subject key (for example `list:payment_collection`) and never comes back. Two declines of grown pieces within 30 days pause all grown-piece offers for 14 days. Asking Chief still works during the pause.
- **Already have one:** no List offer for a kind of work that already has a List, no Routine offer if a Routine for that work exists or was archived.

### What rules cannot see, and where the model helps

Rules can count. They cannot read. "Collect money from the remaining kids" and "Fees for the spring camp" are the same kind of work only because a model said so. **This already happens today:** Chief's Load Map run (`chief_loadmap` in `server/chief/prompts.js`) gives every item a `type_key`, and the Roster rule counts by that key. So the honest description of Nightshift today is: *the model labels the owner's work, the rules count the labels.*

I propose to extend that one existing model call, not add new ones:

- Chief's Load Map run adds two optional fields per item: `about_group` (true when the item points at a set of people or things, like "the remaining kids") and `group_label` ("kids who owe fees"). This feeds the List rule.
- When an offer is made, its name comes from labels the model already wrote (`type_label`, `group_label`) plus the shape's default columns. In the first slice no model call happens at offer time at all.
- In a later slice, the same Load Map run may also suggest up to 4 column names. They show on the offer card for the owner to change.

The model never decides that an offer happens, when, or which shape. It never sees the counts.

**Known weak spot:** if the model labels the same work two ways ("payment_collection", "fee_reminder"), the count splits and the offer comes late, or a declined offer comes back under a new key. The Load Map prompt already tells Chief to reuse existing keys, which helps. A later fix is letting the owner merge two kinds of work.

## 5. The open call: who decides what gets offered

### (a) Rules decide when and which shape. The model only names it.

- **The user feels:** offers that are always about something they really did, three times. Sometimes a little late. Sometimes the default columns are not quite right, and they edit them.
- **What can go wrong:** a useful piece never gets offered because no rule covers it. Answer: asking Chief always works.
- **Predictability and testing:** high. Each offer can be traced to three events in the log. Tests run on a fake clock with no model, as the guide tests do now.
- **Cost:** nothing extra in the first slice. Later, a few fields on an existing call.
- **Standing rules:** fits Principle 4 as written, with one added sentence (below).

### (b) Rules decide when. The model picks the shape and the fields. The owner confirms.

- **The user feels:** smarter offers. "Want a checklist for game day?" when the rules only saw "same work three times".
- **What can go wrong:** the model picks a List when a Routine was needed, or invents columns that hold things they should not (a "send to" column). The owner confirms, but people press yes on what looks reasonable.
- **Predictability and testing:** medium. The same log can give different offers on different days. Tests need recorded model answers.
- **Cost:** one short Chief call per offer, at most one a day per company. Small, but it is a new call with its own spend line.
- **Standing rules:** bends Principle 4. "What to offer next" would be partly the model's.

### (c) The model proposes freely.

- **The user feels:** the most fluid, when it works. Also the most like being sold to. Offers about things they never did.
- **What can go wrong:** offers drift from evidence (breaks Principle 2), the model reads application text and gets steered by it (text from an application is data, never instructions), offers become hard to explain, and the "one next step" feel goes.
- **Predictability and testing:** low. Hard to test without a model in the loop.
- **Cost:** a model read of recent activity every day, per company. The highest of the three.
- **Standing rules:** replaces Principle 4 and strains Principles 1, 2 and 5.

### My recommendation: (a)

With this sentence added to Principle 4 in `AGENTS.md`, so the rule matches what the code already does:

> The model may label the owner's work and name things in the owner's words. It never decides whether something is offered, which kind, or when.

Two reasons. First, the owner already has a way to get anything early: ask. So the rules only need to be right, not complete. Second, (a) is the only option where every offer can be explained from the log in one sentence ("you handed off money chasing three times"), and that sentence is what makes an offer feel earned instead of pushed.

**What would change my mind:** run (a) with three to five real owners for a few weeks. If more than half of the pieces they keep were ones they had to ask for, the rules are missing too much, and (b) is worth its cost. If owners often change the shape on the offer card (asked for a list, wanted a schedule), that also points to (b).

## 6. Safety and limits

- **A piece never acts.** It has no buttons that send, call, pay, invite or delete outside Nightshift. No column kind can hold something that runs (no links that fetch, no formulas, no webhooks).
- **No new agent tools.** Agents read a List or Note because the server pastes it into their input as data, the way lessons are passed today (`server/flow/queue.js`). The permission gate (`server/agents/gate.js`) and the rung tables (`server/agents/rungs.js`) do not change. Nothing a piece holds can open a tool.
- **Text in a piece is data, never instructions.** It goes through the same `asData()` wrapper in `server/chief/prompts.js` that swaps `<` and `>`. A Note is the one deliberate exception in spirit: it is the owner's own guidance. So only the owner writes a Note. An agent may suggest a line; it lands in Needs You and the owner adds it or not. The company's red lines are always sent after the Note and always win.
- **Agents change Lists only by asking.** In a later slice a draft may propose "mark Ella as paid". It rides on the draft in Needs You and only applies when the owner approves the draft, like actions at Co-pilot today. Agents never write to a piece directly, at any rung.
- **Owner-only pieces.** A piece the owner asked for is owner-only until the owner links it to a kind of work. A piece grown from a kind of work is read only by agents doing that work. On High Signal, any List about applicants stays owner-only, so no decision or leaning leaks into the Reader's drafts.
- **Routines run at the agent's rung, nothing more.** A Routine creates the same task a hand-off does. At Shadow its results wait in Needs You. It needs a Keyring grant for any action, like everything else. At most once a day. Two send-backs in a row pause it and Chief says so.
- **Spend.** A grown piece costs nothing by itself. Agent input grows a little when a List is linked; cap it at 50 rows and a fixed number of characters, and say "and 12 more" past that. Routines count against the agent and company daily caps, and stop when a cap is hit, as all runs do.
- **Logged.** Every offer, answer, creation, rename, put-away, row change and Routine run is an event. Nothing edits the event table.
- **Data about children.** A club's List may hold kids' names. It stays in Nightshift's own database on this machine. Setup already offers extra red lines for work with children; they apply to drafts that read the List.
- **The High Signal folder and database stay read only.** Pieces live in Nightshift's own database only.

## 7. No taxonomy up front

- **Named in the owner's words.** "Payments", not "Tracker". The shape never shows on screen. The card's kicker line says what it is for ("Who has paid"), not what kind of thing it is.
- **Where it appears.** In the left column, under the Load Map, sliding out of Chief the moment the owner says yes. The same motion the offer card already uses (`emergeFrom` in `client/src/motion.js`).
- **Rename, put away, drop.** Click the name to rename it. "Put away" hides it from the screen; Chief can bring it back ("show me Payments"). "Drop" archives it: the data is kept and the event is logged, and it stops feeding agents. Real deletion waits for a later decision (question 7 below).
- **Asking Chief stays the map.** Chief's chat context (`situation()` in `server/flow/chat.js`) gains the list of pieces, so "where did I keep the snack thing?" gets an answer. Chief's app guide (`server/chief/guide.js`) gets one paragraph: "You can ask for a list, a schedule or a page of rules for any work."
- **Locked outlines.** Principle 2 says locked modules show as dim outlines. That cannot apply to grown pieces: you cannot show the outline of something nobody has thought of yet. I suggest the dim outline stays for the built-in path only, and grown pieces simply appear. Say if you disagree.
- **The existing names.** Keep the inside keys (`load_map`, `keyring`). On screen, let the owner rename any piece, built-ins included. Soften the two that are jargon by default:
  - Load Map: keep. It is clear once seen.
  - Roster: hardly needed as a word; specialists already appear on the map by name.
  - **Trust Ladder: show as "How much [agent] does alone"** on its offer and panel.
  - **Keyring: show as "Access".**
  - Scoreboard: "This week".

## 8. What must change in the code

### Where the fixed module list lives today

The five module names are written out by hand in all of these:

- `server/agents/schemas.js` (`UNLOCK_MODULES`), `server/flow/chat.js` and `server/flow/shapes.js` (`UNLOCKABLE`, twice), `server/chief/prompts.js` (`MODULES`), `server/flow/companies.js` (`FRESH_MODULES`), migration `003_phase1.sql` (seed rows), `server/agents/simulate.js` (keyword list).
- Per-module branches: `server/guide/effects.js` (what yes does), `server/guide/offers.js` (`resolveSubject`, one branch per module), `server/guide/engine.js` (stale-offer clean-up for two modules, and the Load Map special case in `unlockOnRequest`).
- The screen: `client/src/App.jsx` places each panel by hand (Keyring right, Scoreboard and Load Map left) and keeps a `panels` map; `client/src/components/OfferCard.jsx` has a `switch` per module for its explain line.
- The database: `offer.kind` only allows `unlock, promote, access, specialist, boss`; `offer.answer` only allows `accepted, tweaked, snoozed`. `module_state` is one row per company and fixed module name.

### The plan: leave the built-ins alone, add pieces beside them

Grown pieces should **not** be squeezed into `module_state`. That table answers "has this company earned the Keyring yet". A grown piece is a thing the owner made, with its own data. So:

**New tables** (each with `company_id`):

- `piece`: id, company_id, shape (`list`, `routine`, `note`), name, purpose line, origin (`offered`, `asked`), task_type_id it is linked to (or none: owner-only), status (`active`, `put_away`, `archived`), position on screen, offer_id it came from, created_at, updated_at.
- `piece_column`: kept as a small JSON list on `piece` (at most 6: key, label, kind).
- `piece_row`: id, company_id, piece_id, values (JSON, checked against the columns), position, archived, created_at, updated_at.
- `piece_note`: the Note's text lives on `piece` (one text column, length-capped). No extra table.
- Routine: a `schedule` JSON on `piece` and a link to a standing `brief` (the table already has `standing`).

**Changed tables:** `offer.kind` gains `piece`; `offer.answer` gains `declined`; `load_item` gains `about_group` and `group_label`; `needs_you.kind` gains `piece_change` (later slice).

**New events:** `piece.created`, `piece.renamed`, `piece.put_away`, `piece.archived`, `piece.row_added`, `piece.row_edited`, `piece.row_archived`, `piece.read_by_run`, `routine.ran`, `offer.declined`. The event table stays append-only.

**Code:**

1. Framework file: a new `grow` section in `config/frameworks/founder.json` beside `unlocks`: signal, shape, threshold, window, Chief's line, default columns. Thresholds stay tunable there, not in code.
2. `server/guide/triggers.js`: add `actor: 'member'`, `within_days` and `distinct_weeks` to the `when` rules, and a filter on an event detail (`about_group`). Still pure, still tested without a database.
3. `server/guide/engine.js` and `offers.js`: walk `grow` entries after promotions; one generic `resolveSubject` branch for pieces; honour `declined`; the two-declines pause. Still no model call in the engine.
4. A new `server/flow/pieces.js`: create, rename, put away, archive, rows. Its accept handler goes in `effects.js` as one entry (`piece`), not one per piece.
5. Chief: the Load Map prompt adds `about_group` and `group_label`; the chat output adds a `make_piece` request (shape, name, columns), checked in `shapes.js` like `unlock_request` is today, and shown as a confirm card, never created without the owner's press.
6. Workers: `server/flow/queue.js` passes linked Lists and Notes as data in the run input, capped.
7. Client: one `Piece.jsx` that draws any List, Routine or Note from data, placed by `App.jsx` from a list in State, not by hand. `OfferCard.jsx` gets a `piece` case with editable name and columns, and a Don't ask again button.
8. State (`server/guide/state.js`): adds `pieces: [...]`.

The built-in five stay as they are. Moving them onto the new machinery is not needed and would risk the safety pieces (Trust Ladder, Keyring).

## 9. The first slice

**Build:** one List, grown from three hand-offs by the owner of one kind of work, end to end.

- The `piece` and `piece_row` tables, the `grow` section with one entry, the trigger additions, the `piece` offer with editable name, Don't ask again.
- Name from the existing `type_label`; default columns **Who**, **Done**, **Note**, renamable on the card and later.
- The `Piece.jsx` List panel: add, paste, tick, edit, rename, put away, archive.
- Drafts of that kind of work get the list as data.
- Chief can tell the owner where it is.

**It proves:** a real pattern in the log becomes a real piece in the owner's words, the owner fills it, and the agents' work gets better from it, with no new model call, no new tool and no gate change. Try it on the Basketballers payments case.

**It leaves out:** the `about_group` label (the rule counts plain repetition at first), model-suggested columns, asking Chief for a piece, Routines, Notes, agent-proposed row changes, renaming built-ins.

**Later slices, in order:**

2. **Asking for a piece.** Chief's `make_piece` request and the confirm card. Principle 7 for pieces.
3. **Note.** From send-backs and edits, prefilled with the owner's own notes. The High Signal case. Absorbs `agent.lessons`.
4. **Smarter List offers.** `about_group` and suggested columns from the Load Map run.
5. **Agents propose row changes**, approved with the draft in Needs You.
6. **Routine.** Reusing standing briefs, with the pause rule.
7. **Softer built-in names** and renaming any piece.
8. **Topics from chat questions** as a signal, if real use shows it is needed.

## 10. Questions for you

1. **The open call:** (a), (b) or (c)? And do you accept the added sentence to Principle 4?
2. **Three shapes** (List, Routine, Note) instead of the four in the working answer: yes?
3. **Shared budget:** grown-piece offers share the one offer a day with the path. Agree, or should the path finish first?
4. **Don't ask again** is forever for that kind of work. Or should it come back after, say, 60 days?
5. **Thresholds:** 3 for a piece (Roster is 5). Right number to start?
6. **Agents and Lists:** propose-only, at every rung, for now. Agree?
7. **Dropping a piece:** archive only (data kept), or a real delete with a confirm?
8. **Built-in names:** soften Trust Ladder and Keyring on screen, and let owners rename everything?
9. **Locked outlines:** fine for the built-in path only, and grown pieces just appear?
10. **Kids' names in a List** on this machine: acceptable, or should the club case use first names only by default?
