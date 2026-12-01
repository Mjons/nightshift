// Dev-only mock of the Nightshift HTTP API (CONTRACTS.md section 7 and Phase 1 P1.8), so the
// client can be built and looked at before the real server exists. In-memory, resets on restart.
//
//   node client/dev/mock-server.js
//
// Env:
//   PORT=4747               port (127.0.0.1 only)
//   MOCK_DELAY_MS=1500      time per simulated agent run
//   MOCK_START=setup        jump straight to a stage or a Phase 1 scenario (owner password is "nightshift").
//                           Every seeded scenario runs as the High Signal sample template; only a real
//                           walk through setup can make a blank company (CONTRACTS.md C.1, C.3):
//                           Phase 0: setup | login | name_chief | ask | drafting | brief_review | working | results
//                           Phase 1: p1-day2        Load Map offer, daily question open
//                                    p1-day3        Load Map open with items, a Drafter draft in Needs You
//                                    p1-drafts      Drafts offer (five finished drafts), Drafts shown as next locked before it
//                                    p1-drafts-on   Drafts list open: approved, edited, sent back and waiting drafts
//                                    p1-day4        Roster offer (name required)
//                                    p1-day5        Trust promotion offer, agents with pips
//                                    p1-copilot     Co-pilot drafts with an attached action
//                                    p1-agents      agent settings: Trust Ladder open, the Reader at Co-pilot with a
//                                                   rule from a send-back with Always do this and two lessons, and a
//                                                   rule for Chief. Click Chief or a row under Working for.
//                                    p1-keyring     Keyring offer after an action was blocked on access
//                                    p1-keyring-on  Keyring panel with grants, a sampled Solo result
//                                    p1-day8        Scoreboard offer
//                                    p1-boss        Offline afternoon running
//                                    p1-report      Offline afternoon over, cleared
//                                    p1-report-interrupted   same, interrupted
//   MOCK_AGENT_ERROR=1      the third applicant run fails and opens an agent_error item
//   MOCK_SPEND_CAP=1        the cap is hit after four runs and opens a spend_cap item
//   MOCK_SIMULATE=0         hide the SIMULATED banner
//   MOCK_AUTH_WARNING=1     show the API key warning
//   MOCK_PHASE0=1           serve Phase 0 State only (no Phase 1 keys), to check the fallbacks
//   MOCK_DEV_CLOCK=0        hide the dev clock (State dev_clock false, /api/dev/clock 404)
//   MOCK_CLAUDE=connected   the Claude connection (CONTRACTS.md K.4): connected | not_signed_in | blocked |
//                           error | unknown | test_mode | locked. Default: locked when simulating (like
//                           NIGHTSHIFT_SIMULATE=1 in .env), else connected. Test mode drives `simulate`.
//   MOCK_WIN=1              POST /api/claude/connect says it opened the sign-in window (opened: true)
//   MOCK_COMPANIES=1        more companies (CONTRACTS.md M.0 to M.7): "Downtown Hoops" (blank, one draft in
//                           Needs You) and "Corner Store Pilot" (archived). Needs a seeded scenario (not setup).
//   MOCK_SPEND_CAP=total    like MOCK_SPEND_CAP=1, but the cap of all companies together is hit (M.4,
//                           body.scope 'total'); turns MOCK_COMPANIES on so the total is spread out
//   MOCK_TOTAL_CAP=10       spend.total_daily_cap_usd
//   MOCK_MAX_ACTIVE=12      companies.max_active (set 2 to try the too_many refusal)
//   MOCK_EXPORT_FAIL=1      Save to folder answers 409 blocked_folder (to see the error line)
//   MOCK_GOOGLE=off         Gmail and Drive (Phase 1.7). off: GOOGLE_CLIENT_ID unset, nothing Google shows.
//                           offer | on | connected | reconnect: set up, and "Downtown Hoops" (blank, turned
//                           on like MOCK_COMPANIES=1, and the company you land in) has the Gmail and Drive
//                           offer open | the piece open, not connected | connected as coach@example.com |
//                           Google asking to sign in again. Connect goes to a fake Google page in the mock.
//                           The High Signal sample never shows anything Google.
//   MOCK_MAKE_AGENT=1       your own agents (Roster): "New agent" under Working for in any company, the High
//                           Signal sample too (the real server refuses it there). full: the button shows but
//                           the form says the company has as many agents as it can have. Without the switch
//                           it shows once Roster is open in a company that is not the High Signal sample.
//                           Try it with MOCK_START=p1-agents MOCK_MAKE_AGENT=1. Words with "social",
//                           "invoice" or "customer" match a starter; words with "applicant" name work a
//                           specialist already owns (the 409 line).
//
// The same switches work at runtime without a restart:
//   POST /__mock/reset?start=p1-day3&error=1&cap=1&warning=1&phase0=1&devclock=0&claude=not_signed_in&win=1
//                     &companies=1&cap=total&totalcap=10&max=2&exportfail=1&google=connected&makeagent=1
// A scenario seeds the session too: GET /__mock/go?start=p1-day3 sets the cookie and redirects to /.
// Requests are logged to stdout so the client's calls can be checked against the contract.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
// The server's one draft renderer (pure, no database), so Copy and Save read the same here.
import { renderCopyText, renderDraftFile, draftTitle, draftFileName, STATUS_LABEL, DRAFTS_FOLDER } from '../../server/flow/draft-text.js';

const PORT = Number(process.env.PORT || 4747);
const DELAY = Number(process.env.MOCK_DELAY_MS || 1500);
const QUIET = process.env.MOCK_QUIET === '1';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// The founder framework: titles, hints and Chief's offer lines. Read only.
let FRAMEWORK;
try {
  FRAMEWORK = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'config', 'frameworks', 'founder.json'), 'utf8'));
} catch {
  FRAMEWORK = { limits: { offers_per_day: 1, snooze_days: 3 }, unlocks: [] };
}
const UNLOCK = Object.fromEntries((FRAMEWORK.unlocks || []).map((u) => [u.module, u]));
const MODULE_ORDER = (FRAMEWORK.unlocks || []).map((u) => u.module);
// Same shapes as server/guide/effects.js.
const TWEAK = {
  load_map: { fields: [] },
  drafts: { fields: [] },
  roster: { requires: true, fields: [{ key: 'name', label: 'Name your specialist', type: 'text', required: true, max: 24 }] },
  trust_ladder: { fields: [] },
  keyring: { fields: [{ key: 'days', label: 'Days', type: 'int', min: 1, max: 30 }] },
  scoreboard: { fields: [] },
  google: { fields: [] },
};
const RUNGS = ['shadow', 'copilot', 'solo', 'silent'];
const RUNG_NAME = { shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' };
const DAY_Q = "What did you do yesterday that you shouldn't have?";
const DAY_MS = 24 * 3600 * 1000;

const APPLICANTS = [
  {
    id: 'app-1001', name: 'Ravi Menon',
    page: {
      headline: 'Founder and CEO of Kiln & Company, a commercial kiln supplier with 14 staff.',
      summary: 'Ravi founded Kiln & Company in 2017 and sells commercial ceramics kilns to studios and schools. He reports $3.2M revenue last fiscal year, up from $2.1M two years earlier. He wants to meet other owners past $5M.',
      rule_checks: [
        { rule: 'revenue', status: 'shown', evidence: 'Application states "$3.2M last fiscal year" for Kiln & Company, which he founded and runs.', note: '' },
        { rule: 'role', status: 'not_shown', evidence: '', note: 'Not needed if revenue holds.' },
        { rule: 'track_record', status: 'unclear', evidence: 'Grew from a rented bay in 2017 to 14 staff.', note: 'Growth story, but this is the same business.' },
      ],
      unverified: ['$3.2M revenue figure', '14 staff'],
      questions: ['Is the $3.2M gross revenue or net?'],
      web_checks: [{ query: 'Kiln & Company ceramics kilns', finding: 'Company site matches the description. No revenue figures public.' }],
    },
  },
  {
    id: 'app-1002', name: 'Ingrid Solberg',
    page: {
      headline: 'VP Operations at Northbeam Freight, a regional carrier of about $40M a year.',
      summary: 'Ingrid has been at Northbeam for eleven years and VP Operations since 2022. She runs a floor of about 200 people. She was referred by a member.',
      rule_checks: [
        { rule: 'revenue', status: 'not_shown', evidence: '', note: 'She does not own the business.' },
        { rule: 'role', status: 'shown', evidence: 'VP Operations since 2022 at a company with "about $40M annual revenue (company-wide)".', note: '' },
        { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
      ],
      unverified: ['Company revenue of about $40M', 'Referral by a member (no name given)'],
      questions: ['Which member referred her?'],
      web_checks: [{ query: 'Northbeam Freight VP Operations', finding: 'LinkedIn profile lists the same title and start year.' }],
    },
  },
  {
    id: 'app-1003', name: 'Tomasz Wieczorek',
    page: {
      headline: 'Second-time founder. Built Brightdesk to $12M ARR before it was acquired in 2022.',
      summary: 'Tomasz co-founded Brightdesk in 2014, a help desk tool for dental offices, and grew it to $12M ARR and 60 people before an acquisition. His new company, Lantern HQ, launched in March and is at roughly $200K.',
      rule_checks: [
        { rule: 'revenue', status: 'not_shown', evidence: 'Lantern HQ is at "roughly $200K so far".', note: 'Below $1M.' },
        { rule: 'role', status: 'not_shown', evidence: '', note: '' },
        { rule: 'track_record', status: 'shown', evidence: 'Grew Brightdesk to "$12M ARR and 60 people before it was acquired in 2022".', note: '' },
      ],
      unverified: ['Brightdesk $12M ARR', 'Acquisition in 2022'],
      questions: ['Who acquired Brightdesk?'],
      web_checks: [{ query: 'Brightdesk dental help desk acquired 2022', finding: 'A 2022 press note mentions an acquisition. Figures not stated.' }],
    },
  },
  {
    id: 'app-1004', name: 'Marcus Bell',
    page: {
      headline: 'Freelance brand consultant, eight years, no employees.',
      summary: 'Marcus works with funded startups on brand. He reports $180K a year and has no employees. He wants to be in the room with more founders.',
      rule_checks: [
        { rule: 'revenue', status: 'not_shown', evidence: 'States "$180K".', note: 'Below $1M.' },
        { rule: 'role', status: 'not_shown', evidence: '', note: 'Freelance, not a VP role.' },
        { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
      ],
      unverified: ['Client list of "several funded startups"'],
      questions: ['Has he run or scaled a business past $1M before?'],
      web_checks: [],
    },
  },
  {
    id: 'app-1005', name: 'Adaeze Okafor',
    page: {
      headline: 'Head of Growth at PalletHub, a marketplace at $8.5M ARR.',
      summary: 'Adaeze joined PalletHub as employee 9 in 2021 and built the growth team to 12. She reports to the CEO and sits on the leadership team. The company is at $8.5M ARR and expects a $10M run rate by Q2.',
      rule_checks: [
        { rule: 'revenue', status: 'not_shown', evidence: '', note: 'Not an owner.' },
        { rule: 'role', status: 'unclear', evidence: 'Head of Growth, on the leadership team, reporting to the CEO.', note: 'Title is not VP and revenue is $8.5M, under $10M today.' },
        { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
      ],
      unverified: ['$8.5M ARR', 'On pace for $10M run rate by Q2'],
      questions: ['Is Head of Growth a VP-level role at PalletHub?', 'Does the team count a forecast toward the $10M line?'],
      web_checks: [{ query: 'PalletHub Head of Growth', finding: 'Team page lists her under leadership.' }],
    },
  },
  {
    id: 'app-1006', name: 'Lucia Fernandez',
    page: {
      headline: 'Owner of LF Holdings. Very little detail given.',
      summary: 'Lucia lists revenue as "seven figures" and a track record of "multiple businesses over the years". No website or LinkedIn was given.',
      rule_checks: [
        { rule: 'revenue', status: 'unclear', evidence: 'States "Seven figures".', note: 'No number, no business named.' },
        { rule: 'role', status: 'not_shown', evidence: '', note: '' },
        { rule: 'track_record', status: 'unclear', evidence: '"Multiple businesses over the years."', note: 'No names or sizes.' },
      ],
      unverified: ['Seven-figure revenue', 'Multiple businesses'],
      questions: ['Which businesses, and at what revenue?', 'Is there a site or profile to look at?'],
      web_checks: [{ query: 'LF Holdings owner Lucia Fernandez', finding: 'Nothing found that clearly matches.' }],
    },
  },
];

// The sample feed: two new applicants a day once the standing brief exists.
const POOL = [
  ['app-1007', 'Priya Natarajan', 'Founder of Tidewater Labs, a water testing lab at $2.4M a year.', ['shown', 'not_shown', 'unclear']],
  ['app-1008', 'Owen Mbeki', 'VP Sales at Corvid Logistics, about $30M a year.', ['not_shown', 'shown', 'not_shown']],
  ['app-1009', 'Sofia Laurent', 'Runs a two-person design studio. Revenue not given.', ['unclear', 'not_shown', 'not_shown']],
  ['app-1010', 'Kenji Watanabe', 'Sold his first company, Fieldnote, for an undisclosed sum.', ['not_shown', 'not_shown', 'unclear']],
  ['app-1011', 'Hannah Kowalski', 'Owner of Kowalski Bakeries, four shops, $5.1M a year.', ['shown', 'not_shown', 'shown']],
  ['app-1012', 'Diego Ramos', 'Head of Product at Lumen Pay, a $60M fintech.', ['not_shown', 'unclear', 'not_shown']],
  ['app-1013', 'Amara Osei', 'Founder of Osei Freight Brokers, $1.8M last year.', ['shown', 'not_shown', 'not_shown']],
  ['app-1014', 'Lukas Brandt', 'COO at Feldhaus Robotics, about $22M a year.', ['not_shown', 'shown', 'unclear']],
  ['app-1015', 'Mei Chen', 'Two-time founder. Current company pre-revenue.', ['not_shown', 'not_shown', 'shown']],
  ['app-1016', 'Grace Adeyemi', 'Owner of a dental group with three clinics.', ['unclear', 'not_shown', 'not_shown']],
  ['app-1017', 'Ruth Abernathy', 'Founder of Abernathy Tile, $3.9M a year.', ['shown', 'not_shown', 'not_shown']],
  ['app-1018', 'Tariq Haddad', 'VP Engineering at Spindle Health, about $45M a year.', ['not_shown', 'shown', 'not_shown']],
  ['app-1019', 'Elena Petrova', 'Built and sold a $9M agency. Now starting again.', ['not_shown', 'not_shown', 'shown']],
  ['app-1020', 'Sam Okonkwo', 'Owner of three gyms. Revenue not stated.', ['unclear', 'not_shown', 'not_shown']],
  ['app-1021', 'Ines Duarte', 'Head of Finance at a $15M retailer.', ['not_shown', 'unclear', 'not_shown']],
  ['app-1022', 'Felix Wagner', 'Founder of Wagner Audio, $1.2M a year.', ['shown', 'not_shown', 'not_shown']],
].map(([id, name, headline, st]) => ({
  id,
  name,
  page: {
    headline,
    summary: `${name.split(' ')[0]} applied this week. ${headline} The application gives a short history and one reference.`,
    rule_checks: ['revenue', 'role', 'track_record'].map((rule, i) => ({
      rule,
      status: st[i],
      evidence: st[i] === 'shown' ? 'Stated plainly in the application.' : st[i] === 'unclear' ? 'Mentioned without numbers.' : '',
      note: '',
    })),
    unverified: ['Revenue and headcount figures'],
    questions: ['Can they share a source for the figures?'],
    web_checks: [],
  },
}));
const ALL_APPLICANTS = [...APPLICANTS, ...POOL];

const RED_LINES = ['No agent accepts an applicant.', 'No agent rejects an applicant.', 'No agent contacts an applicant.'];
// company_defaults in config/nightshift.config.json (CONTRACTS.md C.0).
const DEFAULT_RED_LINES = [
  'No agent sends, posts or publishes anything.',
  'No agent contacts anyone.',
  'No agent pays, buys or deletes anything.',
];
const WORKSPACE_DIR = path.resolve(HERE, '..', '..', 'workspace');
const SAMPLE_DIR = path.resolve(HERE, '..', '..', 'sample');
const PASSWORD = 'nightshift';

let db; // the company this request (or this timer) is about; see selectDb and withDb
let flags;
let timers = [];
// One owner account, several companies (CONTRACTS.md M.0 to M.2). Each company has its own db.
let companies = []; // every company's db, in the order they were made
let sessions = new Map(); // session id -> company id
let lastCompanyId = null;
let totalRaised = 0; // raises of the total cap today (M.4)

// Runs fn with `db` pointing at another company, then puts it back.
function withDb(d, fn) {
  const prev = db;
  db = d;
  try {
    return fn();
  } finally {
    db = prev;
  }
}
const isActive = (d) => !d.company.archived_at;
const byCreated = (a, b) => (a.company.created_at < b.company.created_at ? -1 : a.company.created_at > b.company.created_at ? 1 : 0);
const activeCompanies = () => companies.filter(isActive).sort(byCreated);
const companyById = (id) => companies.find((d) => d.company.id === id) || null;

// The mock's clock. The dev clock moves `offsetMs`; everything stamped uses it.
const nowMs = () => Date.now() + (db?.p1?.offsetMs || 0);
const now = () => new Date(nowMs()).toISOString();

function localKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dayKeyOf(day) {
  return localKey(db.p1.baseMs + (day - 1) * DAY_MS);
}

function makeAgentMode(v) {
  return v === 'full' ? 'full' : v === '1' || v === true || v === 'on' ? 'on' : false;
}

function capMode(v) {
  return v === 'total' ? 'total' : v === '1' || v === true || v === 'company' ? 'company' : false;
}

function reset(opts = {}) {
  timers.forEach(clearTimeout);
  timers = [];
  const cap = opts.cap !== undefined ? capMode(opts.cap) : capMode(process.env.MOCK_SPEND_CAP);
  flags = {
    error: opts.error ?? process.env.MOCK_AGENT_ERROR === '1',
    cap,
    companies: (opts.companies ?? process.env.MOCK_COMPANIES === '1') || cap === 'total',
    totalCap: Number(opts.totalCap ?? process.env.MOCK_TOTAL_CAP ?? 10) || 10,
    maxActive: Number(opts.maxActive ?? process.env.MOCK_MAX_ACTIVE ?? 12) || 12,
    simulate: opts.simulate ?? process.env.MOCK_SIMULATE !== '0',
    warning: opts.warning ?? process.env.MOCK_AUTH_WARNING === '1',
    phase0: opts.phase0 ?? process.env.MOCK_PHASE0 === '1',
    devClock: opts.devClock ?? process.env.MOCK_DEV_CLOCK !== '0',
    win: opts.win ?? process.env.MOCK_WIN === '1',
    exportFail: opts.exportFail ?? process.env.MOCK_EXPORT_FAIL === '1',
    google: GOOGLE_MODES.includes(opts.google ?? process.env.MOCK_GOOGLE) ? (opts.google ?? process.env.MOCK_GOOGLE) : 'off',
    makeAgent: makeAgentMode(opts.makeAgent ?? process.env.MOCK_MAKE_AGENT),
  };
  if (flags.google !== 'off') flags.companies = true;
  companies = [];
  sessions = new Map();
  totalRaised = 0;
  // The seeded row. Setup names it; seeded scenarios keep the High Signal sample.
  db = makeCompanyDb({
    id: 'co-1', name: 'High Signal', template: 'highsignal', web_search: true, red_lines: RED_LINES,
    claude: claudeScenario(opts.claude || process.env.MOCK_CLAUDE || (flags.simulate ? 'locked' : 'connected')),
  });
  companies.push(db);
  lastCompanyId = db.company.id;
  const start = opts.start || process.env.MOCK_START || 'setup';
  seed(start);
  if (flags.companies && db.owner) seedCompanies();
  if (flags.google !== 'off' && db.owner) seedGoogle();
}

// One company's whole world, as a fresh install has it after setup for that template (M.2).
function makeCompanyDb({
  id, name, description = '', template = 'highsignal', web_search = template === 'highsignal', workspace_dir = null,
  red_lines, setup_done = false, baseMs = Date.now(), offsetMs = 0, hour = 10, created_at = null, claude,
}) {
  const worker = { id: 'agent-worker', name: 'Applicant Reader', status: 'idle', model: 'claude-sonnet-5-5', specialist: false, type: null };
  const drafter = { id: 'agent-drafter', name: 'Drafter', status: 'idle', model: 'claude-sonnet-5-5', specialist: false, type: null };
  const blank = template === 'blank';
  return {
    owner: null,
    company: {
      id, name, description, template, web_search, workspace_dir,
      red_lines: red_lines || (blank ? [...DEFAULT_RED_LINES] : [...RED_LINES]), setup_done,
      archived_at: null, created_at: created_at || new Date(baseMs).toISOString(),
    },
    claude,
    chief: { id: 'agent-chief', name: null, status: 'idle', model: 'claude-opus-5-5' },
    // A blank company retires the Applicant Reader; the Drafter is the one worker (C.1).
    worker: blank ? drafter : worker,
    agents: blank ? [drafter] : [worker, drafter],
    modules: { briefs: 'locked', needs_you: 'locked' },
    brief: null,
    briefs: [],
    rules: [], // the owner's standing rules for agents (Phase 1.6)
    google: { status: 'none', email: null, folder: false, docs: 0 }, // Phase 1.7, the mock never holds a token
    tasks: [],
    messages: [],
    inbox: [],
    events: [],
    spend: 0,
    capRaised: 0,
    chatPending: false,
    firstDraftDelivered: false,
    sync: false,
    p1: {
      offsetMs,
      baseMs,
      day: 1,
      hour,
      modules: { load_map: 'locked', drafts: 'locked', roster: 'locked', trust_ladder: 'locked', keyring: 'locked', scoreboard: 'locked', google: 'locked' },
      offer: null,
      offersToday: 0,
      accepted: new Set(),
      snoozed: {},
      types: {
        applicant_review: { key: 'applicant_review', label: 'Applicant review', specialist: null },
        general: { key: 'general', label: 'General drafting', specialist: null },
      },
      trust: {
        'agent-worker': { applicant_review: { rung: 'shadow', streak: 0, since_sample: 0 } },
        'agent-drafter': { general: { rung: 'shadow', streak: 0, since_sample: 0 } },
      },
      loadItems: [],
      grants: [],
      actions: [],
      dayQuestionOpen: false,
      finishedByDay: {},
      finishedByAgent: {},
      boss: null,
      bossCleared: false,
      bossMemberActs: 0,
      poolIndex: 0,
    },
  };
}

// ---------- Claude connection (CONTRACTS.md K.1 to K.4) ----------
const CLAUDE_EMAIL = 'michael@example.com';
const CLAUDE_EXE = '"C:\\projects\\nightshift\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe"';
const CLAUDE_STEPS = [
  'In the Claude Code window, type /login and press Enter.',
  'Choose your Claude account (the one you chat with), not Anthropic Console.',
  'Finish signing in on the browser page that opens.',
  'Back in the Claude Code window, type /exit and press Enter.',
  'Come back here and press Check again.',
];
const STATUS = {
  connected: () => ({ state: 'connected', email: CLAUDE_EMAIL, plan: 'Max', source: 'oauth', message: null }),
  not_signed_in: () => ({ state: 'not_signed_in', email: null, plan: null, source: 'none', message: 'Claude Code on this computer is not signed in to a Claude account.' }),
  blocked: () => ({
    state: 'blocked', email: null, plan: null, source: 'ANTHROPIC_API_KEY',
    message: 'An API key (ANTHROPIC_API_KEY) is set on this computer. Nightshift stopped before using it, so nothing was billed to it.',
  }),
  error: () => ({ state: 'error', email: null, plan: null, source: null, message: 'Claude Code did not answer within 30 seconds.' }),
  unknown: () => ({ state: 'unknown', email: null, plan: null, source: null, message: null }),
};
function claudeScenario(name) {
  const testMode = name === 'test_mode' || name === 'locked';
  const base = name === 'test_mode' ? 'connected' : name === 'locked' ? 'unknown' : STATUS[name] ? name : 'connected';
  // checked_at 'seeded' becomes "four minutes ago" on the mock's own clock (seeded scenarios move it).
  const status = { ...STATUS[base](), depth: 'light', checked_at: base === 'unknown' ? null : 'seeded', cost_usd: null };
  return {
    scenario: name,
    status,
    checking: false,
    testMode,
    locked: name === 'locked',
    // A not-signed-in owner who presses Connect is treated as signed in by the next check.
    signedIn: base !== 'not_signed_in',
  };
}
function isSim() {
  return Boolean(db?.claude?.testMode);
}
function claudeState() {
  const c = db.claude;
  const s = c.status;
  return {
    state: c.checking ? 'checking' : c.testMode ? 'test_mode' : s.state,
    email: s.email, plan: s.plan, source: s.source, message: s.message, depth: s.depth,
    checked_at: s.checked_at === 'seeded' ? new Date(nowMs() - 4 * 60000).toISOString() : s.checked_at,
    cost_usd: s.cost_usd, // beyond K.4: the cost of the last full check, for the result line
    test_mode: c.testMode, test_mode_locked: c.locked,
  };
}
function runClaudeCheck(depth) {
  const c = db.claude;
  c.checking = true;
  emit('claude.checking');
  later(1000, () => {
    c.checking = false;
    let next;
    if (c.status.state === 'blocked') next = STATUS.blocked();
    else if (!c.signedIn) next = STATUS.not_signed_in();
    else next = STATUS.connected();
    const cost = depth === 'full' && next.state === 'connected' ? 0.0004 : null;
    c.status = { ...next, depth, checked_at: now(), cost_usd: cost };
    log('claude.checked', 'member', db.owner.name, { details: { state: next.state, depth, source: next.source, ...(cost != null ? { cost_usd: cost } : {}) }, cost_usd: cost });
  });
}

function log(kind, actor_type, actor_name, extra = {}) {
  db.events.push({
    id: db.events.length + 1, ts: now(), actor_type, actor_name, kind,
    subject_type: extra.subject_type || null, details: extra.details || {},
    model: extra.model || null, tokens_in: extra.tokens_in ?? null, tokens_out: extra.tokens_out ?? null,
    cost_usd: extra.cost_usd ?? null,
  });
  if (actor_type === 'member' && db.p1.boss?.state === 'running' && !['session.login', 'session.logout', 'boss.started'].includes(kind)) {
    db.p1.bossMemberActs += 1;
  }
  emit(kind);
}

function say(body, kind = 'text', meta = {}) {
  db.messages.push({
    id: randomUUID(), author_type: 'agent', author_id: db.chief.id, author_name: db.chief.name,
    kind, body, meta, created_at: now(),
  });
}
function ownerSays(body) {
  db.messages.push({
    id: randomUUID(), author_type: 'member', author_id: 'member-1', author_name: db.owner.name,
    kind: 'text', body, meta: {}, created_at: now(),
  });
}

function capUsd() { return 10 + db.capRaised; }
// M.4: every company's spend today against the total cap.
function totalToday() { return Math.round(companies.reduce((sum, d) => sum + (d.spend || 0), 0) * 1000) / 1000; }
function totalCapUsd() { return flags.totalCap + totalRaised; }

function later(ms, fn) {
  if (db.sync) return fn();
  // A timer finishes the work of the company that started it, whatever company is on screen then.
  const owner = db;
  const t = setTimeout(() => {
    timers = timers.filter((x) => x !== t);
    withDb(owner, fn);
  }, ms);
  timers.push(t);
}

const agentById = (id) => db.agents.find((a) => a.id === id);
const typeLabel = (key) => db.p1.types[key]?.label || key;
function trustOf(agentId, typeKey) {
  const t = (db.p1.trust[agentId] ||= {});
  return (t[typeKey] ||= { rung: 'shadow', streak: 0, since_sample: 0 });
}

// ---------- agent settings (Phase 1.6, CONTRACTS.md S.1 to S.5) ----------
const MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
];
const RULE_MAX = 300;
const RULES_PER_KIND = 10;
const MOCK_PLAYBOOK = {
  chief: 'Chief is your lead agent. It does not do the work itself; workers do.\nIt words each brief from what you said, for you to edit and confirm.\n(Mock: the real text comes from the server.)',
  worker: '# Playbook\n\nThis is what the agent is told before it starts. It reads and drafts. Nothing it does leaves this computer.\n\n(Mock: the real text is the playbook file on the server.)',
};
const anyAgent = (id) => (db.chief?.id === id ? db.chief : agentById(id));
const lessonsOf = (a) => (a.lessons ||= []);
function pushLesson(a, text) {
  if (!a || !text) return;
  const list = lessonsOf(a);
  list.push(String(text).replace(/\s+/g, ' ').trim().slice(0, 500));
  if (list.length > 10) list.splice(0, list.length - 10);
}
function mockAddRule(a, { text, typeKey = null, source, taskId = null }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [400, 'bad_request', 'Write the rule.'];
  if (clean.length > RULE_MAX) {
    return [400, 'bad_request', source === 'send_back'
      ? `A standing rule can be at most ${RULE_MAX} characters. Shorten the note, or turn off Always do this.`
      : `A rule can be at most ${RULE_MAX} characters.`];
  }
  const same = db.rules.filter((r) => r.agent_id === a.id && !r.removed_at && r.type_key === typeKey);
  if (same.some((r) => r.text.toLowerCase() === clean.toLowerCase())) return null;
  if (same.length >= RULES_PER_KIND) {
    return [409, 'too_many_rules', `This agent already has ${RULES_PER_KIND} rules ${typeKey ? `on ${typeLabel(typeKey).toLowerCase()}` : 'for all its work'}. Remove one in its settings first.`];
  }
  const rule = { id: randomUUID(), agent_id: a.id, type_key: typeKey, text: clean, source, source_task_id: taskId, created_at: now(), removed_at: null };
  db.rules.push(rule);
  log('agent.rule_added', 'member', db.owner.name, { details: { agent_id: a.id, type: typeKey, source, rule_id: rule.id, text: clean } });
  return null;
}
function mockKinds(a) {
  return Object.entries(db.p1.trust[a.id] || {}).map(([key, t]) => ({ type_key: key, type_label: typeLabel(key), rung: t.rung, streak: t.streak }));
}
function mockFolder() {
  if (db.company.workspace_dir) return db.company.workspace_dir;
  return db.company.template === 'highsignal' ? 'C:\\projects\\highsignal' : 'C:\\projects\\nightshift\\workspace';
}
function mockTools(a) {
  if (a === db.chief) {
    const web = Boolean(db.company.web_search);
    return [{
      type_key: null, type_label: null, rung: 'none', runs: true, reads_folder: null, web_search: web, max_web_searches: web ? 3 : 0, database_read: false, actions: [],
      lines: web
        ? ['Web search in chat only, at most 3 searches per answer.', 'No other tools. Briefs and the Load Map run with no tools at all.', 'It cannot read files, send anything or contact anyone.']
        : ['No tools. Web search is off for this company, so Chief does not search either.', 'It cannot read files, send anything or contact anyone.'],
    }];
  }
  return mockKinds(a).map((k) => {
    const applicant = k.type_key === 'applicant_review';
    const max = applicant ? 2 : 3;
    const web = Boolean(db.company.web_search);
    const acting = applicant && k.rung !== 'shadow';
    const how = k.rung === 'copilot'
      ? 'May ask to mark applicants reviewed. It waits on the draft page until you approve it.'
      : 'May ask to mark applicants reviewed. On drafts that skip your review it runs only while a Keyring grant you gave covers it.';
    const lines = [`Reads the files in ${mockFolder()}. Nothing outside it.`];
    if (applicant) lines.push('Reads the applications database, read only.');
    lines.push(web ? `Searches the web, at most ${max} searches per draft.` : 'Web search is off for this company.');
    if (acting) lines.push(how);
    lines.push('It cannot write files, run commands, send anything or contact anyone.');
    return {
      type_key: k.type_key, type_label: k.type_label, rung: k.rung, runs: true, reads_folder: mockFolder(), web_search: web,
      max_web_searches: web ? max : 0, database_read: applicant,
      actions: acting ? [{ action: 'mark_reviewed', label: 'mark applicants reviewed', how }] : [], lines,
    };
  });
}
function mockNext(k) {
  const to = RUNGS[RUNGS.indexOf(k.rung) + 1];
  if (!to) return null;
  const allows = {
    copilot: k.type_key === 'applicant_review'
      ? 'It may ask for an action on its drafts, such as marking an applicant reviewed. Every draft still comes to you.'
      : 'Every draft still comes to you. This kind of work has no actions to ask for yet.',
    solo: 'You review one draft in 5. The rest are filed as done without your review. Nothing is sent to anyone.',
    silent: 'No drafts come to you for review; all are filed as done. Nothing is sent to anyone.',
  }[to];
  return { rung: to, label: RUNG_NAME[to], allows, earned: 'Earned with 5 approvals in a row, untouched. Chief then offers it.' };
}
function settingsView(a) {
  const chief = a === db.chief;
  const kinds = chief ? [] : mockKinds(a);
  const done = chief ? 0 : db.tasks.filter((t) => t.agent_id === a.id && t.result).length;
  const spec = a.specialist && a.type ? a.type : null;
  const does = chief
    ? 'Your lead agent. It words the briefs you confirm, sorts your answers onto the Load Map and answers your questions in chat. Workers do the work.'
    : spec
      ? `Specialist for ${String(spec.label).toLowerCase()}. It drafts that work for you to review. Nothing is sent to anyone.`
      : a.id === 'agent-worker'
        ? 'Reads each new applicant and drafts one review page against the entry rules. It never accepts, rejects or contacts anyone. A person decides.'
        : 'Takes the work you hand off from your Load Map and writes a first draft of each, for you to review. Nothing is sent to anyone.';
  return {
    agent: {
      id: a.id, name: a.name, kind: chief ? 'chief' : 'worker', role: chief ? 'chief' : a.specialist ? 'specialist' : 'worker',
      status: a.status, model: a.model, model_label: MODELS.find((x) => x.id === a.model)?.label || null,
      does, work: kinds.map(({ type_key, type_label }) => ({ type_key, type_label })),
      tools: mockTools(a),
      spend: { today_usd: Math.round(done * 0.07 * 100) / 100, cap_usd: 5 },
      red_lines: db.company.red_lines,
      red_lines_where: 'Change them on a brief card: open a brief from the map and press Edit red lines.',
      playbook: chief ? { title: 'How Chief works', text: MOCK_PLAYBOOK.chief } : { title: 'Its standing instructions', text: mockFullText(a) },
      instructions: mockInstructionsView(a),
      rules: db.rules
        .filter((r) => r.agent_id === a.id && !r.removed_at)
        .sort((x, y) => (x.type_key ? 1 : 0) - (y.type_key ? 1 : 0))
        .map((r) => ({ id: r.id, text: r.text, source: r.source, created_at: r.created_at, type_key: r.type_key, type_label: r.type_key ? typeLabel(r.type_key) : null })),
      lessons: lessonsOf(a).map((text, index) => ({ index, text })),
      rungs: !chief && db.p1.modules.trust_ladder === 'unlocked'
        ? kinds.map((k) => ({ ...k, rung_label: RUNG_NAME[k.rung], next: mockNext(k), can_move_down: k.rung !== 'shadow' }))
        : null,
    },
    models: MODELS,
    limits: { name_max: 24, rule_max: RULE_MAX, rules_per_kind: RULES_PER_KIND },
  };
}

// ---------- your own agents (Roster) ----------
const AGENTS_MAX = 10;
const NAME_MAX = 24;
const KIND_MAX = 60;
const INSTRUCTIONS_MAX = 4000;
const DEFAULT_MODEL = 'claude-sonnet-5-5';
// A few starters, matched quietly from the owner's words. The client never lists them.
const MOCK_STARTERS = [
  { key: 'social_posts', label: 'Social posts', words: ['social', 'post', 'posts', 'instagram', 'facebook', 'linkedin', 'caption'] },
  { key: 'money_owed', label: 'Money owed', words: ['invoice', 'invoices', 'owed', 'unpaid', 'payment', 'payments'] },
  { key: 'customer_replies', label: 'Customer replies', words: ['customer', 'customers', 'reply', 'replies'] },
];
const MOCK_STANDARD = 'Draft the work handed to you, for the owner to review.\nKeep it short and plain. Mark anything you are not sure of with [check].\nDraft only. Nothing is sent to anyone.\n\n(Mock: the real standard instructions come from the server.)';
function canMakeAgent() {
  if (!db?.owner) return false;
  if (flags.makeAgent) return true;
  return db.p1.modules.roster === 'unlocked' && db.company.template !== 'highsignal';
}
function mockSuggested(label, starter) {
  const work = String(label).toLowerCase();
  return [
    `You draft ${work} for ${db.company.name}.`,
    '',
    starter ? `Use what the owner wrote before about ${work} as the guide for voice and length.` : 'Ask yourself what the owner would want to read first, and put that first.',
    'Write in plain, short sentences. Mark anything you are not sure of with [check].',
    'Draft only. Nothing is sent or posted.',
    '',
    '(Mock: the real suggested text comes from the server.)',
  ].join('\n');
}
function mockOpenKinds() {
  return Object.values(db.p1.types)
    .filter((t) => !t.specialist && t.key !== 'general' && t.key !== 'applicant_review')
    .map((t) => ({ type_key: t.key, type_label: t.label }));
}
// { type_key } or { kind } to the kind of work it would own, or [status, code, message].
function mockResolveKind({ type_key, kind }) {
  let key;
  let label;
  let starter = null;
  if (type_key) {
    const t = db.p1.types[type_key];
    if (!t || type_key === 'general') return [400, 'bad_request', 'Pick one of the kinds of work on the list.'];
    key = t.key;
    label = t.label;
    starter = MOCK_STARTERS.find((x) => x.key === key)?.key || null;
  } else {
    const words = typeof kind === 'string' ? kind.replace(/\s+/g, ' ').trim() : '';
    if (!words) return [400, 'bad_request', 'Say what work it owns.'];
    if (words.length > KIND_MAX) return [400, 'bad_request', `Say it in at most ${KIND_MAX} characters.`];
    const lower = words.toLowerCase();
    const same = Object.values(db.p1.types).find((t) => t.label.toLowerCase() === lower);
    const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
    const match = MOCK_STARTERS.find((x) => x.words.some((w) => tokens.includes(w)));
    if (same) {
      key = same.key;
      label = same.label;
    } else if (/applica/.test(lower)) {
      key = 'applicant_review';
      label = typeLabel(key);
    } else if (match) {
      key = match.key;
      label = match.label;
      starter = match.key;
    } else {
      key = lower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'own_work';
      if (!/^[a-z]/.test(key)) key = `work_${key}`.slice(0, 40);
      label = words[0].toUpperCase() + words.slice(1);
    }
    if (key === 'general') return [409, 'has_specialist', 'Drafter already takes general drafting. Pick a narrower kind of work.'];
  }
  const owner = db.p1.types[key]?.specialist ? agentById(db.p1.types[key].specialist) : null;
  if (owner) return [409, 'has_specialist', `${owner.name} already owns ${label.toLowerCase()}. Open its settings to change how it works.`];
  return { key, label, starter };
}
function mockInstructionsView(a) {
  const max = INSTRUCTIONS_MAX;
  if (a === db.chief) return { editable: false, custom: false, text: '', version: 0, max };
  const own = a.instructions?.custom ? a.instructions : null;
  return {
    editable: Boolean(a.custom) || db.company.template !== 'highsignal',
    custom: Boolean(own),
    text: own ? own.text : MOCK_STANDARD,
    version: a.instructions?.version || 0,
    max,
  };
}
function mockFullText(a) {
  const own = a.instructions?.custom ? a.instructions.text : null;
  return own ? `${MOCK_PLAYBOOK.worker}\n\n## Your instructions for it\n\n${own}` : `${MOCK_PLAYBOOK.worker}\n\n${MOCK_STANDARD}`;
}
function checkInstructions(v) {
  if (typeof v !== 'string' || !v.trim()) return 'Write its instructions.';
  if (v.length > INSTRUCTIONS_MAX) return `Instructions can be at most ${INSTRUCTIONS_MAX} characters.`;
  return null;
}
function checkNewName(name) {
  if (!name) return 'Give it a name.';
  if (name.length > NAME_MAX) return `A name can be at most ${NAME_MAX} characters.`;
  if (/[\u0000-\u001F\u007F]/.test(name)) return 'That name has characters that are not allowed.';
  if ([db.chief, ...db.agents].some((x) => x.name && x.name.toLowerCase() === name.toLowerCase())) return 'Another agent already has that name.';
  return null;
}
function newAgentForm() {
  const full = flags.makeAgent === 'full' || db.agents.length >= AGENTS_MAX;
  return {
    can_create: !full,
    reason: full ? `This company has ${AGENTS_MAX} agents, the most it can have. Retire one before you make another.` : null,
    kinds: mockOpenKinds(),
    models: MODELS,
    default_model: DEFAULT_MODEL,
    limits: { name_max: NAME_MAX, instructions_max: INSTRUCTIONS_MAX, kind_max: KIND_MAX, agents_max: AGENTS_MAX, agents_now: full ? AGENTS_MAX : db.agents.length },
  };
}
function refuseNewAgent(res) {
  if (db.company.template === 'highsignal') return err(res, 403, 'highsignal', 'The High Signal sample keeps its own agents. Make your own in another company.');
  return err(res, 403, 'locked', 'Roster is not open yet.');
}
// Answers [201, agent] or [status, code, message].
function createAgent(body) {
  const form = newAgentForm();
  if (!form.can_create) return [409, 'too_many', form.reason];
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const badName = checkNewName(name);
  if (badName) return [400, 'bad_request', badName];
  const model = body.model || DEFAULT_MODEL;
  if (!MODELS.some((x) => x.id === model)) return [400, 'bad_request', `Pick one of these models: ${MODELS.map((x) => x.label).join(', ')}.`];
  const badText = checkInstructions(body.instructions);
  if (badText) return [400, 'bad_request', badText];
  const kind = mockResolveKind({ type_key: body.type_key, kind: body.kind });
  if (Array.isArray(kind)) return kind;
  if (!db.p1.types[kind.key]) db.p1.types[kind.key] = { key: kind.key, label: kind.label, specialist: null };
  const a = {
    id: `agent-${randomUUID().slice(0, 8)}`, name, status: 'idle', model, specialist: true, custom: true,
    type: { key: kind.key, label: kind.label }, instructions: { custom: true, text: body.instructions, version: 1 },
  };
  db.agents.push(a);
  db.p1.trust[a.id] = { [kind.key]: { rung: 'shadow', streak: 0, since_sample: 0 } };
  db.p1.types[kind.key].specialist = a.id;
  for (const t of db.tasks) if (t.type_key === kind.key && t.state === 'queued') t.agent_id = a.id;
  log('agent.created', 'member', db.owner.name, { details: { name, type: kind.key, specialist: true, custom: true, starter: kind.starter, model } });
  say(`${name} takes every ${kind.label.toLowerCase()} task from now on. It starts at Shadow, so every draft comes to you.`);
  return [201, a];
}

// ---------- Phase 0 flow ----------
function nameChief(name) {
  db.chief.name = name;
  log('chief.named', 'member', db.owner.name, { details: { name } });
  say(`${name}. Good. What did you do yesterday that you shouldn't have?`);
  log('chief.asked', 'agent', name);
}

function newBrief(fields) {
  const b = {
    id: randomUUID(), state: 'drafting', goal: '', done_looks_like: '', limits: '', check_in: '', access_needed: '',
    chief_note: null, source_answer: '', created_at: now(), confirmed_at: null, completed_at: null,
    type_key: 'applicant_review', load_item_id: null, standing: false, ...fields,
  };
  db.briefs.push(b);
  db.brief = b;
  return b;
}

function answer(text) {
  ownerSays(text);
  log('owner.answered', 'member', db.owner.name, { details: { text } });
  if (db.modules.briefs === 'locked') {
    db.modules.briefs = 'unlocked';
    db.modules.needs_you = 'unlocked';
    log('module.state_changed', 'system', null, { details: { module: 'needs_you', from: 'locked', to: 'unlocked' } });
  }
  say("Let's hand that off. I'll draft the brief.");
  if (isBlank()) {
    // C.3: the answer becomes a handed-off Load Map item and a Drafter brief for it.
    const item = addLoadItem(
      { title: shortTitle(text), detail: text, bucket: 'hand_off', state: 'handed_off', type_key: 'general', type_label: 'general drafting' },
      'answer',
      'agent',
    );
    const b = newBrief({ source_answer: text, type_key: 'general', load_item_id: item.id });
    item.brief_id = b.id;
  } else {
    newBrief({ source_answer: text });
  }
  db.chief.status = 'running';
  log('agent.run.started', 'agent', db.chief.name);
  later(DELAY, () => finishBriefDraft(text));
}

const isBlank = () => db.company.template === 'blank';

// At most 80 characters, cut at a word.
function shortTitle(text) {
  const t = String(text).trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
  if (t.length <= 80) return t;
  const cut = t.slice(0, 80);
  const at = cut.lastIndexOf(' ');
  return (at > 30 ? cut.slice(0, at) : cut).replace(/[,;:]$/, '');
}

function finishGeneralBriefDraft() {
  const item = db.p1.loadItems.find((i) => i.id === db.brief.load_item_id);
  const c = companyShape();
  const where = c.folder_is_default ? "Nightshift's workspace folder" : c.folder;
  const note = 'Drafter takes this one. Check the brief, then confirm.';
  Object.assign(db.brief, {
    state: 'draft',
    goal: `Draft "${item?.title || 'this'}" for you to review.`,
    done_looks_like: 'One draft in Needs You that you can approve, edit or send back.',
    limits: `Draft only. Nothing is sent to anyone. Follows the ${db.company.name} red lines.`,
    check_in: 'The draft lands in Needs You when it is done.',
    access_needed: `Read ${where}. ${c.web_search ? 'Web search.' : 'No web search.'}`,
    chief_note: note,
  });
  db.chief.status = 'idle';
  say(note, 'brief_card', { brief_id: db.brief.id });
  spend(0.18, db.chief.name);
  log('brief.drafted', 'agent', db.chief.name, { details: { matched_answer: true } });
}

function finishBriefDraft(text) {
  if (isBlank()) return finishGeneralBriefDraft();
  const matched = /applica|review|vett|screen/i.test(text);
  const note = matched
    ? 'Here is the brief. Applicant Reader drafts one page per new applicant. You decide on every one.'
    : "That one isn't something I can take yet. Today I can draft applicant reviews, so here is that brief.";
  Object.assign(db.brief, {
    state: 'draft',
    goal: 'Draft a one-page review for each new High Signal applicant.',
    done_looks_like: 'One page per applicant in Needs You: who they are, which entry rule the application shows, what is unverified, and questions to ask.',
    limits: 'Read only. No scores or rankings. Never accept, reject or contact an applicant. At most two web searches per applicant.',
    check_in: 'Each page lands in Needs You as it finishes. I tell you when all are in.',
    access_needed: 'Read access to the applications database and the entry rules. Web search.',
    chief_note: note,
  });
  db.chief.status = 'idle';
  say(note, 'brief_card', { brief_id: db.brief.id });
  spend(0.18, db.chief.name);
  log('brief.drafted', 'agent', db.chief.name, { details: { matched_answer: matched } });
}

function spend(usd, actor) {
  db.spend = Math.round((db.spend + usd) * 1000) / 1000;
  log('agent.run.finished', 'agent', actor, { model: 'claude-sonnet-5-5', tokens_in: 4200, tokens_out: 900, cost_usd: usd });
}

function newTask(brief, fields) {
  const t = {
    id: randomUUID(), brief_id: brief.id, state: 'queued', result: null, result_state: null, review_note: null, error: null,
    simulated: isSim(), created_at: now(), finished_at: null, reviewed_at: null, sampled: null, rung: null,
    kind: 'applicant', type_key: 'applicant_review', agent_id: db.worker.id, ...fields,
  };
  db.tasks.push(t);
  log('task.handed_off', fields.standing ? 'system' : 'member', fields.standing ? null : db.owner.name, {
    details: { type: t.type_key, agent_id: t.agent_id, ...(fields.standing ? { standing: true } : {}) },
  });
  return t;
}

function confirmBrief(brief = db.brief) {
  brief.state = 'confirmed';
  brief.confirmed_at = now();
  log('brief.confirmed', 'member', db.owner.name);
  if (brief.type_key === 'applicant_review') {
    brief.standing = true;
    const list = APPLICANTS;
    for (const a of list) newTask(brief, { subject_ref: a.id, subject_label: a.name, agent_id: applicantAgent().id });
    const n = list.length;
    say(`On it. ${n} applicants. Drafts land in Needs You as they finish.`);
    later(400, runNext);
    return n;
  }
  // A general brief from a Load Map item: one task for that item.
  const item = db.p1.loadItems.find((i) => i.id === brief.load_item_id);
  const agentId = db.p1.types[brief.type_key]?.specialist || 'agent-drafter';
  newTask(brief, {
    subject_ref: item?.id || null, subject_label: item?.title || brief.goal, kind: 'general', type_key: brief.type_key, agent_id: agentId,
  });
  say(`On it. ${agentById(agentId).name} has it. The draft lands in Needs You.`);
  later(400, runNext);
  return 1;
}

function applicantAgent() {
  const id = db.p1.types.applicant_review.specialist || db.worker.id;
  return agentById(id);
}

function generalDraft(task) {
  const t = task.subject_label || 'the task';
  if (isBlank()) {
    return {
      title: `Draft: ${t}`,
      summary: `A first pass at "${t}", written from what you told ${db.chief.name}. Read it, change what is off, then use it yourself.`,
      draft: `${isSim() ? '[SIMULATED]\n\n' : ''}Hi everyone,\n\nHere is this week in one place, so nobody has to dig for it:\n\n1. Saturday practice, 9:00 to 10:30, main gym. Doors open at 8:45.\n2. Bring a water bottle and indoor shoes.\n3. If plans change, reply to this note and I will sort it out.\n\nSee you Saturday,\n${db.owner.name}`,
      assumptions: ['You send this yourself. Nightshift sends nothing.', 'Times and place are placeholders until you check them.'],
      questions: ['Is anything different this week, like a new time or a closed gym?'],
      sources: ['Your answer to the daily question'],
    };
  }
  return {
    title: `Draft: ${t}`,
    summary: `A first pass at "${t}", written from what you told ${db.chief.name}. Read it, change what is off, then use it yourself.`,
    draft: `${isSim() ? '[SIMULATED]\n\n' : ''}Hi {first name},\n\nGreat to see you at Thursday's intro session. A quick follow-up so the thread does not go cold:\n\n1. You mentioned hiring your first ops lead. Two members have done this in the last year and offered to share notes.\n2. The next small-group session is on the 12th. Reply here if you want a seat.\n\nNo need to reply if neither fits right now.\n\nMichael`,
    assumptions: ['Follow-ups go out from your own email, not from Nightshift.', 'Each member attended the most recent intro session.'],
    questions: ['Should the second point name the two members, or keep it general?'],
    sources: ['Your answer to the daily question', 'Load Map item'],
  };
}

let runs = 0;
function capHitBody(scope, agentName) {
  if (scope === 'total') {
    return {
      scope: 'total', today_usd: totalToday(), cap_usd: totalCapUsd(),
      message: `All your companies together reached $${totalCapUsd().toFixed(2)} today. Raise it by $5.00 for today, or wait until tomorrow.`,
    };
  }
  return {
    scope: 'company', today_usd: db.spend, cap_usd: capUsd(),
    message: `${agentName} stopped because today's spend reached the $${capUsd().toFixed(2)} cap. Raise it by $5.00 for today, or wait until tomorrow.`,
  };
}

function runNext() {
  // M.3: an archived company starts no new work.
  if (db.company.archived_at) return;
  if (db.tasks.some((t) => t.state === 'running')) return;
  const task = db.tasks.find((t) => t.state === 'queued');
  if (!task) return maybeComplete();
  const agent = agentById(task.agent_id) || db.worker;
  const hit =
    flags.cap === 'total' ? (totalToday() >= totalCapUsd() - 0.0001 ? 'total' : null)
      : flags.cap && db.spend >= capUsd() - 0.0001 ? 'company' : null;
  if (hit) {
    db.tasks.filter((t) => t.state === 'queued').forEach((t) => (t.state = 'blocked'));
    const body = capHitBody(hit, agent.name);
    if (!db.inbox.some((i) => i.kind === 'spend_cap' && i.state === 'open')) {
      openItem('spend_cap', "Today's cap is reached", null, null, body);
    }
    log('spend.cap_hit', 'system', null, { details: { scope: hit, today_usd: body.today_usd, cap_usd: body.cap_usd } });
    return;
  }
  task.state = 'running';
  agent.status = 'running';
  runs += 1;
  log('task.started', 'agent', agent.name);
  const failThis = flags.error && task.subject_ref === 'app-1003' && !task.error;
  later(DELAY, () => {
    agent.status = 'idle';
    if (failThis) {
      task.state = 'failed';
      task.error = { code: 'timeout', message: 'The run took longer than 240 seconds and was stopped.' };
      openItem('agent_error', `Couldn't draft ${task.subject_label}`, task, null, {
        message: `${agent.name} ran out of time on this one and stopped. Nothing was sent. You can try again or dismiss it.`,
      });
      log('task.failed', 'agent', agent.name, { details: { error: task.error } });
    } else {
      finishTask(task, agent);
    }
    spend(flags.cap ? 2.6 : 0.07, agent.name);
    runNext();
  });
}

function finishTask(task, agent) {
  const tr = trustOf(agent.id, task.type_key);
  task.rung = tr.rung;
  task.finished_at = now();
  if (task.kind === 'general') {
    task.result = generalDraft(task);
  } else {
    const a = ALL_APPLICANTS.find((x) => x.id === task.subject_ref);
    task.result = { applicant_id: a.id, ...a.page, sources: ['application record', 'entry-rules.md'] };
  }
  log('task.finished', 'agent', agent.name, { details: { type: task.type_key } });
  bumpScore(agent.id);
  const actionReq = task.kind === 'applicant' && tr.rung !== 'shadow'
    ? [{ id: randomUUID(), task_id: task.id, agent_id: agent.id, action: 'mark_reviewed', params: { applicant_id: task.subject_ref }, state: 'waiting' }]
    : [];
  for (const pa of actionReq) {
    db.p1.actions.push(pa);
    log('action.requested', 'agent', agent.name, { details: { pending_action_id: pa.id, action: pa.action, summary: `mark ${task.subject_ref} reviewed` } });
  }
  let toReview = tr.rung === 'shadow' || tr.rung === 'copilot';
  if (tr.rung === 'solo') {
    tr.since_sample += 1;
    if (tr.since_sample >= 5) {
      tr.since_sample = 0;
      toReview = true;
      task.sampled = true;
      log('result.sampled', 'system', null, { details: { agent_id: agent.id, type: task.type_key } });
    }
  }
  if (toReview) {
    task.state = 'needs_you';
    task.result_state = 'draft';
    const title = task.kind === 'general' ? `Draft: ${task.subject_label}` : `Draft page: ${task.subject_label}`;
    const body = { agent_name: agent.name };
    if (task.sampled) body.sampled = true;
    if (tr.rung === 'copilot' && actionReq.length) {
      body.pending_action_ids = actionReq.map((x) => x.id);
      body.actions = actionReq.map((x) => ({ id: x.id, action: x.action, label: 'Mark reviewed' }));
    }
    const item = openItem('draft_review', title, task, task.subject_label, body);
    db.firstDraftDelivered = true;
    log('draft.delivered', 'agent', agent.name, { details: { needs_you_id: item.id } });
  } else {
    task.state = 'done';
    task.result_state = 'shipped';
    log('result.shipped', 'system', null, { details: { agent_id: agent.id, type: task.type_key, rung: tr.rung } });
    for (const pa of actionReq) runAction(pa);
  }
}

function bumpScore(agentId) {
  const k = dayKeyOf(db.p1.day);
  db.p1.finishedByDay[k] = (db.p1.finishedByDay[k] || 0) + 1;
  db.p1.finishedByAgent[agentId] = (db.p1.finishedByAgent[agentId] || 0) + 1;
  if (db.p1.boss?.state === 'running') {
    db.p1.boss.shipped.push({ task_id: randomUUID(), label: 'task' });
  }
}

function maybeComplete() {
  for (const b of db.briefs) {
    if (b.state !== 'confirmed') continue;
    const mine = db.tasks.filter((t) => t.brief_id === b.id);
    if (!mine.length || mine.some((t) => ['queued', 'running', 'blocked'].includes(t.state))) continue;
    b.state = 'completed';
    b.completed_at = now();
    log('brief.completed', 'system', null, { details: { tasks: mine.length } });
    if (b.type_key === 'applicant_review' && !b.announced) {
      b.announced = true;
      say(`All ${mine.length} drafts are in Needs You. Nothing was sent to anyone.`);
    }
  }
}

function openItem(kind, title, task, subject, body) {
  const item = {
    id: randomUUID(), kind, title, state: 'open', resolution: null, created_at: now(), resolved_at: null,
    task_id: task?.id || null, subject_label: subject ?? task?.subject_label ?? null, body,
  };
  db.inbox.push(item);
  log('needs_you.opened', 'system', null, { details: { kind } });
  return item;
}

function validPage(p) {
  if (!p || typeof p !== 'object') return 'edited_result must be an object.';
  for (const k of ['applicant_id', 'headline', 'summary']) if (typeof p[k] !== 'string' || !p[k]) return `${k} is required.`;
  if (!Array.isArray(p.rule_checks) || p.rule_checks.length !== 3) return 'rule_checks must have three entries.';
  const order = ['revenue', 'role', 'track_record'];
  for (let i = 0; i < 3; i++) {
    const r = p.rule_checks[i];
    if (r.rule !== order[i]) return 'rule_checks out of order.';
    if (!['shown', 'not_shown', 'unclear'].includes(r.status)) return 'bad status.';
    if (typeof r.evidence !== 'string' || typeof r.note !== 'string') return 'evidence and note must be strings.';
  }
  for (const k of ['unverified', 'questions', 'sources']) if (!Array.isArray(p[k]) || p[k].some((x) => typeof x !== 'string')) return `${k} must be a list of strings.`;
  if (!Array.isArray(p.web_checks)) return 'web_checks must be a list.';
  const allowed = new Set(['applicant_id', 'headline', 'summary', 'rule_checks', 'unverified', 'questions', 'web_checks', 'sources']);
  for (const k of Object.keys(p)) if (!allowed.has(k)) return `Unknown field ${k}.`;
  return null;
}

function validGeneral(p) {
  if (!p || typeof p !== 'object') return 'edited_result must be an object.';
  for (const k of ['title', 'summary', 'draft']) if (typeof p[k] !== 'string' || !p[k].trim()) return `${k} is required.`;
  if (p.draft.length > 6000) return 'draft is too long.';
  for (const k of ['assumptions', 'questions', 'sources']) if (!Array.isArray(p[k]) || p[k].some((x) => typeof x !== 'string')) return `${k} must be a list of strings.`;
  const allowed = new Set(['title', 'summary', 'draft', 'assumptions', 'questions', 'sources']);
  for (const k of Object.keys(p)) if (!allowed.has(k)) return `Unknown field ${k}.`;
  return null;
}

function liveGrant(agentId, action) {
  return db.p1.grants.find((g) => g.agent_id === agentId && g.action === action && !g.revoked_at && Date.parse(g.expires_at) > nowMs());
}

function runAction(pa) {
  const agent = agentById(pa.agent_id);
  const grant = liveGrant(pa.agent_id, pa.action);
  if (!grant) {
    const already = db.p1.actions.some((x) => x !== pa && x.state === 'blocked' && x.agent_id === pa.agent_id && x.action === pa.action);
    pa.state = 'blocked';
    if (!already) {
      log('task.blocked_on_access', 'system', null, {
        details: { agent_id: agent.id, agent_name: agent.name, type: 'applicant_review', action: pa.action, action_label: 'mark applicants reviewed', scope_label: 'Status only', days: 7 },
      });
    }
  } else {
    pa.state = 'done';
    pa.grant_id = grant.id;
    log('action.executed', 'system', null, { details: { pending_action_id: pa.id, action: pa.action, grant_id: grant.id } });
  }
  syncActionStates();
}

// Mirror each pending action's state onto the Needs You item it rode on (so the page can show it).
function syncActionStates() {
  for (const item of db.inbox) {
    if (!Array.isArray(item.body?.actions)) continue;
    item.body.actions = item.body.actions.map((a) => {
      const pa = db.p1.actions.find((x) => x.id === a.id);
      return pa ? { ...a, state: pa.state } : a;
    });
  }
}

function resolveItem(item, { action, edited_result, note, always }) {
  const task = db.tasks.find((t) => t.id === item.task_id);
  const allowed = { draft_review: ['approve', 'approve_edited', 'send_back'], spend_cap: ['raise_cap', 'wait'], agent_error: ['retry', 'dismiss'] }[item.kind];
  if (!allowed || !allowed.includes(action)) return [400, { error: 'bad_action', message: `Action ${action} does not fit a ${item.kind} item.` }];
  if (action === 'approve_edited') {
    const errText = task?.kind === 'general' ? validGeneral(edited_result) : validPage(edited_result);
    if (errText) return [400, { error: 'invalid_result', message: errText }];
    task.result = edited_result;
  }
  if (action === 'send_back' && !(typeof note === 'string' && note.trim())) return [400, { error: 'note_required', message: 'A note is required.' }];
  if (always !== undefined && typeof always !== 'boolean') return [400, { error: 'bad_request', message: 'always must be true or false.' }];
  if (always === true && !(item.kind === 'draft_review' && action === 'send_back')) return [400, { error: 'bad_request', message: 'Always do this goes with Send back.' }];
  // Always do this: the note also becomes a standing rule for that agent and kind of work (Phase 1.6).
  if (always === true) {
    const agent = agentById(task?.agent_id);
    const bad = agent && mockAddRule(agent, { text: note, typeKey: task.type_key, source: 'send_back', taskId: task.id });
    if (bad) return [bad[0], { error: bad[1], message: bad[2] }];
  }
  item.state = 'resolved';
  item.resolution = action;
  item.resolved_at = now();
  if (item.kind === 'draft_review') {
    task.state = 'done';
    task.reviewed_at = now();
    task.result_state = { approve: 'approved_untouched', approve_edited: 'approved_edited', send_back: 'sent_back' }[action];
    if (note) task.review_note = note;
    log(`result.${task.result_state}`, 'member', db.owner.name, { details: { agent_id: task.agent_id, type: task.type_key, note } });
    // Send-back notes and edit summaries become lessons, as on the server.
    if (action === 'send_back') pushLesson(agentById(task.agent_id), note);
    if (action === 'approve_edited') pushLesson(agentById(task.agent_id), `The owner edited your draft on ${typeLabel(task.type_key).toLowerCase()}.`);
    const tr = trustOf(task.agent_id, task.type_key);
    if (action === 'approve') tr.streak += 1;
    else {
      const from = tr.rung;
      const to = RUNGS[Math.max(RUNGS.indexOf(from) - 1, 0)];
      tr.streak = 0;
      if (to !== from) {
        tr.rung = to;
        log('trust.demoted', 'system', null, { details: { type: task.type_key, from, to, reason: action } });
      }
    }
    const ids = item.body?.pending_action_ids || [];
    for (const id of ids) {
      const pa = db.p1.actions.find((x) => x.id === id);
      if (!pa || pa.state !== 'waiting') continue;
      if (action === 'approve') {
        log('action.approved', 'member', db.owner.name, { details: { pending_action_id: id, action: pa.action } });
        runAction(pa);
      } else {
        pa.state = 'declined';
        log('action.declined', 'member', db.owner.name, { details: { pending_action_id: id, action: pa.action } });
      }
    }
    syncActionStates();
  }
  if (action === 'raise_cap') {
    // A total-cap item raises the total of all companies (M.4); otherwise this company's cap.
    if (item.body?.scope === 'total') {
      totalRaised += 5;
      log('spend.cap_raised', 'member', db.owner.name, { details: { scope: 'total', amount_usd: 5 } });
    } else {
      db.capRaised += 5;
      log('spend.cap_raised', 'member', db.owner.name, { details: { amount_usd: 5 } });
    }
    db.tasks.filter((t) => t.state === 'blocked').forEach((t) => (t.state = 'queued'));
    flags.cap = false;
    later(300, runNext);
  }
  if (action === 'retry' && task) {
    task.state = 'queued';
    later(300, runNext);
  }
  log('needs_you.resolved', 'member', db.owner.name, { details: { kind: item.kind, action } });
  maybeComplete();
  return [200, { ok: true }];
}

// "Where are my drafts?" and the like ask for the Drafts list (server/agents/simulate.js uses the same words).
const DRAFTS_ASK = /\bwhere\b.*\bdrafts?\b|\b(all|my|old|older|past|every)\s+(of\s+)?(my\s+)?drafts\b|\bdrafts\s+list\b/;

// One draft_review item as the drafts routes see it: its result, status and agent.
function mockDraft(id) {
  const item = db.inbox.find((i) => i.id === id && i.kind === 'draft_review');
  const task = item && db.tasks.find((t) => t.id === item.task_id);
  if (!item || !task?.result) return null;
  // The mock keeps the action name as the resolution; the server keeps the result state.
  const status = item.state === 'open' ? 'waiting'
    : { approve: 'approved', approve_edited: 'approved_edited', send_back: 'sent_back' }[item.resolution] || 'resolved';
  return { item, result: task.result, status, title: draftTitle(task.result, item), agent: agentById(task.agent_id)?.name || null };
}

// ---------- Phase 1: the guide (rules over the mock's state) ----------
function fill(text, vars) {
  return String(text || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
}

function blockedSubject(key) {
  if (db.p1.accepted.has(key)) return true;
  const until = db.p1.snoozed[key];
  return until != null && until > db.p1.day;
}

// The first offer whose trigger holds, in framework order. Mirrors P1.4 loosely.
function candidates() {
  const p = db.p1;
  const out = [];
  const applicantTasks = db.tasks.filter((t) => t.type_key === 'applicant_review').length;
  const completed = db.briefs.some((b) => b.state === 'completed' && b.completed_at && localKey(Date.parse(b.completed_at)) < dayKeyOf(p.day));
  for (const m of MODULE_ORDER) {
    const u = UNLOCK[m];
    if (!u) continue;
    if (p.modules[m] === 'unlocked' && !u.repeat) continue;
    if (m === 'load_map' && completed && !blockedSubject('load_map')) {
      out.push({ module: m, kind: u.kind, subject: {}, subject_key: 'load_map', vars: {} });
    }
    if (m === 'drafts' && !blockedSubject('drafts')) {
      // Finished drafts: approved as is or with edits (the framework counts both events).
      const n = db.tasks.filter((t) => t.result_state === 'approved_untouched' || t.result_state === 'approved_edited').length;
      if (n >= (u.when?.count || 4)) out.push({ module: m, kind: u.kind, subject: {}, subject_key: 'drafts', vars: { count: n } });
    }
    if (m === 'roster') {
      for (const [key, t] of Object.entries(p.types)) {
        if (key === 'general' || t.specialist) continue;
        const n = db.tasks.filter((x) => x.type_key === key).length;
        const sk = `roster:${key}`;
        if (n >= 5 && !blockedSubject(sk)) out.push({ module: m, kind: u.kind, subject: { type: key, agent_id: key === 'applicant_review' ? db.worker.id : null, count: n }, subject_key: sk, vars: { count: n, type: t.label.toLowerCase() } });
      }
    }
    if (m === 'trust_ladder') {
      for (const a of db.agents) {
        for (const [typeKey, tr] of Object.entries(p.trust[a.id] || {})) {
          if (tr.streak < 5 || tr.rung === 'silent') continue;
          const to = RUNGS[RUNGS.indexOf(tr.rung) + 1];
          const sk = `trust_ladder:${a.id}:${typeKey}:${to}`;
          if (!blockedSubject(sk)) out.push({ module: m, kind: u.kind, subject: { agent_id: a.id, type: typeKey, from: tr.rung, to }, subject_key: sk, vars: { agent: a.name, streak: tr.streak, next_rung: RUNG_NAME[to] } });
        }
      }
    }
    if (m === 'keyring') {
      const blocked = p.actions.find((x) => x.state === 'blocked');
      if (blocked) {
        const a = agentById(blocked.agent_id);
        const sk = `keyring:${a.id}:${blocked.action}`;
        if (!blockedSubject(sk)) out.push({ module: m, kind: u.kind, subject: { agent_id: a.id, action: blocked.action, scope_label: 'Status only', days: 7 }, subject_key: sk, vars: { agent: a.name, action_label: 'mark applicants reviewed', scope_label: 'Status only', days: 7 } });
      }
    }
    if (m === 'google' && googleAvailable() && !blockedSubject('google')) {
      // Copies and saves to folder together (the framework counts both events).
      const n = db.events.filter((e) => e.kind === 'draft.copied' || e.kind === 'draft.exported').length;
      if (n >= (u.when?.count || 3)) out.push({ module: m, kind: u.kind, subject: {}, subject_key: 'google', vars: { count: n } });
    }
    if (m === 'scoreboard' && p.day >= 8 && !blockedSubject('scoreboard')) {
      out.push({ module: m, kind: u.kind, subject: {}, subject_key: 'scoreboard', vars: { count: score().this_week } });
    }
  }
  return out;
}

function evaluate() {
  const p = db.p1;
  if (flags.phase0 || p.offer || p.offersToday >= (FRAMEWORK.limits?.offers_per_day || 1)) return;
  const [c] = candidates();
  if (!c) return;
  makeOffer(c);
}

function makeOffer(c) {
  const p = db.p1;
  const u = UNLOCK[c.module];
  const t = TWEAK[c.module] || { fields: [] };
  const offer = {
    id: randomUUID(), module: c.module, kind: c.kind, say: fill(u.say, c.vars), cta: u.cta, subject: c.subject,
    subject_key: c.subject_key, tweak_fields: t.fields, requires_tweak: Boolean(t.requires), created_at: now(),
  };
  p.offer = offer;
  p.offersToday += 1;
  if (p.modules[c.module] === 'locked') p.modules[c.module] = 'offered';
  say(offer.say, 'notice', { offer_id: offer.id });
  log('offer.made', 'agent', db.chief.name, { details: { module: c.module, kind: c.kind, subject_key: c.subject_key, say: offer.say } });
}

function unlockModule(m) {
  const from = db.p1.modules[m];
  if (from === 'unlocked') return;
  db.p1.modules[m] = 'unlocked';
  log('module.state_changed', 'system', null, { details: { module: m, from, to: 'unlocked' } });
}

function answerOffer(offer, answerKind, tweak) {
  const p = db.p1;
  if (!['accepted', 'tweaked', 'snoozed'].includes(answerKind)) return [400, { error: 'bad_answer', message: 'Answer must be accepted, tweaked or snoozed.' }];
  if (answerKind !== 'snoozed' && offer.requires_tweak && answerKind !== 'tweaked') return [400, { error: 'tweak_required', message: 'Name the specialist first.' }];
  if (answerKind === 'tweaked') {
    if (!tweak || typeof tweak !== 'object') return [400, { error: 'bad_tweak', message: 'Missing fields.' }];
    if (offer.module === 'roster') {
      const name = typeof tweak.name === 'string' ? tweak.name.trim() : '';
      if (name.length < 1 || name.length > 24) return [400, { error: 'bad_tweak', message: 'Pick a name of 1 to 24 characters.' }];
      if (db.agents.some((a) => a.name.toLowerCase() === name.toLowerCase() && a.id !== offer.subject.agent_id)) return [400, { error: 'bad_tweak', message: 'Another agent already has that name.' }];
    }
    if (offer.module === 'keyring' && tweak.days != null && !(Number.isInteger(tweak.days) && tweak.days >= 1 && tweak.days <= 30)) {
      return [400, { error: 'bad_tweak', message: 'Days must be a whole number from 1 to 30.' }];
    }
  }
  p.offer = null;
  log('offer.answered', 'member', db.owner.name, { details: { module: offer.module, kind: offer.kind, answer: answerKind, tweak: tweak || null } });
  if (answerKind === 'snoozed') {
    p.snoozed[offer.subject_key] = p.day + (FRAMEWORK.limits?.snooze_days || 3);
    if (p.modules[offer.module] === 'offered') p.modules[offer.module] = 'snoozed';
    if (!db.sync) say('Okay. I will ask again in a few days.');
    return [200, { ok: true }];
  }
  p.accepted.add(offer.subject_key);
  const fx = EFFECTS[offer.module];
  if (fx) fx(offer, tweak || {});
  unlockModule(offer.module);
  evaluate();
  return [200, { ok: true }];
}

const EFFECTS = {
  load_map() {
    seedLoadItems();
    say(`Here it is. ${db.p1.loadItems.filter((i) => i.state === 'open').length} things still on you, sorted into keep and hand off.`);
  },
  roster(offer, tweak) {
    const { type } = offer.subject;
    const name = tweak.name.trim();
    if (type === 'applicant_review') {
      const a = db.worker;
      const from = a.name;
      a.name = name;
      a.specialist = true;
      a.type = { key: type, label: typeLabel(type) };
      db.p1.types[type].specialist = a.id;
      log('agent.renamed', 'member', db.owner.name, { details: { from, to: name } });
      for (const item of db.inbox) if (item.body?.agent_name === from) item.body.agent_name = name;
      say(`${name} now owns every applicant review.`);
    } else {
      const drafterTrust = trustOf('agent-drafter', type);
      const a = { id: `agent-${randomUUID().slice(0, 8)}`, name, status: 'idle', model: 'claude-sonnet-5-5', specialist: true, type: { key: type, label: typeLabel(type) } };
      db.agents.push(a);
      db.p1.trust[a.id] = { [type]: { ...drafterTrust } };
      db.p1.types[type].specialist = a.id;
      for (const t of db.tasks) if (t.type_key === type && t.state === 'queued') t.agent_id = a.id;
      log('agent.created', 'member', db.owner.name, { details: { name, type, specialist: true, from_agent_id: 'agent-drafter' } });
      say(`${name} takes every ${typeLabel(type).toLowerCase()} task from now on.`);
    }
  },
  trust_ladder(offer) {
    const { agent_id, type, from, to } = offer.subject;
    const tr = trustOf(agent_id, type);
    tr.rung = to;
    tr.streak = 0;
    tr.since_sample = 0;
    log('trust.promoted', 'member', db.owner.name, { details: { type, from, to } });
    say(`${agentById(agent_id).name} is at ${RUNG_NAME[to]} now.`);
  },
  keyring(offer, tweak) {
    const s = offer.subject;
    const days = Math.min(tweak.days ?? s.days ?? 7, 30);
    const g = {
      id: randomUUID(), agent_id: s.agent_id, agent_name: agentById(s.agent_id).name, action: s.action, action_label: 'mark applicants reviewed',
      scope: s.scope_label, expires_at: new Date(nowMs() + days * DAY_MS).toISOString(), revoked_at: null, expired_logged: false,
    };
    db.p1.grants.push(g);
    log('grant.created', 'member', db.owner.name, { details: { grant_id: g.id, agent_id: g.agent_id, action: g.action, scope: g.scope, days, expires_at: g.expires_at } });
    for (const pa of db.p1.actions.filter((x) => x.state === 'blocked' && x.agent_id === s.agent_id)) runAction(pa);
    say(`Granted for ${days} days. ${g.agent_name} marked the waiting applicants reviewed.`);
  },
  scoreboard() {
    say('Pick an afternoon. I will keep the list.');
  },
};

// ---------- Phase 1: Load Map ----------
function addLoadItem(fields, source = 'owner', actor = 'member') {
  const item = {
    id: randomUUID(), title: '', detail: '', bucket: 'undecided', reason: '', type_key: null, type_label: null,
    source, source_event_id: null, state: 'open', brief_id: null, created_at: now(), updated_at: now(), ...fields,
  };
  db.p1.loadItems.push(item);
  log('loadmap.item_added', actor, actor === 'member' ? db.owner.name : db.chief.name, { details: { title: item.title, bucket: item.bucket, source } });
  return item;
}

function seedLoadItems() {
  if (db.p1.loadItems.length) return;
  const applicantBrief = db.briefs.find((b) => b.type_key === 'applicant_review' && b.state !== 'draft');
  addLoadItem({ title: 'Review new member applications', bucket: 'hand_off', type_key: 'applicant_review', type_label: 'applicant reviews', state: applicantBrief ? 'handed_off' : 'open', brief_id: applicantBrief?.id || null, reason: 'Already handed off.' }, 'answer', 'agent');
  addLoadItem({ title: 'Follow up with members after intros', bucket: 'hand_off', type_key: 'member_followups', type_label: 'member follow-ups', reason: 'Same shape every week. You approve each one.' }, 'answer', 'agent');
  addLoadItem({ title: 'Weekly session invites', bucket: 'hand_off', type_key: 'session_invites', type_label: 'session invites', reason: 'A draft from last week plus this week\'s date.' }, 'answer', 'agent');
  addLoadItem({ title: 'Refund requests', bucket: 'keep', reason: 'Money decisions stay with you.' }, 'answer', 'agent');
  addLoadItem({ title: 'Ambassador outreach', bucket: 'keep', reason: 'Relationships stay with you.' }, 'answer', 'agent');
  addLoadItem({ title: 'Update the pricing page copy', bucket: 'undecided', reason: 'Pricing is yours. Drafting the copy could be handed off.' }, 'answer', 'agent');
}

function loadMapState() {
  const items = db.p1.loadItems.filter((i) => i.state !== 'dropped');
  const counts = { keep: 0, hand_off: 0, undecided: 0, handed_off: 0 };
  for (const i of items) {
    if (i.state === 'open') counts[i.bucket] += 1;
    else counts.handed_off += 1;
  }
  return { items, counts };
}

function handOff(item) {
  const key = item.type_key || 'general';
  if (!db.p1.types[key]) db.p1.types[key] = { key, label: item.type_label ? item.type_label[0].toUpperCase() + item.type_label.slice(1) : key, specialist: null };
  const agentId = db.p1.types[key].specialist || 'agent-drafter';
  trustOf(agentId, key);
  const b = newBrief({ type_key: key, load_item_id: item.id, source_answer: `${item.title}${item.detail ? `\n${item.detail}` : ''}` });
  item.state = 'handed_off';
  item.brief_id = b.id;
  item.updated_at = now();
  log('loadmap.item_handed_off', 'member', db.owner.name, { details: { brief_id: b.id, type: key } });
  say("Let's hand that off. I'll draft the brief.");
  db.chief.status = 'running';
  later(DELAY, () => {
    const worker = agentById(agentId);
    Object.assign(b, {
      state: 'draft',
      goal: `Draft "${item.title}" for you to review.`,
      done_looks_like: 'One draft in Needs You you can approve, edit or send back.',
      limits: 'Draft only. Nothing is sent to anyone. No pricing or refund decisions.',
      check_in: 'The draft lands in Needs You when it is done.',
      access_needed: 'None beyond what you tell it.',
      chief_note: `${worker.name} takes this one. Check the brief, then confirm.`,
    });
    db.chief.status = 'idle';
    say(b.chief_note, 'brief_card', { brief_id: b.id });
    log('brief.drafted', 'agent', db.chief.name, { details: { matched_answer: true } });
  });
  return b;
}

// ---------- Phase 1: days, feed, question, boss, score ----------
function advance(hours) {
  const p = db.p1;
  p.offsetMs += hours * 3600 * 1000;
  p.hour += hours;
  while (p.hour >= 24) {
    p.hour -= 24;
    newDay();
  }
  tick();
}

function tick() {
  const p = db.p1;
  for (const g of p.grants) {
    if (!g.revoked_at && !g.expired_logged && Date.parse(g.expires_at) <= nowMs()) {
      g.expired_logged = true;
      log('grant.expired', 'system', null, { details: { grant_id: g.id, action: g.action } });
    }
  }
  if (p.boss?.state === 'running' && Date.parse(p.boss.ends_at) <= nowMs()) endBoss(p.bossMemberActs ? 'interrupted' : 'cleared');
  evaluate();
}

function newDay() {
  const p = db.p1;
  p.day += 1;
  p.offersToday = 0;
  log('day.started', 'system', null, { details: { day: dayKeyOf(p.day) } });
  if (db.briefs.length && db.chief.name) {
    say(DAY_Q, 'text', { daily: true });
    log('chief.asked', 'agent', db.chief.name, { details: { question: DAY_Q, daily: true, day: dayKeyOf(p.day) } });
    p.dayQuestionOpen = true;
  }
  feed(2);
}

function feed(n) {
  const p = db.p1;
  const standing = db.briefs.find((b) => b.standing);
  if (!standing) return;
  const ids = [];
  for (let i = 0; i < n && p.poolIndex < POOL.length; i++, p.poolIndex++) {
    const a = POOL[p.poolIndex];
    ids.push(a.id);
    newTask(standing, { subject_ref: a.id, subject_label: a.name, agent_id: applicantAgent().id, standing: true });
  }
  if (ids.length) {
    log('sample.fed', 'system', null, { details: { count: ids.length, ids } });
    later(300, runNext);
  }
}

function answerDaily(text) {
  const p = db.p1;
  ownerSays(text);
  p.dayQuestionOpen = false;
  log('owner.answered', 'member', db.owner.name, { details: { text, daily: true, day: dayKeyOf(p.day) } });
  if (p.modules.load_map === 'unlocked') {
    const parts = text.split(/(?:\.\s+|,\s+|\band\b)/i).map((x) => x.trim().replace(/\.$/, '')).filter((x) => x.length > 2).slice(0, 4);
    for (const t of parts) addLoadItem({ title: t[0].toUpperCase() + t.slice(1, 80), bucket: 'undecided' }, 'answer', 'agent');
    say(`Got it. ${parts.length} new on your Load Map.`);
  } else {
    say("Noted. I'm keeping a list.");
  }
}

function score() {
  const p = db.p1;
  const by_day = [];
  for (let d = p.day - 6; d <= p.day; d++) by_day.push({ day: dayKeyOf(d), n: d >= 1 ? p.finishedByDay[dayKeyOf(d)] || 0 : 0 });
  let last = 0;
  for (let d = p.day - 13; d <= p.day - 7; d++) if (d >= 1) last += p.finishedByDay[dayKeyOf(d)] || 0;
  return {
    this_week: by_day.reduce((s, x) => s + x.n, 0),
    last_week: last,
    by_day,
    by_agent: db.agents.map((a) => ({ agent_id: a.id, name: a.name, n: p.finishedByAgent[a.id] || 0 })).filter((a) => a.n > 0),
  };
}

function startBoss() {
  const p = db.p1;
  const b = {
    id: randomUUID(), kind: 'afternoon', state: 'running', started_at: now(), ends_at: new Date(nowMs() + 4 * 3600 * 1000).toISOString(),
    ended_at: null, report: null, shipped: [],
  };
  p.boss = b;
  p.bossMemberActs = 0;
  log('boss.started', 'member', db.owner.name, { details: { boss_id: b.id, kind: b.kind, ends_at: b.ends_at } });
  say("Go. I'll keep the list.");
  return b;
}

function endBoss(state) {
  const p = db.p1;
  const b = p.boss;
  // The agents kept going while the owner was away: three shipped, one stalled.
  const shippedLabels = ['Applicant page: Amara Osei', 'Applicant page: Lukas Brandt', 'Draft: Weekly session invites'];
  const report = {
    shipped: shippedLabels.map((label) => ({ task_id: randomUUID(), label })),
    stalled: [{ task_id: randomUUID(), label: 'Applicant page: Mei Chen', why: 'Hit the run time limit. Waiting for a retry.' }],
    waited: db.inbox.filter((i) => i.state === 'open' && Date.parse(i.created_at) >= Date.parse(b.started_at)).map((i) => ({ needs_you_id: i.id, title: i.title })),
  };
  if (!report.waited.length) report.waited.push({ needs_you_id: randomUUID(), title: 'Draft page: Mei Chen' });
  b.state = state;
  b.ended_at = now();
  b.report = report;
  if (state === 'cleared') p.bossCleared = true;
  log('boss.ended', state === 'ended_early' ? 'member' : 'system', state === 'ended_early' ? db.owner.name : null, {
    details: { boss_id: b.id, state, shipped: report.shipped.length, stalled: report.stalled.length, waited: report.waited.length },
  });
  say(`Back. ${report.shipped.length} shipped, ${report.stalled.length} stalled, ${report.waited.length} waited for you.`);
  return b;
}

function bossShape(b) {
  if (!b) return null;
  const { id, kind, state, started_at, ends_at, ended_at, report } = b;
  return { id, kind, state, started_at, ends_at, ended_at, report };
}

function agentsState() {
  return db.agents.map((a) => ({
    id: a.id,
    name: a.name,
    specialist: a.specialist,
    custom: Boolean(a.instructions?.custom), // has its own instructions, like the server
    type: a.type,
    status: a.status,
    rungs: Object.entries(db.p1.trust[a.id] || {}).map(([k, t]) => ({ type_key: k, type_label: typeLabel(k), rung: t.rung, streak: t.streak })),
  }));
}

function grantStatus(g) {
  if (g.revoked_at) return 'revoked';
  if (Date.parse(g.expires_at) <= nowMs()) return 'expired';
  return 'active';
}

function keyringState() {
  return {
    grants: db.p1.grants.map((g) => ({ id: g.id, agent_name: g.agent_name, action_label: g.action_label, scope: g.scope, expires_at: g.expires_at, status: grantStatus(g) })),
  };
}

function phase1State() {
  const p = db.p1;
  const modules = { ...p.modules };
  const firstLocked = MODULE_ORDER.find((m) => modules[m] === 'locked' && (m !== 'google' || googleAvailable()));
  return {
    day: p.day,
    today: dayKeyOf(p.day),
    dev_clock: flags.devClock,
    now: now(),
    offer: p.offer
      ? (({ id, module, kind, say: s, cta, subject, tweak_fields, requires_tweak, created_at }) => ({ id, module, kind, say: s, cta, subject, tweak_fields, requires_tweak, created_at }))(p.offer)
      : null,
    modules,
    next_locked: firstLocked ? { module: firstLocked, title: UNLOCK[firstLocked].title, hint: UNLOCK[firstLocked].hint } : null,
    score: modules.scoreboard === 'unlocked' ? score() : null,
    boss: bossShape(p.boss),
    boss_available: modules.scoreboard === 'unlocked' && !p.bossCleared && p.boss?.state !== 'running',
    day_question_open: p.dayQuestionOpen,
    load_map: modules.load_map === 'unlocked' ? loadMapState() : null,
    agents: agentsState(),
    can_make_agent: canMakeAgent(),
    keyring: modules.keyring === 'unlocked' ? keyringState() : null,
    actions_blocked: p.actions.filter((x) => x.state === 'blocked').length,
  };
}

// ---------- derived state ----------
function stage(req) {
  if (!db.owner) return 'setup';
  if (!authed(req)) return 'login';
  if (!db.chief.name) return 'name_chief';
  const b = db.brief;
  if (!b) return 'ask';
  if (b.state === 'drafting') return 'drafting';
  if (b.state === 'draft') return 'brief_review';
  if (db.tasks.some((t) => t.brief_id === b.id && t.result)) return 'results';
  return 'working';
}

function counts() {
  const c = { total: 0, queued: 0, running: 0, needs_you: 0, done: 0, failed: 0, blocked: 0 };
  for (const t of db.tasks) {
    if (t.brief_id !== db.brief?.id) continue;
    c.total += 1;
    c[t.state] = (c[t.state] || 0) + 1;
  }
  return c;
}

function briefShape(b) {
  if (!b) return null;
  const { id, state, goal, done_looks_like, limits, check_in, access_needed, chief_note, source_answer, created_at, confirmed_at, completed_at } = b;
  return { id, state, goal, done_looks_like, limits, check_in, access_needed, chief_note, source_answer, created_at, confirmed_at, completed_at };
}

function taskShape(t) {
  if (!t) return null;
  const { id, state, subject_ref, subject_label, result, result_state, review_note, error, simulated, created_at, finished_at, reviewed_at, sampled, rung } = t;
  return { id, state, subject_ref, subject_label, result, result_state, review_note, error, simulated, created_at, finished_at, reviewed_at, sampled, rung };
}

function companyShape() {
  const c = db.company;
  const folder = c.workspace_dir || (c.template === 'highsignal' ? SAMPLE_DIR : WORKSPACE_DIR);
  return {
    id: c.id, name: c.name, description: c.description, template: c.template, web_search: c.web_search,
    folder, folder_is_default: !c.workspace_dir, red_lines: [...c.red_lines],
  };
}

// C.1 checks, in plain words. Returns [field, code, message] or null.
function checkFolder(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') return ['bad_folder', 'The folder must be a path.'];
  const t = v.trim();
  if (!t) return null;
  if (t === 'bad') return ['bad_folder', 'That folder does not exist on this computer. Check the path, or leave it empty to use the Nightshift workspace.'];
  if (!path.win32.isAbsolute(t) && !path.posix.isAbsolute(t)) return ['bad_folder', 'Use the full path, starting from the drive, like C:\\Clubs\\Downtown Hoops.'];
  if (/^([a-zA-Z]:)?[\\/]*$/.test(t)) return ['bad_folder', 'That is a whole drive. Pick one folder inside it.'];
  return null;
}
function checkRedLines(v) {
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.length < 1 || v.length > 10 || v.some((l) => typeof l !== 'string' || !l.trim() || l.trim().length > 200)) {
    return ['bad_red_lines', 'Red lines need 1 to 10 lines, each under 200 characters.'];
  }
  return null;
}

function fullState(req) {
  const s = stage(req);
  if (s === 'setup' || s === 'login') return { stage: s, simulate: isSim(), company: { name: db.company.name } };
  const company = companyShape();
  const base = {
    stage: s,
    simulate: isSim(),
    me: { id: 'member-1', name: db.owner.name },
    company,
    chief: db.chief,
    worker: { id: db.worker.id, name: db.worker.name, status: db.worker.status, model: db.worker.model },
    modules: { ...db.modules, load_map: 'locked' },
    show_load_map_card: db.firstDraftDelivered,
    brief: briefShape(db.brief),
    tasks: counts(),
    inbox_open: db.inbox.filter((i) => i.state === 'open').length,
    chat_pending: db.chatPending,
    spend: { today_usd: db.spend, cap_usd: capUsd() },
    claude: claudeState(),
    auth: flags.warning
      ? { api_key_source: 'ANTHROPIC_API_KEY', warning: 'An API key is in use, so runs are billed to that key instead of your Claude plan.' }
      : { api_key_source: isSim() ? null : 'oauth', warning: null },
  };
  if (flags.phase0) return base;
  // M.4, M.6: the account, the other companies at a glance, and spend across all of them.
  base.account = { name: db.owner.name };
  const active = activeCompanies();
  base.companies = {
    count: active.length,
    needs_you_elsewhere: active.filter((d) => d !== db).reduce((n, d) => n + d.inbox.filter((i) => i.state === 'open').length, 0),
  };
  base.spend = { ...base.spend, total_today_usd: totalToday(), total_cap_usd: totalCapUsd() };
  base.google = googleStateShape();
  const p1 = phase1State();
  return { ...base, ...p1, modules: { ...db.modules, ...p1.modules } };
}

// ---------- seeding straight into a stage or scenario ----------
const P1_STEPS = ['p1-day2', 'p1-day3', 'p1-day4', 'p1-day5', 'p1-copilot', 'p1-keyring', 'p1-keyring-on', 'p1-day8', 'p1-boss', 'p1-report'];

function seed(start) {
  if (start === 'setup') return;
  db.owner = { name: 'Michael', password: PASSWORD };
  db.company.setup_done = true;
  log('owner.created', 'member', 'Michael');
  if (start === 'login' || start === 'name_chief') return;
  nameChief('Atlas');
  if (start === 'ask') return;
  answer('I spent two hours reading new member applications and checking LinkedIn for each one.');
  if (start === 'drafting') return;
  timers.forEach(clearTimeout);
  timers = [];
  finishBriefDraft('applications');
  if (start === 'brief_review') return;

  if (start.startsWith('p1-')) return seedPhase1(start);

  confirmBrief();
  timers.forEach(clearTimeout);
  timers = [];
  if (start === 'working') {
    db.tasks[0].state = 'running';
    later(300, () => { db.tasks[0].state = 'queued'; runNext(); });
    return;
  }
  // results: run three tasks synchronously so the inbox has drafts, keep the rest flowing.
  for (let i = 0; i < 3; i++) {
    const t = db.tasks[i];
    t.state = 'running';
    finishTask(t, db.worker);
    spend(0.07, 'Applicant Reader');
  }
  if (flags.error) {
    const t = db.tasks[3];
    t.state = 'failed';
    t.error = { code: 'timeout', message: 'Timed out.' };
    openItem('agent_error', `Couldn't draft ${t.subject_label}`, t, null, {
      message: 'Applicant Reader ran out of time on this one and stopped. Nothing was sent. You can try again or dismiss it.',
    });
  }
  if (flags.cap === 'total') {
    // The rest of the total is spent in Downtown Hoops (seedCompanies), so together they hit it.
    db.spend = Math.round((flags.totalCap - 6.4) * 100) / 100;
    db.tasks.filter((t) => t.state === 'queued').forEach((t) => (t.state = 'blocked'));
    openItem('spend_cap', "Today's cap is reached", null, null, {
      ...capHitBody('total'), today_usd: flags.totalCap,
    });
    return;
  }
  if (flags.cap) {
    db.spend = 10;
    db.tasks.filter((t) => t.state === 'queued').forEach((t) => (t.state = 'blocked'));
    openItem('spend_cap', "Today's cap is reached", null, null, {
      scope: 'company',
      message: "Applicant Reader stopped because today's spend reached the $10.00 cap. Raise it by $5.00 for today, or wait until tomorrow.",
      today_usd: 10, cap_usd: 10,
    });
    return;
  }
  if (process.env.MOCK_HOLD !== '1') later(800, runNext);
}

const approveOpen = (pred, n = Infinity) => {
  for (const item of db.inbox.filter((i) => i.state === 'open' && i.kind === 'draft_review' && pred(i)).slice(0, n)) resolveItem(item, { action: 'approve' });
};
const answerCurrentOffer = (kind, tweak) => db.p1.offer && answerOffer(db.p1.offer, kind, tweak);

// Phase 1 scenarios run the real mock flow synchronously, one day at a time.
function seedPhase1(target) {
  const interrupted = target === 'p1-report-interrupted';
  const goal = interrupted ? 'p1-report' : target;
  const upto = P1_STEPS.indexOf(goal);
  db.sync = true;
  // Day 1: the Phase 0 brief runs and the owner approves three pages.
  confirmBrief();
  approveOpen(() => true, 3);
  const steps = {
    'p1-day2': () => {
      advance(24); // Load Map offer, daily question, two new applicants
    },
    'p1-day3': () => {
      dayThree();
      // Day 3's offer (the Drafts list: five finished drafts by now) is snoozed here; see p1-drafts.
      if (db.p1.offer) answerOffer(db.p1.offer, 'snoozed');
    },
    'p1-day4': () => {
      // Five follow-up drafts later the Roster offer is due.
      for (let i = 0; i < 4; i++) {
        const it = addLoadItem({ title: `Follow up with intro group ${i + 2}`, bucket: 'hand_off', type_key: 'member_followups', type_label: 'member follow-ups' });
        handOff(it);
        confirmBrief(db.brief);
      }
      approveOpen((i) => i.body?.agent_name === 'Drafter');
      db.p1.dayQuestionOpen = false;
      advance(24); // Roster offer for member follow-ups
    },
    'p1-day5': () => {
      answerCurrentOffer('tweaked', { name: 'Follow-up Writer' });
      db.p1.dayQuestionOpen = false;
      advance(24); // roster for applicant review or trust promotion
      while (db.p1.offer && db.p1.offer.module !== 'trust_ladder') answerOffer(db.p1.offer, 'snoozed'), (db.p1.offersToday = 0), evaluate();
    },
    'p1-copilot': () => {
      answerCurrentOffer('accepted');
      db.p1.dayQuestionOpen = false;
      approveOpen((i) => /Draft page/.test(i.title));
      advance(24); // two new applicants drafted at co-pilot, each asking to mark reviewed
      if (db.p1.offer) answerOffer(db.p1.offer, 'snoozed');
    },
    'p1-keyring': () => {
      db.p1.dayQuestionOpen = false;
      approveOpen((i) => Array.isArray(i.body?.actions), 1); // blocked on access
      db.p1.snoozed = {};
      advance(24);
      while (db.p1.offer && db.p1.offer.module !== 'keyring') answerOffer(db.p1.offer, 'snoozed'), (db.p1.offersToday = 0), evaluate();
    },
    'p1-keyring-on': () => {
      answerCurrentOffer('accepted');
      // An older grant that ran out, to show the states.
      db.p1.grants.unshift({ id: randomUUID(), agent_id: db.worker.id, agent_name: db.worker.name, action: 'mark_reviewed', action_label: 'mark applicants reviewed', scope: 'Status only', expires_at: new Date(nowMs() - DAY_MS).toISOString(), revoked_at: null, expired_logged: true });
      // Later promoted to Solo: one result in five comes back as a sample.
      const tr = trustOf(applicantAgent().id, 'applicant_review');
      tr.rung = 'solo';
      tr.streak = 0;
      tr.since_sample = 4;
      log('trust.promoted', 'member', db.owner.name, { details: { type: 'applicant_review', from: 'copilot', to: 'solo' } });
      feed(1);
    },
    'p1-day8': () => {
      db.p1.dayQuestionOpen = false;
      db.p1.snoozed = {};
      advance(24);
      while (db.p1.offer && db.p1.offer.module !== 'scoreboard') answerOffer(db.p1.offer, 'snoozed'), (db.p1.offersToday = 0), evaluate();
      if (!db.p1.offer) { db.p1.offersToday = 0; evaluate(); }
    },
    'p1-boss': () => {
      answerCurrentOffer('accepted');
      startBoss();
      db.p1.dayQuestionOpen = false;
      advance(1);
    },
    'p1-report': () => {
      if (interrupted) db.p1.bossMemberActs = 1;
      advance(3.5);
    },
  };
  if (target === 'p1-drafts' || target === 'p1-drafts-on') {
    steps['p1-day2']();
    dayThree(); // the Drafts offer is up
    if (target === 'p1-drafts-on') {
      answerCurrentOffer('accepted');
      db.p1.dayQuestionOpen = false;
      // One of each kind for the filters: edited, sent back, and the rest waiting.
      const open = db.inbox.filter((i) => i.state === 'open' && i.kind === 'draft_review');
      const edit = open.find((i) => /Draft page/.test(i.title));
      if (edit) {
        const task = db.tasks.find((t) => t.id === edit.task_id);
        resolveItem(edit, { action: 'approve_edited', edited_result: { ...task.result, headline: task.result.headline + ' (checked by phone)' } });
      }
      const back = open.find((i) => i !== edit && /Draft page/.test(i.title));
      if (back) resolveItem(back, { action: 'send_back', note: 'Check the revenue figure against the filing.' });
    }
  } else if (target === 'p1-agents') {
    // Agent settings (Phase 1.6): the Trust Ladder open with the Reader at Co-pilot, then one draft
    // sent back with Always do this (a rule and a lesson), one edited (a lesson), and a rule for Chief.
    for (let i = 0; i <= P1_STEPS.indexOf('p1-copilot'); i++) steps[P1_STEPS[i]]();
    db.p1.dayQuestionOpen = false;
    const open = db.inbox.filter((i) => i.state === 'open' && i.kind === 'draft_review' && /Draft page/.test(i.title));
    if (open[0]) resolveItem(open[0], { action: 'send_back', note: 'Quote the revenue figure with where it came from, every time.', always: true });
    const edit = open[1];
    if (edit) {
      const task = db.tasks.find((t) => t.id === edit.task_id);
      resolveItem(edit, { action: 'approve_edited', edited_result: { ...task.result, headline: task.result.headline + ' (checked)' } });
    }
    mockAddRule(db.chief, { text: 'Keep answers to two sentences unless I ask for more.', source: 'owner' });
    // Later earned back up to Co-pilot, so Move down a rung has something to show.
    const tr = trustOf(applicantAgent().id, 'applicant_review');
    tr.rung = 'copilot';
    tr.streak = 2;
    log('trust.promoted', 'member', db.owner.name, { details: { type: 'applicant_review', from: 'shadow', to: 'copilot' } });
  } else {
    for (let i = 0; i <= upto; i++) steps[P1_STEPS[i]]();
  }
  db.sync = false;
}

// Day 3 of the week: the Load Map offer accepted, two more pages approved (five finished drafts),
// the daily answer mapped and one item handed off, then the next morning.
function dayThree() {
  answerCurrentOffer('accepted');
  approveOpen(() => true, 2); // streak 5 on applicant reviews
  answerDaily('I chased three members for intro follow-ups and rewrote the session invite again.');
  const followups = db.p1.loadItems.find((i) => i.type_key === 'member_followups');
  handOff(followups);
  confirmBrief(db.brief);
  advance(24); // day 3: daily question and the day's one offer
}

// ---------- more companies (CONTRACTS.md M.0 to M.7) ----------
const KID_LINES = ['Never contact a parent or a player.', "No child's personal details in drafts."];

// Downtown Hoops: a blank company with one draft waiting in Needs You. Corner Store Pilot: archived.
// ---------- Gmail and Drive (Phase 1.7) ----------
const GOOGLE_MODES = ['off', 'offer', 'on', 'connected', 'reconnect'];
const GOOGLE_SETUP_LINE = 'Google is not set up on this computer yet. It needs a one-time setup: follow docs/google-setup.md in the Nightshift folder, then restart Nightshift.';
const GOOGLE_HS_LINE = 'The High Signal sample never connects to Google: applicant pages do not go to your Google account.';
const GOOGLE_STATES = new Map(); // state -> company id, single use (the mock's stand-in for oauth_state)
const googleConfigured = () => flags.google !== 'off';
const googleAvailable = () => googleConfigured() && db.company.template !== 'highsignal';

function googleStateShape() {
  if (!googleAvailable()) return null;
  const g = db.google;
  return {
    unlocked: db.p1.modules.google === 'unlocked',
    status: g.status,
    connected: g.status === 'connected',
    account_email: g.status === 'connected' || g.status === 'needs_reconnect' ? g.email : null,
  };
}

// Downtown Hoops gets the Google scenario and becomes the company the browser lands in.
function seedGoogle() {
  const hoops = companyById('co-2');
  if (!hoops) return;
  lastCompanyId = hoops.company.id;
  withDb(hoops, () => {
    db.sync = true;
    const mode = flags.google;
    if (mode === 'offer') {
      // Three copies or saves earn it; the offer waits on the map.
      for (let i = 0; i < 3; i++) log(i === 2 ? 'draft.exported' : 'draft.copied', 'member', db.owner.name, { details: {} });
      db.p1.offersToday = 0;
      evaluate();
    } else {
      db.p1.modules.google = 'unlocked';
      if (mode === 'connected' || mode === 'reconnect') {
        db.google = { status: mode === 'connected' ? 'connected' : 'needs_reconnect', email: 'coach@example.com', folder: true, docs: 0 };
        log('connection.connected', 'member', db.owner.name, { details: { provider: 'google', account_email: 'coach@example.com', reconnected: false } });
        if (mode === 'reconnect') log('connection.needs_reconnect', 'system', null, { details: { provider: 'google', account_email: 'coach@example.com', reason: 'refresh_refused' } });
      }
    }
    db.sync = false;
  });
}

// The plain refusals the server gives, in the same order: the draft, High Signal, applicant pages, then the connection.
function googleGuard(res, id) {
  const d = mockDraft(id);
  if (!d) return [err(res, 404, 'not_found', 'No such draft.'), null];
  if (db.company.template === 'highsignal') return [err(res, 403, 'highsignal', GOOGLE_HS_LINE), null];
  if (Array.isArray(d.result?.rule_checks)) return [err(res, 403, 'applicant_page', 'Applicant pages never go to Google. Use Copy or Save to folder.'), null];
  if (!googleConfigured()) return [err(res, 409, 'not_configured', GOOGLE_SETUP_LINE), null];
  if (db.google.status === 'needs_reconnect') return [err(res, 409, 'needs_reconnect', 'Google asks you to sign in again. Press Reconnect Google.'), null];
  if (db.google.status !== 'connected') return [err(res, 409, 'not_connected', 'Google is not connected for this company. Connect it in Manage companies.'), null];
  return [null, d];
}

function seedCompanies() {
  const main = db;
  const at = (ms) => new Date(ms).toISOString();
  const born = Date.parse(main.company.created_at);
  const hoops = makeCompanyDb({
    id: 'co-2', name: 'Downtown Hoops', description: 'Saturday basketball for kids', template: 'blank', web_search: false,
    red_lines: [...DEFAULT_RED_LINES, ...KID_LINES], setup_done: true,
    baseMs: main.p1.baseMs, offsetMs: main.p1.offsetMs, hour: main.p1.hour, created_at: at(born + 60 * 1000), claude: main.claude,
  });
  const pilot = makeCompanyDb({
    id: 'co-3', name: 'Corner Store Pilot', description: 'A test run for the shop', template: 'blank', setup_done: true,
    baseMs: main.p1.baseMs, offsetMs: main.p1.offsetMs, hour: main.p1.hour, created_at: at(born - 2 * DAY_MS), claude: main.claude,
  });
  for (const d of [hoops, pilot]) {
    d.owner = main.owner;
    companies.push(d);
    withDb(d, () => {
      log('owner.created', 'member', db.owner.name);
      log('company.set_up', 'member', db.owner.name, { details: { template: 'blank', has_folder: false, web_search: db.company.web_search, red_lines: db.company.red_lines.length } });
    });
  }
  withDb(hoops, () => {
    db.sync = true;
    nameChief('Scout');
    answer('I rewrote the Saturday practice schedule by hand, three times.');
    confirmBrief();
    db.sync = false;
    db.spend = flags.cap === 'total' ? 6.4 : 1.25;
  });
  withDb(pilot, () => {
    db.sync = true;
    nameChief('Juno');
    db.sync = false;
    db.company.archived_at = at(born - DAY_MS);
    log('company.archived', 'member', db.owner.name);
  });
}

function companyListShape(currentId) {
  const ordered = [...activeCompanies(), ...companies.filter((d) => !isActive(d)).sort(byCreated)];
  return ordered.map((d) => ({
    id: d.company.id, name: d.company.name, description: d.company.description, template: d.company.template,
    archived: !isActive(d), current: d.company.id === currentId,
    needs_you: d.inbox.filter((i) => i.state === 'open').length, created_at: d.company.created_at,
  }));
}

// C.1 company checks, shared by setup and POST /api/companies. Returns [code, message] or null.
function checkCompany(co) {
  if (!co || typeof co !== 'object') return ['bad_company', 'Company details are missing.'];
  const cname = typeof co.name === 'string' ? co.name.trim() : '';
  if (cname.length < 1 || cname.length > 60) return ['bad_company_name', 'Give your company a name of 1 to 60 characters.'];
  if (co.description != null && (typeof co.description !== 'string' || co.description.length > 280)) return ['bad_description', 'Keep what it does under 280 characters.'];
  if (!['blank', 'highsignal'].includes(co.template)) return ['bad_template', 'Pick one of the two starting points.'];
  const bad = checkFolder(co.workspace_dir) || (co.template === 'blank' ? checkRedLines(co.red_lines) : null);
  if (bad) return bad;
  if (co.web_search != null && typeof co.web_search !== 'boolean') return ['bad_web_search', 'Web search is on or off.'];
  return null;
}

const REFUSE = {
  last_company: "This is your only active company, so it can't be archived. Make or restore another one first.",
  highsignal_exists: 'You already have the High Signal sample. There is only one, because it reads the one sample database.',
  too_many: () => `You can have ${flags.maxActive} active companies at once. Archive one first.`,
  archived: 'That company is archived. Restore it first.',
};
const refuse = (code) => (typeof REFUSE[code] === 'function' ? REFUSE[code]() : REFUSE[code]);

// ---------- SSE ----------
// A stream belongs to the company its session had when it opened (M.3).
const clients = new Set(); // { res, cid }
let pendingKinds = new Map(); // company id ('*' = every stream) -> Set of kinds
let emitTimer = null;
function emit(kind, cid = db?.company?.id) {
  if (!pendingKinds.has(cid)) pendingKinds.set(cid, new Set());
  pendingKinds.get(cid).add(kind);
  clearTimeout(emitTimer);
  emitTimer = setTimeout(() => {
    const all = pendingKinds;
    pendingKinds = new Map();
    for (const c of clients) {
      const kinds = new Set([...(all.get(c.cid) || []), ...(all.get('*') || [])]);
      if (kinds.size) c.res.write(`event: change\ndata: ${JSON.stringify({ kinds: [...kinds] })}\n\n`);
    }
  }, 150);
}

// ---------- http ----------
function cookieSession(req) {
  const m = /(?:^|;\s*)ns_session=([^;]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function authed(req) {
  const s = cookieSession(req);
  return Boolean(s && sessions.has(s));
}
function newSession(res, companyId = db.company.id) {
  const id = randomUUID();
  sessions.set(id, companyId);
  res.setHeader('Set-Cookie', `ns_session=${id}; HttpOnly; SameSite=Strict; Path=/`);
}

// Points `db` at the session's company. A session whose company was archived (in another tab)
// moves to the oldest active one (M.1). No session: the last company, only to decide the stage.
function selectDb(req) {
  const sid = cookieSession(req);
  if (sid && sessions.has(sid)) {
    let d = companyById(sessions.get(sid));
    if (!d || !isActive(d)) {
      d = activeCompanies()[0] || companies[0];
      sessions.set(sid, d.company.id);
    }
    db = d;
    return;
  }
  const last = companyById(lastCompanyId);
  db = last && isActive(last) ? last : activeCompanies()[0] || companies[0];
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const err = (res, status, code, message) => send(res, status, { error: code, message });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function resetFromQuery(q) {
  reset({
    start: q.get('start') || 'setup',
    error: q.get('error') === '1',
    cap: q.get('cap') || false,
    warning: q.get('warning') === '1',
    simulate: q.get('simulate') !== '0',
    claude: q.get('claude') || undefined,
    win: q.get('win') === '1',
    phase0: q.get('phase0') === '1',
    devClock: q.get('devclock') !== '0',
    companies: q.get('companies') === '1',
    totalCap: q.get('totalcap') || undefined,
    maxActive: q.get('max') || undefined,
    exportFail: q.get('exportfail') === '1',
    google: q.get('google') || undefined,
    makeAgent: q.get('makeagent') || undefined,
  });
  emit('mock.reset', '*');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;
  if (!QUIET && p !== '/api/stream') console.log(`${m} ${url.pathname}${url.search}${m !== 'GET' ? ` hdr=${req.headers['x-nightshift'] || '-'}` : ''}`);

  if (p.startsWith('/__mock/reset') && m === 'POST') {
    resetFromQuery(url.searchParams);
    return send(res, 200, { ok: true });
  }
  // Reset to a scenario and sign in, in one browser visit (proxied through vite as /api/__mock/go).
  if ((p === '/__mock/go' || p === '/api/__mock/go') && m === 'GET') {
    resetFromQuery(url.searchParams);
    if (db.owner) newSession(res, lastCompanyId);
    res.writeHead(302, { Location: url.searchParams.get('to') || '/' });
    return res.end();
  }

  if (!p.startsWith('/api/')) return err(res, 404, 'not_found', 'Not found.');
  selectDb(req);
  let mm;

  if (m !== 'GET' && req.headers['x-nightshift'] !== '1') return err(res, 403, 'csrf', 'Missing X-Nightshift header.');
  const body = m === 'GET' ? {} : await readBody(req);
  if (body === null) return err(res, 400, 'bad_json', 'Body is not valid JSON.');
  if (!QUIET && m !== 'GET' && Object.keys(body).length) console.log('   body', JSON.stringify(body).slice(0, 300));

  if (p === '/api/state' && m === 'GET') return send(res, 200, fullState(req));

  if (p === '/api/setup' && m === 'POST') {
    if (db.owner) return err(res, 409, 'already_set_up', 'Nightshift is already set up. Sign in instead.');
    if (typeof body.name !== 'string' || !body.name.trim()) return err(res, 400, 'name_required', 'Name is required.');
    if (typeof body.password !== 'string' || body.password.length < 8) return err(res, 400, 'weak_password', 'Password needs 8 characters or more.');
    const co = body.company;
    if (co !== undefined) {
      const bad = checkCompany(co);
      if (bad) return err(res, 400, bad[0], bad[1]);
      const c = db.company;
      c.name = co.name.trim();
      c.description = (co.description || '').trim();
      c.template = co.template;
      c.workspace_dir = typeof co.workspace_dir === 'string' && co.workspace_dir.trim() ? co.workspace_dir.trim() : null;
      c.web_search = Boolean(co.web_search);
      if (co.template === 'blank') {
        c.red_lines = Array.isArray(co.red_lines) ? co.red_lines.map((l) => l.trim()) : [...DEFAULT_RED_LINES];
        // The Applicant Reader retires; the Drafter is the one worker.
        const drafter = agentById('agent-drafter');
        db.agents = [drafter];
        db.worker = drafter;
      }
    }
    db.company.setup_done = true;
    db.owner = { name: body.name.trim(), password: body.password };
    log('owner.created', 'member', db.owner.name);
    const c = db.company;
    log('company.set_up', 'member', db.owner.name, {
      details: { template: c.template, has_folder: Boolean(c.workspace_dir), web_search: c.web_search, red_lines: c.red_lines.length },
    });
    lastCompanyId = db.company.id;
    newSession(res);
    return send(res, 201, { ok: true });
  }
  if (p === '/api/login' && m === 'POST') {
    if (!db.owner || body.password !== db.owner.password) return err(res, 401, 'bad_password', 'That password did not match.');
    // M.1: the last company if it is active, else the oldest active one (selectDb picked it).
    lastCompanyId = db.company.id;
    newSession(res);
    log('session.login', 'member', db.owner.name);
    return send(res, 200, { ok: true });
  }

  // Google's redirect back comes without the session cookie (SameSite=Strict), so, like the
  // server, it is found by its single-use state and needs no sign-in here.
  if (p === '/api/connections/google/callback' && m === 'GET') {
    const st = url.searchParams.get('state') || '';
    const target = GOOGLE_STATES.has(st) ? companyById(GOOGLE_STATES.get(st)) : null;
    GOOGLE_STATES.delete(st);
    let reason = 'invalid';
    if (target) {
      withDb(target, () => {
        if (url.searchParams.get('error')) {
          reason = 'denied';
          log('connection.failed', 'member', db.owner.name, { details: { provider: 'google', reason } });
          return;
        }
        const was = db.google.status;
        db.google = { ...db.google, status: 'connected', email: 'coach@example.com' };
        reason = 'connected';
        log('connection.connected', 'member', db.owner.name, { details: { provider: 'google', account_email: 'coach@example.com', reconnected: was === 'connected' || was === 'needs_reconnect' } });
      });
    }
    res.writeHead(303, { Location: `/?google=${reason}`, 'Referrer-Policy': 'no-referrer' });
    return res.end();
  }
  // The fake Google sign-in page (the real one is accounts.google.com).
  if (p === '/api/__mock/google/consent' && m === 'GET') {
    const st = encodeURIComponent(url.searchParams.get('state') || '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake Google sign-in</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;line-height:1.5">
<h1 style="font-size:1.3rem">Fake Google sign-in (dev mock)</h1>
<p>Nightshift wants to: make drafts in your Gmail, and see and make the Drive files it creates. Signing in as coach@example.com.</p>
<p><a href="/api/connections/google/callback?state=${st}&code=mock-code">Continue</a> &nbsp; <a href="/api/connections/google/callback?state=${st}&error=access_denied">Cancel</a></p>
</body></html>`);
  }
  if (!authed(req)) return err(res, 401, 'unauthorized', 'Sign in first.');

  if (p === '/api/logout' && m === 'POST') {
    sessions.delete(cookieSession(req));
    res.setHeader('Set-Cookie', 'ns_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/stream' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    const client = { res, cid: db.company.id };
    clients.add(client);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => {
      clearInterval(hb);
      clients.delete(client);
    });
    return;
  }

  if (p === '/api/thread' && m === 'GET') return send(res, 200, { thread_id: 'thread-1', messages: db.messages });

  if (p === '/api/company' && m === 'PATCH') {
    const allowed = ['name', 'description', 'red_lines', 'web_search', 'workspace_dir'];
    const keys = Object.keys(body);
    if (!keys.length || keys.some((k) => !allowed.includes(k))) return err(res, 400, 'bad_fields', 'Unknown or missing fields.');
    if ('name' in body && (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.trim().length > 60)) {
      return err(res, 400, 'bad_company_name', 'Give your company a name of 1 to 60 characters.');
    }
    if ('description' in body && (typeof body.description !== 'string' || body.description.length > 280)) return err(res, 400, 'bad_description', 'Keep what it does under 280 characters.');
    if ('web_search' in body && typeof body.web_search !== 'boolean') return err(res, 400, 'bad_web_search', 'Web search is on or off.');
    const bad = ('workspace_dir' in body ? checkFolder(body.workspace_dir) : null) || ('red_lines' in body ? checkRedLines(body.red_lines) : null);
    if (bad) return err(res, 400, bad[0], bad[1]);
    const c = db.company;
    if ('name' in body) c.name = body.name.trim();
    if ('description' in body) c.description = body.description.trim();
    if ('web_search' in body) c.web_search = body.web_search;
    if ('workspace_dir' in body) c.workspace_dir = typeof body.workspace_dir === 'string' && body.workspace_dir.trim() ? body.workspace_dir.trim() : null;
    if ('red_lines' in body) c.red_lines = body.red_lines.map((l) => l.trim());
    log('company.updated', 'member', db.owner.name, { details: { fields: keys } });
    return send(res, 200, { company: companyShape() });
  }

  // ---------- companies (M.2) ----------
  if (p === '/api/companies' && m === 'GET') return send(res, 200, { companies: companyListShape(db.company.id) });
  if (p === '/api/companies' && m === 'POST') {
    const bad = checkCompany(body);
    if (bad) return err(res, 400, bad[0], bad[1]);
    if (body.template === 'highsignal' && companies.some((d) => d.company.template === 'highsignal')) {
      return err(res, 409, 'highsignal_exists', refuse('highsignal_exists'));
    }
    if (activeCompanies().length >= flags.maxActive) return err(res, 409, 'too_many', refuse('too_many'));
    const from = db;
    const blank = body.template === 'blank';
    // Day one starts now, on the same clock as the others.
    const d = makeCompanyDb({
      id: `co-${companies.length + 1}`, name: body.name.trim(), description: (body.description || '').trim(), template: body.template,
      web_search: Boolean(body.web_search),
      workspace_dir: typeof body.workspace_dir === 'string' && body.workspace_dir.trim() ? body.workspace_dir.trim() : null,
      red_lines: blank ? (Array.isArray(body.red_lines) ? body.red_lines.map((l) => l.trim()) : [...DEFAULT_RED_LINES]) : [...RED_LINES],
      setup_done: true, baseMs: nowMs(), offsetMs: from.p1.offsetMs, hour: from.p1.hour, created_at: now(), claude: from.claude,
    });
    d.owner = from.owner;
    companies.push(d);
    sessions.set(cookieSession(req), d.company.id);
    lastCompanyId = d.company.id;
    const company = withDb(d, () => {
      log('company.created', 'member', db.owner.name, { details: { template: db.company.template } });
      log('owner.created', 'member', db.owner.name);
      log('company.set_up', 'member', db.owner.name, {
        details: { template: db.company.template, has_folder: Boolean(db.company.workspace_dir), web_search: db.company.web_search, red_lines: db.company.red_lines.length },
      });
      log('session.switched', 'member', db.owner.name, { details: { from: from.company.id } });
      return companyShape();
    });
    return send(res, 201, { company, companies: companyListShape(d.company.id) });
  }
  if ((mm = /^\/api\/companies\/([^/]+)\/(switch|archive|restore)$/.exec(p)) && m === 'POST') {
    const target = companyById(decodeURIComponent(mm[1]));
    if (!target) return err(res, 404, 'not_found', 'No such company.');
    const sid = cookieSession(req);
    const verb = mm[2];
    if (verb === 'switch') {
      if (!isActive(target)) return err(res, 409, 'archived', refuse('archived'));
      const from = db.company.id;
      sessions.set(sid, target.company.id);
      lastCompanyId = target.company.id;
      withDb(target, () => log('session.switched', 'member', db.owner.name, { details: { from } }));
      return send(res, 200, { ok: true });
    }
    if (verb === 'archive') {
      if (!isActive(target)) return send(res, 200, { ok: true });
      const others = activeCompanies().filter((d) => d !== target);
      if (!others.length) return err(res, 409, 'last_company', refuse('last_company'));
      target.company.archived_at = now();
      withDb(target, () => log('company.archived', 'member', db.owner.name));
      // Archiving the current company moves the session to the oldest other active one.
      if (sessions.get(sid) === target.company.id) {
        sessions.set(sid, others[0].company.id);
        lastCompanyId = others[0].company.id;
      }
      return send(res, 200, { ok: true });
    }
    // restore
    if (isActive(target)) return send(res, 200, { ok: true });
    if (activeCompanies().length >= flags.maxActive) return err(res, 409, 'too_many', refuse('too_many'));
    target.company.archived_at = null;
    withDb(target, () => {
      log('company.restored', 'member', db.owner.name);
      later(300, runNext);
    });
    return send(res, 200, { ok: true });
  }

  const s = stage(req);
  if (p === '/api/chief/name' && m === 'POST') {
    if (s !== 'name_chief') return err(res, 409, 'wrong_stage', 'Chief already has a name.');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 24) return err(res, 400, 'bad_name', 'Pick a name of 1 to 24 characters.');
    nameChief(name);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/chief/message' && m === 'POST') {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length < 1 || text.length > 2000) return err(res, 400, 'bad_text', 'Write 1 to 2000 characters.');
    if (s === 'drafting' || db.chatPending) return err(res, 409, 'busy', 'Chief is busy.');
    if (s === 'ask') {
      answer(text);
      return send(res, 202, { ok: true });
    }
    if (!flags.phase0 && db.p1.dayQuestionOpen) {
      answerDaily(text);
      return send(res, 202, { ok: true });
    }
    if (!['brief_review', 'working', 'results'].includes(s)) return err(res, 409, 'wrong_stage', 'Not now.');
    ownerSays(text);
    db.chatPending = true;
    log('message.posted', 'member', db.owner.name);
    later(Math.min(DELAY, 1200), () => {
      db.chatPending = false;
      // Asking for a module unlocks it early (P1.4 unlockOnRequest), the way simulated chat does.
      const asked = [['load map', 'load_map'], ['keyring', 'keyring'], ['scoreboard', 'scoreboard'], ['trust', 'trust_ladder'], ['specialist', 'roster']]
        .find(([w]) => text.toLowerCase().includes(w))
        // "Where are my drafts?" asks for the Drafts list (same words as simulated chat).
        || (DRAFTS_ASK.test(text.toLowerCase()) ? ['drafts', 'drafts'] : null)
        // "Can you put this in my Gmail?" asks for Gmail and Drive (same words as simulated chat).
        || (/\b(gmail|google|drive)\b/.test(text.toLowerCase()) ? ['google', 'google'] : null);
      if (asked?.[1] === 'google' && !googleAvailable()) {
        // As the server: fixed words, nothing opened.
        say(`Noted. ${db.company.template === 'highsignal' ? GOOGLE_HS_LINE : GOOGLE_SETUP_LINE}`);
      } else if (asked && !flags.phase0 && db.p1.modules[asked[1]] !== 'unlocked') {
        if (db.p1.offer?.module === asked[1]) db.p1.offer = null;
        log('module.requested', 'member', db.owner.name, { details: { module: asked[1], via: 'chat' } });
        if (asked[1] === 'load_map') seedLoadItems();
        unlockModule(asked[1]);
        say('Done. It is open now.');
      } else if (text.toLowerCase().includes('long answer')) {
        // Dev check for the bubble cap: an eight-sentence answer, as a real question can get.
        say('I ran one web search, and it found these youth clubs in the area: a city league run across community centres for ages 11 to 14, a club association for ages 4 to 18, a downtown club, a youth program in the north end, and a suburban club for ages 5 to 17. The results were thin in places, since some were directories or older pages with no fees listed, so check current details on the website of each club. Most run a fall and a winter season. Fees run from about 150 to 600 dollars a season. Some include a jersey. Travel teams cost more. If you want a proper list with locations, ages and contact pages, tell me what it is for. Then I will draft a brief for Drafter to put it together.');
      } else {
        const c = counts();
        say(c.total ? `${c.needs_you + c.done} of ${c.total} drafted so far. Nothing goes out without you.` : 'Noted. Confirm the brief when it reads right to you.');
      }
      log('message.posted', 'agent', db.chief.name);
    });
    return send(res, 202, { ok: true });
  }

  if ((mm = /^\/api\/briefs\/([^/]+)$/.exec(p))) {
    const brief = db.briefs.find((b) => b.id === mm[1]);
    if (!brief) return err(res, 404, 'not_found', 'No such brief.');
    if (m === 'GET') return send(res, 200, { brief: briefShape(brief) });
    if (m === 'PATCH') {
      if (brief.state !== 'draft') return err(res, 409, 'not_draft', 'Only a draft brief can change.');
      const allowed = ['goal', 'done_looks_like', 'limits', 'check_in', 'access_needed'];
      const keys = Object.keys(body);
      if (!keys.length || keys.some((k) => !allowed.includes(k) || typeof body[k] !== 'string')) return err(res, 400, 'bad_fields', 'Unknown or invalid fields.');
      for (const k of keys) brief[k] = body[k];
      log('brief.edited', 'member', db.owner.name, { details: { fields: keys } });
      return send(res, 200, { brief: briefShape(brief) });
    }
  }
  if ((mm = /^\/api\/briefs\/([^/]+)\/confirm$/.exec(p)) && m === 'POST') {
    const brief = db.briefs.find((b) => b.id === mm[1]);
    if (!brief) return err(res, 404, 'not_found', 'No such brief.');
    if (brief.state !== 'draft') return err(res, 409, 'not_draft', 'Already confirmed.');
    const n = confirmBrief(brief);
    return send(res, 200, { ok: true, tasks: n });
  }

  if (p === '/api/inbox' && m === 'GET') {
    const open = db.inbox.filter((i) => i.state === 'open');
    const resolved = db.inbox.filter((i) => i.state !== 'open').sort((a, b) => (b.resolved_at > a.resolved_at ? 1 : -1)).slice(0, 20);
    return send(res, 200, { items: [...open, ...resolved] });
  }
  // Drafts you can use: Copy and Save on every draft page, then the Drafts list once unlocked.
  if ((mm = /^\/api\/inbox\/([^/]+)\/(text|export)$/.exec(p))) {
    const d = mockDraft(mm[1]);
    if (!d) return err(res, 404, 'not_found', 'No such draft.');
    if (mm[2] === 'text' && m === 'GET') return send(res, 200, { title: draftTitle(d.result, d.item), text: renderCopyText(d.result, d.item) });
    if (mm[2] === 'export' && m === 'POST') {
      if (flags.exportFail) return err(res, 409, 'blocked_folder', 'Drafts are never saved inside the High Signal folder. Nothing was saved.');
      const day = localKey(nowMs());
      const hs = db.company.template === 'highsignal';
      const slug = String(db.company.name || 'company').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      // As the server: only a company's own folder outside the shared workspace; else Nightshift's exports folder.
      const own = !hs && db.company.workspace_dir && !/[\\/]nightshift[\\/]workspace([\\/]|$)/i.test(db.company.workspace_dir);
      const where = own ? 'company' : 'exports';
      const reason = hs ? 'highsignal' : own ? 'own_folder' : db.company.workspace_dir ? 'workspace' : 'default';
      const folder = own
        ? db.company.workspace_dir + '\\' + DRAFTS_FOLDER
        : 'C:\\projects\\nightshift\\exports\\' + slug;
      const title = draftTitle(d.result, d.item);
      db.exported = db.exported || {};
      let n = 1;
      while (db.exported[draftFileName(day, title, n)]) n++;
      const file = draftFileName(day, title, n);
      // The mock writes nothing to disk; it keeps the text the file would hold.
      db.exported[file] = renderDraftFile(d.result, d.item, { company: db.company.name, agent: d.agent, day, status: d.status });
      log('draft.exported', 'member', db.owner.name, { details: { file, needs_you_id: d.item.id, where, reason, status: d.status } });
      evaluate();
      return send(res, 200, { file, path: folder + '\\' + file, folder, where, reason, agents_read: where === 'company' });
    }
  }
  // Copy is logged once it worked (Phase 1.7).
  if ((mm = /^\/api\/inbox\/([^/]+)\/copied$/.exec(p)) && m === 'POST') {
    const d = mockDraft(mm[1]);
    if (!d) return err(res, 404, 'not_found', 'No such draft.');
    log('draft.copied', 'member', db.owner.name, { details: { needs_you_id: d.item.id } });
    evaluate();
    return send(res, 200, { ok: true });
  }
  // Gmail and Drive: the owner's two buttons. Nothing is ever sent.
  if ((mm = /^\/api\/inbox\/([^/]+)\/(gmail-draft|drive)$/.exec(p)) && m === 'POST') {
    const [refused, d] = googleGuard(res, mm[1]);
    if (refused !== null) return refused;
    if (mm[2] === 'gmail-draft') {
      const raw = body.to == null ? '' : body.to;
      if (typeof raw !== 'string' || /[\r\n]/.test(raw)) return err(res, 400, 'bad_request', 'To must be plain email addresses separated by commas.');
      const to = raw.split(',').map((x) => x.trim()).filter(Boolean);
      if (to.length > 10) return err(res, 400, 'bad_request', 'To can have at most 10 addresses.');
      const bad = to.find((x) => !/^[^\s@,<>"]+@[^\s@,<>"]+\.[^\s@,<>"]+$/.test(x));
      if (bad) return err(res, 400, 'bad_request', `"${bad.slice(0, 60)}" is not a plain email address. Use addresses like name@example.com, separated by commas.`);
      log('draft.gmail_drafted', 'member', db.owner.name, { details: { needs_you_id: d.item.id, recipients: to.length } });
      return send(res, 200, { ok: true, recipients: to.length, gmail_url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(db.google.email || '')}#drafts` });
    }
    db.google.folder = true;
    db.google.docs += 1;
    const fileId = `mock-doc-${db.google.docs}`;
    log('draft.drive_saved', 'member', db.owner.name, { details: { needs_you_id: d.item.id, file_id: fileId } });
    return send(res, 200, { ok: true, file_id: fileId, web_view_link: `https://docs.google.com/document/d/${fileId}/edit`, folder: 'Nightshift drafts' });
  }
  if (p.startsWith('/api/connections/google')) {
    if (!googleConfigured()) return err(res, 409, 'not_configured', GOOGLE_SETUP_LINE);
    if (db.company.template === 'highsignal') return err(res, 403, 'highsignal', GOOGLE_HS_LINE);
    if (p === '/api/connections/google' && m === 'GET') return send(res, 200, googleStateShape());
    if (p === '/api/connections/google/start' && m === 'POST') {
      if (db.p1.modules.google !== 'unlocked') return err(res, 403, 'locked', 'Gmail and Drive is not open yet. Ask Chief for it, or wait for the offer.');
      const st = randomUUID().replace(/-/g, '');
      GOOGLE_STATES.set(st, db.company.id);
      return send(res, 200, { url: `http://${req.headers.host}/api/__mock/google/consent?state=${st}` });
    }
    if (p === '/api/connections/google/disconnect' && m === 'POST') {
      if (db.google.status !== 'connected' && db.google.status !== 'needs_reconnect') return err(res, 409, 'not_connected', 'Google is not connected for this company.');
      const email = db.google.email;
      db.google = { ...db.google, status: 'disconnected', email: null };
      log('connection.disconnected', 'member', db.owner.name, { details: { provider: 'google', account_email: email, revoked: true } });
      return send(res, 200, googleStateShape());
    }
  }
  if (p === '/api/drafts' && m === 'GET') {
    if (db.p1.modules.drafts !== 'unlocked') return err(res, 403, 'locked', 'The Drafts list is not open yet.');
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const filter = url.searchParams.get('filter') || 'all';
    if (!['all', 'waiting', 'approved', 'sent_back'].includes(filter)) return err(res, 400, 'bad_request', 'filter must be all, waiting, approved or sent_back.');
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 100);
    const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
    const rows = db.inbox.filter((i) => i.kind === 'draft_review').map((i) => mockDraft(i.id)).filter(Boolean)
      .filter((d) => !q || d.title.toLowerCase().includes(q) || String(d.item.subject_label || '').toLowerCase().includes(q))
      .sort((a, b) => (b.item.created_at > a.item.created_at ? 1 : b.item.created_at < a.item.created_at ? -1 : 0));
    const group = (st) => (st === 'approved_edited' ? 'approved' : st);
    const counts = { all: rows.length, waiting: 0, approved: 0, sent_back: 0 };
    for (const d of rows) if (counts[group(d.status)] != null) counts[group(d.status)]++;
    const picked = rows.filter((d) => filter === 'all' || group(d.status) === filter);
    return send(res, 200, {
      drafts: picked.slice(offset, offset + limit).map((d) => ({
        id: d.item.id, task_id: d.item.task_id, title: d.title, subject_label: d.item.subject_label || null, agent_name: d.agent,
        kind: d.result?.rule_checks ? 'page' : 'draft', status: d.status, status_label: STATUS_LABEL[d.status],
        created_at: d.item.created_at, resolved_at: d.item.resolved_at,
      })),
      total: picked.length, counts, limit, offset,
    });
  }
  if ((mm = /^\/api\/inbox\/([^/]+)$/.exec(p)) && m === 'GET') {
    const item = db.inbox.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    return send(res, 200, { item, task: taskShape(db.tasks.find((t) => t.id === item.task_id)) });
  }
  if ((mm = /^\/api\/inbox\/([^/]+)\/resolve$/.exec(p)) && m === 'POST') {
    const item = db.inbox.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    if (item.state !== 'open') return err(res, 409, 'resolved', 'Already resolved.');
    const [status, out] = resolveItem(item, body);
    if (status === 200) evaluate();
    return send(res, status, out);
  }

  if (p === '/api/events' && m === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
    return send(res, 200, { events: [...db.events].reverse().slice(0, limit) });
  }

  // ---------- Phase 1 ----------
  if ((mm = /^\/api\/offers\/([^/]+)\/answer$/.exec(p)) && m === 'POST') {
    const offer = db.p1.offer;
    if (!offer || offer.id !== mm[1]) return err(res, 409, 'not_open', 'That offer is no longer open.');
    const [status, out] = answerOffer(offer, body.answer, body.tweak);
    return send(res, status, out);
  }
  if (p === '/api/boss/start' && m === 'POST') {
    if (db.p1.boss?.state === 'running') return err(res, 409, 'running', 'An afternoon is already running.');
    if (db.p1.modules.scoreboard !== 'unlocked' || db.p1.bossCleared) return err(res, 409, 'not_available', 'No offline afternoon is available.');
    return send(res, 200, { boss: bossShape(startBoss()) });
  }
  if (p === '/api/boss/end' && m === 'POST') {
    if (db.p1.boss?.state !== 'running') return err(res, 409, 'not_running', 'Nothing is running.');
    return send(res, 200, { boss: bossShape(endBoss('ended_early')) });
  }
  if (p === '/api/score' && m === 'GET') return send(res, 200, score());
  if (p === '/api/dev/clock') {
    if (!flags.devClock) return err(res, 404, 'not_found', 'Not found.');
    if (m === 'POST') {
      const h = Number(body.hours);
      if (!(h >= 0.25 && h <= 240)) return err(res, 400, 'bad_hours', 'Hours must be from 0.25 to 240.');
      // One clock for every company.
      for (const d of companies) withDb(d, () => advance(h));
    }
    return send(res, 200, { now: now(), offset_ms: db.p1.offsetMs, day: dayKeyOf(db.p1.day) });
  }
  if (p === '/api/loadmap' && m === 'GET') {
    if (db.p1.modules.load_map !== 'unlocked') return err(res, 403, 'locked', 'The Load Map is locked.');
    return send(res, 200, { items: loadMapState().items });
  }
  if (p === '/api/loadmap/items' && m === 'POST') {
    if (db.p1.modules.load_map !== 'unlocked') return err(res, 403, 'locked', 'The Load Map is locked.');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 200) return err(res, 400, 'bad_title', 'Write a title of 1 to 200 characters.');
    return send(res, 200, { item: addLoadItem({ title, detail: typeof body.detail === 'string' ? body.detail : '' }) });
  }
  if ((mm = /^\/api\/loadmap\/items\/([^/]+)$/.exec(p)) && m === 'PATCH') {
    const item = db.p1.loadItems.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    if (body.bucket != null) {
      if (!['keep', 'hand_off', 'undecided'].includes(body.bucket)) return err(res, 400, 'bad_bucket', 'Unknown bucket.');
      const from = item.bucket;
      item.bucket = body.bucket;
      log('loadmap.item_moved', 'member', db.owner.name, { details: { from, to: body.bucket } });
    }
    if (typeof body.title === 'string' && body.title.trim()) item.title = body.title.trim();
    if (typeof body.detail === 'string') item.detail = body.detail;
    if (body.state === 'dropped') {
      item.state = 'dropped';
      log('loadmap.item_dropped', 'member', db.owner.name);
    }
    item.updated_at = now();
    return send(res, 200, { item });
  }
  if ((mm = /^\/api\/loadmap\/items\/([^/]+)\/hand-off$/.exec(p)) && m === 'POST') {
    const item = db.p1.loadItems.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    if (item.bucket !== 'hand_off' || item.state !== 'open') return err(res, 409, 'not_hand_off', 'Only open items in Hand off can be handed off.');
    if (['drafting', 'brief_review'].includes(s)) return err(res, 409, 'busy', `${db.chief.name} is on another brief. Confirm that one first.`);
    return send(res, 200, { brief_id: handOff(item).id });
  }
  if (p === '/api/agents' && m === 'GET') return send(res, 200, { agents: agentsState() });
  // Your own agents (Roster). Before the /api/agents/:id routes, which would take "new".
  if (p === '/api/agents/new' && m === 'GET') {
    if (!canMakeAgent()) return refuseNewAgent(res);
    return send(res, 200, newAgentForm());
  }
  if (p === '/api/agents/new/prefill' && m === 'GET') {
    if (!canMakeAgent()) return refuseNewAgent(res);
    const typeKey = url.searchParams.get('type_key');
    const kind = mockResolveKind(typeKey ? { type_key: typeKey } : { kind: url.searchParams.get('kind') || '' });
    if (Array.isArray(kind)) return err(res, kind[0], kind[1], kind[2]);
    return send(res, 200, { type_key: kind.key, type_label: kind.label, starter: kind.starter, instructions: mockSuggested(kind.label, kind.starter) });
  }
  if (p === '/api/agents' && m === 'POST') {
    if (!canMakeAgent()) return refuseNewAgent(res);
    const [status, out, message] = createAgent(body);
    if (status !== 201) return err(res, status, out, message);
    return send(res, 201, settingsView(out));
  }

  // Agent settings (Phase 1.6). Every write answers with the fresh view.
  if ((mm = /^\/api\/agents\/([^/]+)(\/.*)?$/.exec(p))) {
    const a = anyAgent(mm[1]);
    if (!a) return err(res, 404, 'not_found', 'No such agent.');
    const rest = mm[2] || '';
    if (!rest && m === 'GET') return send(res, 200, settingsView(a));
    if (!rest && m === 'PATCH') {
      const keys = Object.keys(body);
      const badKey = keys.find((k) => k !== 'name' && k !== 'model' && k !== 'instructions');
      if (badKey) return err(res, 400, 'bad_request', `${badKey} cannot be changed here.`);
      if (!keys.length) return err(res, 400, 'bad_request', 'Send a name, a model or instructions.');
      if (body.instructions !== undefined) {
        if (!mockInstructionsView(a).editable) return err(res, 403, 'not_editable', "This agent's instructions cannot be changed.");
        if (body.instructions !== null) {
          const badText = checkInstructions(body.instructions);
          if (badText) return err(res, 400, 'bad_request', badText);
        }
      }
      if (body.name !== undefined) {
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) return err(res, 400, 'bad_request', 'Give it a name.');
        if (name.length > 24) return err(res, 400, 'bad_request', 'A name can be at most 24 characters.');
        if (/[\u0000-\u001F\u007F]/.test(name)) return err(res, 400, 'bad_request', 'That name has characters that are not allowed.');
        if (a === db.chief && !a.name) return err(res, 409, 'not_named', 'Name Chief first, in the message box.');
        const taken = [db.chief, ...db.agents].some((x) => x !== a && x.name && x.name.toLowerCase() === name.toLowerCase());
        if (taken) return err(res, 400, 'bad_request', 'Another agent already has that name.');
        if (name !== a.name) {
          log('agent.renamed', 'member', db.owner.name, { details: { from: a.name, to: name } });
          a.name = name;
          if (db.worker.id === a.id) db.worker.name = name;
        }
      }
      if (body.model !== undefined) {
        if (!MODELS.some((x) => x.id === body.model)) return err(res, 400, 'bad_request', `Pick one of these models: ${MODELS.map((x) => x.label).join(', ')}.`);
        if (body.model !== a.model) {
          log('agent.updated', 'member', db.owner.name, { details: { agent_id: a.id, fields: ['model'], model: { from: a.model, to: body.model } } });
          a.model = body.model;
        }
      }
      if (body.instructions !== undefined) {
        const was = a.instructions || { custom: false, text: '', version: 0 };
        const next = body.instructions === null ? { custom: false, text: '' } : { custom: true, text: body.instructions };
        if (next.custom !== was.custom || next.text !== was.text) {
          a.instructions = { ...next, version: (was.version || 0) + 1 };
          log('agent.instructions_changed', 'member', db.owner.name, { details: { agent_id: a.id, custom: next.custom, version: a.instructions.version } });
        }
      }
      return send(res, 200, settingsView(a));
    }
    if (rest === '/rules' && m === 'POST') {
      let typeKey = null;
      if (body.type_key) {
        if (a === db.chief) return err(res, 400, 'bad_request', "Chief's rules cover all its work.");
        if (!mockKinds(a).some((k) => k.type_key === body.type_key)) return err(res, 400, 'bad_request', 'This agent does not do that kind of work.');
        typeKey = body.type_key;
      }
      const bad = mockAddRule(a, { text: body.text, typeKey, source: 'owner' });
      if (bad) return err(res, bad[0], bad[1], bad[2]);
      return send(res, 201, settingsView(a));
    }
    let rr;
    if ((rr = /^\/rules\/([^/]+)\/remove$/.exec(rest)) && m === 'POST') {
      const rule = db.rules.find((r) => r.id === rr[1] && r.agent_id === a.id);
      if (!rule) return err(res, 404, 'not_found', 'No such rule.');
      if (!rule.removed_at) {
        rule.removed_at = now();
        log('agent.rule_removed', 'member', db.owner.name, { details: { agent_id: a.id, type: rule.type_key, source: rule.source, rule_id: rule.id, text: rule.text } });
      }
      return send(res, 200, settingsView(a));
    }
    if (rest === '/lessons/remove' && m === 'POST') {
      const list = lessonsOf(a);
      let i = Number.isInteger(body.index) ? body.index : typeof body.text === 'string' ? list.indexOf(body.text) : -2;
      if (i === -2) return err(res, 400, 'bad_request', 'Say which lesson to remove.');
      if (i < 0 || i >= list.length || (typeof body.text === 'string' && list[i] !== body.text)) {
        return err(res, 409, 'stale', 'That lesson is no longer there. Look again and try once more.');
      }
      const [removed] = list.splice(i, 1);
      log('agent.lesson_removed', 'member', db.owner.name, { details: { agent_id: a.id, index: i, text: removed } });
      return send(res, 200, settingsView(a));
    }
    if ((rr = /^\/trust\/([a-z0-9_]{1,60})\/demote$/.exec(rest)) && m === 'POST') {
      if (a === db.chief) return err(res, 409, 'no_rungs', 'Chief has no rungs.');
      if (db.p1.modules.trust_ladder !== 'unlocked') return err(res, 403, 'locked', 'The Trust Ladder is not open yet.');
      const t = db.p1.trust[a.id]?.[rr[1]];
      if (!t) return err(res, 404, 'not_found', 'This agent does not do that kind of work.');
      if (t.rung === 'shadow') return err(res, 409, 'bottom_rung', 'It is already on the bottom rung, Shadow.');
      const from = t.rung;
      t.rung = RUNGS[RUNGS.indexOf(from) - 1];
      t.streak = 0;
      t.since_sample = 0;
      log('trust.demoted', 'member', db.owner.name, { details: { type: rr[1], from, to: t.rung, reason: 'owner' } });
      say(`${a.name} is back to ${RUNG_NAME[t.rung]} on ${typeLabel(rr[1]).toLowerCase()} because you moved it down. Five clean ones in a row earn it back.`, 'notice');
      return send(res, 200, settingsView(a));
    }
    return err(res, 404, 'not_found', 'Not found.');
  }

  // Claude connection (K.1 to K.3).
  if (p === '/api/claude/check' && m === 'POST') {
    const depth = body.depth || 'light';
    if (!['light', 'full'].includes(depth)) return err(res, 400, 'bad_depth', 'Depth is light or full.');
    if (db.claude.checking) return err(res, 409, 'busy', 'A check is already running.');
    runClaudeCheck(depth);
    return send(res, 202, { ok: true, claude: claudeState() });
  }
  if (p === '/api/claude/connect' && m === 'POST') {
    db.claude.signedIn = db.claude.status.state !== 'blocked';
    log('claude.connect_opened', 'member', db.owner.name, { details: { opened: flags.win } });
    return send(res, 200, { opened: flags.win, found: true, command: CLAUDE_EXE, steps: CLAUDE_STEPS });
  }
  if (p === '/api/claude/test-mode' && m === 'POST') {
    if (typeof body.on !== 'boolean') return err(res, 400, 'bad_value', 'Test mode is on or off.');
    if (db.claude.locked) return err(res, 409, 'locked', 'Test mode is set in .env, so it stays on.');
    db.claude.testMode = body.on;
    log('settings.test_mode', 'member', db.owner.name, { details: { on: body.on } });
    return send(res, 200, { ok: true, claude: claudeState() });
  }
  if (p === '/api/keyring' && m === 'GET') {
    if (db.p1.modules.keyring !== 'unlocked') return err(res, 403, 'locked', 'The Keyring is locked.');
    return send(res, 200, keyringState());
  }
  if ((mm = /^\/api\/keyring\/([^/]+)\/revoke$/.exec(p)) && m === 'POST') {
    const g = db.p1.grants.find((x) => x.id === mm[1]);
    if (!g) return err(res, 404, 'not_found', 'No such grant.');
    if (!g.revoked_at) {
      g.revoked_at = now();
      log('grant.revoked', 'member', db.owner.name, { details: { grant_id: g.id, action: g.action } });
    }
    return send(res, 200, { ok: true });
  }

  return err(res, 404, 'not_found', 'Not found.');
});

reset();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`nightshift mock api on http://127.0.0.1:${PORT} (start=${process.env.MOCK_START || 'setup'})`);
});
