# Outward actions and agent settings: a design proposal

For Michael. About eight minutes. A proposal for a later phase; nothing here is built.

## Michael's decisions (2026-11-28)

1. **Option (b) for contacting people.** Every new company starts with the red line "Never contact anyone". The owner can remove it for their company and then switch contact on per agent. High Signal keeps it locked. AGENTS.md section 1 now says so.
2. **Mail connects the easiest way: SMTP with an app password**, sent through one small, widely used library (nodemailer). No Google app registration. The dependency still gets a yes at build time.
3. **The hold before sending is 10 minutes**, with Undo in Needs You.
4. **"On its own" needs Solo or Silent.** Co-pilot always asks.
5. **Hybrid, with the switches living in Agent settings.** Each switch lives in that agent's settings, and only the owner flips it. Chief may offer it (by rule, one offer a day), but accepting only opens that agent's settings at that switch. Chief never flips a switch itself.

All questions in section 8 are answered. This stays a proposal for a later phase until Michael says to build it.

## 1. The recommendation

Agents should be able to do real things for the owner (send an email, write a file, post a message) once each one has earned it and the owner has switched it on. Three locks guard every action, and all three must be open:

1. **The rung.** The agent has climbed the Trust Ladder for that kind of work. Shadow never acts. Co-pilot asks each time. Solo and Silent may act without asking.
2. **The owner's switch.** In a new **Agent settings** panel, each action is Off until the owner turns it on, per agent and per kind of work. Earning a rung never switches anything on by itself.
3. **A Keyring grant.** The first time, the owner grants scoped access that expires. The agent never holds the login. Nightshift performs the action itself, as it does today with "mark reviewed".

The machinery for this already exists for one action (`mark_reviewed` in `server/flow/actions.js`, `server/flow/keyring.js`, `server/agents/rungs.js`). This proposal widens it to a short list of actions and adds the settings panel. It changes no red line by itself; section 6 lists the one rule only Michael can change.

## 2. What the owner sees

An **Agent settings** panel, opened from an agent's row in the Agents panel. For each kind of work the agent does:

| Shown | Example (Basketballers, Drafter, parent emails) |
| --- | --- |
| Rung and streak | Co-pilot, 3 approved untouched in a row |
| Actions it could do | Send email |
| The owner's setting for each | Off / Ask me each time / On its own |
| Limits on each | Only to addresses on the club list. At most 20 a day. 10 minute hold before sending. |
| Access | Granted 3 days ago, expires in 4 days. Revoke. |
| Standing rules | "Always sign off as Coach Michael" (from step 2's "Always do this") |

"On its own" can only be chosen at Solo or Silent. If the agent drops a rung, the setting falls back to "Ask me each time" on its own, and Needs You says so.

Chief may offer the next step ("Drafter has 5 parent emails approved untouched. Want it to send them after a 10 minute hold?"), following the usual rules: one offer a day, decided by rules over the event log, worded by the model.

## 3. The first actions

Ordered by risk, lowest first. Each is one entry in the action table, with its own scope and limits.

| Action | What Nightshift does | Scope and limits | Credential |
| --- | --- | --- | --- |
| Save to my folder | Writes the approved draft as a file in the company's own folder, in `nightshift-drafts` | That folder only, never overwrites | None; the server already does this on a click |
| Send email | Sends the approved draft from the owner's mailbox | Allowed recipients list, daily count, hold before sending with an Undo | The owner's mail account, connected once (needs a choice, section 7) |
| Post a message | Posts the draft to one chosen channel (club group chat, Slack) | One channel, daily count | That channel's token |
| Mark applicant reviewed | Exists today | Status only, High Signal sample | Exists today |

The hold before sending matters: an email waits in Needs You under **Sending soon** with **Undo** until the hold ends. It turns "on its own" into "on its own, unless you stop it".

## 4. What never unlocks

These stay true at every rung and every setting:

- Nothing raises a spend cap on its own.
- Nothing switches to a paid API key on its own.
- No action breaks a red line the owner wrote. The gate checks red lines on every action, not only on drafts.
- No agent holds a login. Credentials live encrypted in the Keyring and are used only by the server.
- No action runs without a live grant. Expired or revoked means blocked, and Needs You asks.
- Chief has no tool for spending, hiring or deleting (AGENTS.md section 1). Chief never acts; workers do.
- Every action is logged in the event table before and after it runs.

## 5. How it fits the code

- `ACTION_TYPES` (`server/flow/actions.js`) and `ACTIONS` (`server/agents/rungs.js`) become one table, with `send_email`, `post_message` and `save_to_folder` added. Each entry names its task types, its scope and the shape of its params. The gate keeps reading the same table, so the allowlist cannot drift.
- New table `agent_action_setting` (`company_id`, `agent_id`, `task_type_id`, `action`, `mode` off/ask/auto, `limits` json). Absent row means Off.
- The run step checks the setting next to the rung and the grant, in the same place, failing closed.
- Credentials move from one env variable (`SAMPLE_STATUS_URL`) to a per-company, per-action encrypted secret in the Keyring.
- New Needs You kind `action_hold` for the Undo window.
- The demotion path (`server/flow/trust.js`) also drops "On its own" to "Ask me each time".

## 6. The rule only you can change

AGENTS.md section 1 says: "No agent accepts, rejects or contacts an applicant. A person decides." Sending an email to a parent is contacting someone, so even a fully built Send email could not run until this line changes. Three options:

- **(a) Keep it hard for applicants only.** Reword to "No agent accepts or rejects an applicant, and no agent contacts one." Other companies may switch contact on per agent.
- **(b) Make it a red line every company starts with.** Every new company gets "Never contact anyone" in its red lines by default. The owner can remove it for their company. High Signal keeps it locked.
- **(c) Keep it hard for everyone.** Agents may save files and post nowhere outward. Send email would stay a draft forever.

My recommendation: **(b)**. It keeps today's safety as the default, puts the choice with the owner of each company, and keeps High Signal exactly as it is.

## 7. The first slice

1. The Agent settings panel, read only at first: rung, streak, grants, standing rules.
2. **Save to my folder** as an action, with the Off / Ask / On its own switch. No new credential and no network, so it proves the switch, the demotion fallback and the log on the safest action.
3. Then **Send email** with the hold and Undo, after you pick how mail connects.

## 8. Questions for you

1. Which option in section 6: (a), (b) or (c)?
2. How should mail connect? A Gmail sign-in (free, needs a Google app registration, and a new dependency) or plain SMTP with an app password (no new dependency, works with most providers). Both need your yes under "no new dependency without asking".
3. How long should the default hold before sending be? I suggest 10 minutes.
4. Should "On its own" need Solo, or is Co-pilot with a hold enough for low-risk actions like Save to my folder?
5. Should Chief offer these switches (one offer a day, by rule), or should they only live in Agent settings for the owner to find?
