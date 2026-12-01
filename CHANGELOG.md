# Changelog

What changed, newest first. Why each choice was made is in `DECISIONS.md` (numbers in brackets).

## Chief opens the Load Map when you ask for work (2026-12-01)
- Ask Chief for new work while the Load Map is locked, and Chief opens it in the same reply instead of telling you to ask for it by name. [84]

## No limit on agents (2026-12-01)
- A company can have as many agents as you make. The 10-agent limit and `roster.max_agents` are gone. Spend is still held by the daily caps. [83]

## Phase 1.9: Your own agents (2026-12-01)

**New**
- Make your own agent in the Roster: open New agent, give it a name, the kind of work it owns, a model and its instructions in your own words. Hand-offs of that kind go to it. [75]
- If what you type matches a common kind of work, the form offers starting instructions you can edit. The catalog is never shown as a menu. [79]
- Change the instructions of any drafter in its settings: Edit, Save, Cancel, or "Use the standard instructions" to go back. Each change gets a version number, is logged in Activity as "Agent instructions changed", and the next run uses it. [81]
- Each run logs which version of the instructions it used.
- Agent settings show the exact system prompt the agent runs with.

**Safety**
- Your instructions sit inside a tag that their text cannot close. The red lines always come last, and hold no matter what the instructions say. [77]
- Instructions never add tools. A new agent starts at Shadow: it reads and drafts, and its work waits in Needs You. [76]
- The permission gate and the rung rules did not change.
- The High Signal sample keeps the agents it has. It cannot make new ones or change their instructions.

**Limits**
- At most 10 working agents per company (`roster.max_agents` in config). [80] Removed the same day, see above.
- Instructions are 1 to 4,000 characters. Only one agent can own each kind of work.

**Changed**
- Every general draft now starts with the company's name and what it does, and ends with its red lines. [78]
- When your own agent takes a kind of work, Chief withdraws its open Roster offer for that kind.

**Known gaps**
- Items you add to the Load Map by hand have no kind of work, so they still go to the Drafter.
- Tested in test mode on Windows 11. Not yet run against the real model or on Linux.

## Phase 1.8: Starters (2026-11-29)
- A catalog of premade kinds of work (`config/starters`) that Chief uses to sort your words. It is never shown as a menu. [71 to 74]
- Git is back, with one worktree per agent. [71]

## Phase 1.7: Google connection (2026-11-29)
- Connect a Google account per company. Put a draft in your Gmail drafts (never sent) or save it to Drive as a Google Doc. [61 to 70]

## Phase 1.6: Agent settings (2026-11-28)
- Open any agent's settings from the map: rename it, set its model, add standing rules, see its tools and playbook. [52 to 60]

## Phase 1.5: Drafts you can use (2026-11-28)
- Copy and Save to folder on every draft, and the Drafts list. [46 to 50]

## Phase 1.4: Ask Chief anything (2026-11-28)
- Chief answers questions about the app and your situation, with up to 8 sentences for a question. [44, 45]

## Phase 1.3: Companies (2026-11-28)
- Several companies under one sign-in, switched from the profile picture menu. [40 to 43]

## Phase 1.2: Claude connection in the app (2026-11-28)
- A header chip shows Claude's state. The Claude panel checks the connection, helps you sign in and switches test mode. [37 to 39]

## Phase 1.1: Your company, not High Signal (2026-11-28)
- Setup names your company. High Signal becomes a sample template, and a blank company gets a general Drafter. [35, 36]

## Phase 1: The first week (2026-11-28)
- Daily question, Load Map, hand-offs, the Trust Ladder rungs, Keyring, Scoreboard, standing briefs and general drafts. [22 to 34]

## Phase 0 (2026-11-28)
- You, Chief, one brief, and one worker that drafts applicant review pages for High Signal. [1 to 21]
