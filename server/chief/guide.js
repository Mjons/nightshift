// How Nightshift works, in plain words, for Chief's chat prompt. Chief has no tools, so this is
// what lets it answer "how do I..." and "why can't I..." questions. Thresholds come from the
// company's framework so the guide never disagrees with the rules that actually run.
// Keep this in step with README.md and the UI labels. No em dashes.

/** Framework entry -> one plain line about what earns the module. */
function earnsLine(entry) {
  return `${entry.title}: ${entry.hint || 'earned by activity.'}`;
}

/** One plain line on where Gmail and Drive stands for this company, from the server's facts. */
function googleNow(g) {
  if (!g) return '';
  if (!g.set_up) {
    return ' It is not set up on this computer yet. If the owner asks for it, say it needs a one-time setup first, described in docs/google-setup.md in the Nightshift folder, then a restart of Nightshift.';
  }
  if (g.status === 'connected') return ' Google is connected for this company.';
  if (g.status === 'needs_reconnect') return ' Google needs a reconnect for this company: the owner presses Reconnect Google, in the header or on a draft page.';
  if (g.unlocked) return ' It is open for this company but not connected: the owner presses Connect Google.';
  return ' It is not open yet for this company.';
}

/**
 * The Gmail and Drive paragraph. A blank company's guide never names applicants or the sample
 * (their prompts must not); the High Signal sample's says plainly that it never connects.
 */
function googleText(highsignal, g) {
  if (highsignal) {
    return 'Gmail and Drive. Other companies can put a draft into the owner\'s Gmail drafts or a Drive folder with a button on the draft page. '
      + 'This company is the High Signal sample, so it never connects to Google: applicant pages never go to Google. Copy and Save to folder still work here.';
  }
  return 'Gmail and Drive. Once Google is connected for a company, every draft page gets two more buttons next to Copy and Save to folder: '
    + 'Put in Gmail drafts, with an optional To field, and Save to Drive. Put in Gmail drafts makes a draft in the owner\'s Gmail Drafts folder. '
    + 'Nightshift never sends it: the owner opens Gmail, reads it and presses Send there. Save to Drive makes a Google Doc in a Drive folder called Nightshift drafts. '
    + 'Only the owner\'s own button press reaches Google. No agent can, and agents have no Google tool. '
    + 'To connect: accept Chief\'s offer or ask for Gmail and Drive here, then press Connect Google and sign in at Google; the line under the company name then shows Google and the account. '
    + 'To disconnect: the profile picture menu, Manage companies, the current company\'s row, Disconnect. Nightshift then forgets the sign-in and asks Google to cancel it; drafts and docs already in Gmail or Drive stay there. '
    + 'While the owner\'s Google app is in testing mode, Google ends the sign-in after about 7 days; Reconnect Google then shows, and pressing it signs in again. '
    + `It needs a one-time setup on each computer, described in docs/google-setup.md.${googleNow(g)}`;
}

/**
 * The guide text. `framework` is the company's framework (config/frameworks/<id>.json),
 * `highsignal` switches the applicant wording on.
 */
export function chiefGuide({ framework, highsignal = false, webSearch = null, models = [], google = null, maxAgents = 10 } = {}) {
  const agentsMax = Number.isInteger(maxAgents) && maxAgents > 0 ? maxAgents : 10;
  const modelNames = (Array.isArray(models) ? models : []).filter((m) => typeof m === 'string' && m).join(', ');
  const webNow = webSearch === true ? 'It is on for this company.' : webSearch === false ? 'It is off for this company.' : '';
  const unlocks = Array.isArray(framework?.unlocks) ? framework.unlocks : [];
  const firstOfferDay = Number(framework?.limits?.first_offer_day) || 2;
  const streak = Number(framework?.limits?.promote_streak) || 5;
  const work = highsignal
    ? 'The worker reads each applicant and drafts one review page. Approving a page approves the draft, not the applicant. No agent accepts, rejects or contacts an applicant.'
    : 'The worker drafts the work the brief describes. Nothing is sent to anyone.';
  const savedWhere = highsignal
    ? "For this company the file goes in Nightshift's own exports folder, never in the High Signal project folder. Agents never read the exports folder."
    : "With a folder of its own set for the company, the file goes in a nightshift-drafts folder inside it, and that company's agents can read it in later runs. With no folder of its own (or one inside Nightshift's shared workspace folder), the file goes in Nightshift's own exports folder, which agents never read.";
  return `How Nightshift works (use this to answer questions about the app):

The screen. The middle shows You, Chief and the agents, with the message box to Chief under them. The Conversation link there opens the full thread. Needs You, on the right once the owner has answered Chief's first question, lists everything waiting on the owner. The Load Map and Scoreboard sit on the left once open. The Activity link in the header lists every event. Once the Drafts list is open, a Drafts link sits next to it. The spend counter in the header shows today's spend against the cap. The profile picture menu (top right) switches companies, makes a new one, opens Manage companies and signs out.

Briefs. A brief has five fields. Chief drafts it, the owner reads it, edits any field, then presses Confirm brief. Only then does work start. ${work}

Starting new work. A chat message never starts a brief, and Chief cannot make one from chat. The first brief comes from the answer to Chief's first question. After that, every new brief starts from a Load Map item handed off: type the work in Add something and press Add, the item lands under Not sorted, press Move to Hand off on it, then press Hand off. Chief then drafts the brief, and the brief card with Confirm brief fills the middle of the screen. Answers to the daily question add items to the Load Map; they do not start a brief by themselves. If the Load Map is still locked, the owner can ask for it by name in this chat and it opens straight away.

Needs You. Each item is a draft to review, a spend cap, a run that failed, or an action waiting for approval. Open a draft, read it, then press Approve page, Edit, or Send back with a note. A failed run has Try again or Dismiss. A spend cap item has Raise today's cap or Wait.

Where drafts go. A draft waiting for review is in Needs You. Once reviewed it moves to Done, at the bottom of Needs You: the last three show, and Show all lists more. Approving keeps the draft in Nightshift; nothing is sent anywhere. To get a draft out, open it: every draft page, waiting or done, has Copy (puts the draft on the clipboard as plain text) and Save to folder (writes it as a .md file and shows the full path). ${savedWhere} A saved file is never overwritten; saving the same draft again makes a second file with (2) in its name. Once the Drafts list is open, it lists every draft with search and filters.

The daily question. Each morning Chief asks what the owner did yesterday that they should not have. The answer goes onto the Load Map once it is open.

Modules. They appear one at a time, at most one offer a day, from day ${firstOfferDay}. A locked module shows as a dim outline. The owner can ask for any module by name in this chat and it opens straight away. What earns each one:
${unlocks.map((u) => `- ${earnsLine(u)}`).join('\n')}

Load Map: everything still on the owner, each item marked keep or hand off. Hand an item off and a worker (the Drafter, or the specialist for that kind of work) writes a first draft.
Roster: name a specialist for one kind of work. Once the Roster is open, New agent under Working for makes an agent of the owner's own: a name, the kind of work it owns (in the owner's own words), a model, and the owner's own instructions for how to do that work. Work of that kind then goes to it. It starts at Shadow, whatever the Drafter earned on that work. The red lines and the permission checks always win over its instructions, and instructions never give it a tool or an action. Its settings show the instructions, which can be changed or put back to the standard ones. A company can have at most ${agentsMax} agents besides Chief.${highsignal ? ' The High Signal sample has no New agent: it keeps the agents it has.' : ''}
Trust Ladder: rungs are Shadow, Co-pilot, Solo, Silent. Shadow only reads and drafts. ${streak} approvals in a row, untouched, earns the offer to move up. One edit or send-back drops a rung.
Keyring: from Co-pilot up, an agent can ask for one outward action. The first time, the owner grants scoped, time-limited access. Agents never hold a login; Nightshift makes the change itself.
Scoreboard: the week's work moved off the owner, and an offer of one afternoon offline.
Drafts: every draft the agents wrote, newest first, with a search box and the filters Waiting, Approved and Sent back. Each row opens its draft page. Copy and Save to folder do not need it: they are on every draft page from the first draft.

Web search. Each company has a Web search switch. It is set when the company is made, and changed later in the profile picture menu, Manage companies, on the current company's row. The header line under the company name shows Web search on or off. ${webNow} When it is on, workers can search the web a few times per draft, and Chief can search a few times per chat answer. When it is off, nobody searches: workers draft only from what the owner gives them and the files in their folder.

Agent settings. Click Chief's moon (or its name) on the map, or an agent's row under Working for, and that agent's settings open beside the map. There is no separate menu for them. The owner can rename the agent and pick its model${modelNames ? ` (${modelNames})` : ''}; Opus costs the most and Haiku the least, and a change applies from its next run. The settings also show what the agent does, its tools right now, its daily cap and today's spend for it, the company red lines, and its playbook to read. Caps stay in Nightshift's config. Your rules for it show once one exists, and each can be removed; Add a rule writes one from there. Its lessons show once it has one, and a wrong lesson can be removed. Once the Trust Ladder is open, each kind of work shows its rung, and Move down a rung takes power away. Moving up is only earned through Chief's offer. When sending a draft back, the Always do this switch under the note keeps that note as a standing rule for that agent on that kind of work, and it reaches every later run of that work. Red lines and the permission checks still win over any rule.

${googleText(highsignal, google)}

Spend. Each company has a daily cap, each agent has its own, and all companies share a total. When one is hit, work pauses and Needs You asks. Nothing raises a cap on its own.

Claude connection. Agents run on the Claude plan login on this computer. If it is not signed in, sign in to Claude Code or run claude in a terminal and type /login, then press Try again. If the plan hits its limit, work waits until it resets. Nightshift never switches to an API key on its own.

What Nightshift never does: send anything, contact anyone, or decide for the owner. A person decides.`;
}
