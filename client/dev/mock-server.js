// Dev-only mock of the Nightshift HTTP API (CONTRACTS.md section 7), so the client can be
// built and looked at before the real server exists. In-memory, resets on restart.
//
//   node client/dev/mock-server.js
//
// Env:
//   PORT=4747               port (127.0.0.1 only)
//   MOCK_DELAY_MS=1500      time per simulated agent run
//   MOCK_START=setup        jump straight to a stage: setup | login | name_chief | ask | drafting |
//                           brief_review | working | results  (owner password is "nightshift")
//   MOCK_AGENT_ERROR=1      the third applicant run fails and opens an agent_error item
//   MOCK_SPEND_CAP=1        the cap is hit after four runs and opens a spend_cap item
//   MOCK_SIMULATE=0         hide the SIMULATED banner
//   MOCK_AUTH_WARNING=1     show the API key warning
//
// The same switches work at runtime without a restart:
//   POST /__mock/reset?start=results&error=1&cap=1&warning=1
// Requests are logged to stdout so the client's calls can be checked against the contract.

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 4747);
const DELAY = Number(process.env.MOCK_DELAY_MS || 1500);
const QUIET = process.env.MOCK_QUIET === '1';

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

const RED_LINES = ['No agent accepts an applicant.', 'No agent rejects an applicant.', 'No agent contacts an applicant.'];
const PASSWORD = 'nightshift';
const now = () => new Date().toISOString();

let db;
let flags;
let timers = [];

function reset(opts = {}) {
  timers.forEach(clearTimeout);
  timers = [];
  flags = {
    error: opts.error ?? process.env.MOCK_AGENT_ERROR === '1',
    cap: opts.cap ?? process.env.MOCK_SPEND_CAP === '1',
    simulate: opts.simulate ?? process.env.MOCK_SIMULATE !== '0',
    warning: opts.warning ?? process.env.MOCK_AUTH_WARNING === '1',
  };
  db = {
    owner: null,
    sessions: new Set(),
    chief: { id: 'agent-chief', name: null, status: 'idle', model: 'claude-opus-5-5' },
    worker: { id: 'agent-worker', name: 'Applicant Reader', status: 'idle', model: 'claude-sonnet-5-5' },
    modules: { briefs: 'locked', needs_you: 'locked', load_map: 'locked' },
    brief: null,
    tasks: [],
    messages: [],
    inbox: [],
    events: [],
    spend: 0,
    capRaised: 0,
    chatPending: false,
    firstDraftDelivered: false,
  };
  const start = opts.start || process.env.MOCK_START || 'setup';
  seed(start);
}

function log(kind, actor_type, actor_name, extra = {}) {
  db.events.push({
    id: db.events.length + 1, ts: now(), actor_type, actor_name, kind,
    subject_type: extra.subject_type || null, details: extra.details || {},
    model: extra.model || null, tokens_in: extra.tokens_in ?? null, tokens_out: extra.tokens_out ?? null,
    cost_usd: extra.cost_usd ?? null,
  });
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

function later(ms, fn) {
  const t = setTimeout(() => {
    timers = timers.filter((x) => x !== t);
    fn();
  }, ms);
  timers.push(t);
}

// ---------- flow ----------
function nameChief(name) {
  db.chief.name = name;
  log('chief.named', 'member', db.owner.name, { details: { name } });
  say(`${name}. Good. What did you do yesterday that you shouldn't have?`);
  log('chief.asked', 'agent', name);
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
  db.brief = {
    id: randomUUID(), state: 'drafting', goal: '', done_looks_like: '', limits: '', check_in: '', access_needed: '',
    chief_note: null, source_answer: text, created_at: now(), confirmed_at: null, completed_at: null,
  };
  db.chief.status = 'running';
  log('agent.run.started', 'agent', db.chief.name);
  later(DELAY, () => finishBriefDraft(text));
}

function finishBriefDraft(text) {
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

function confirmBrief() {
  db.brief.state = 'confirmed';
  db.brief.confirmed_at = now();
  log('brief.confirmed', 'member', db.owner.name);
  db.tasks = APPLICANTS.map((a) => ({
    id: randomUUID(), state: 'queued', subject_ref: a.id, subject_label: a.name, result: null, result_state: null,
    review_note: null, error: null, simulated: flags.simulate, created_at: now(), finished_at: null, reviewed_at: null,
  }));
  say(`On it. ${db.tasks.length} applicants. Drafts land in Needs You as they finish.`);
  later(400, runNext);
  return db.tasks.length;
}

let runs = 0;
function runNext() {
  if (db.tasks.some((t) => t.state === 'running')) return;
  const task = db.tasks.find((t) => t.state === 'queued');
  if (!task) return maybeComplete();
  if (flags.cap && db.spend >= capUsd() - 0.0001) {
    db.tasks.filter((t) => t.state === 'queued').forEach((t) => (t.state = 'blocked'));
    if (!db.inbox.some((i) => i.kind === 'spend_cap' && i.state === 'open')) {
      openItem('spend_cap', "Today's cap is reached", null, null, {
        message: `Applicant Reader stopped because today's spend reached the $${capUsd().toFixed(2)} cap. Raise it by $5.00 for today, or wait until tomorrow.`,
        today_usd: db.spend, cap_usd: capUsd(),
      });
    }
    log('spend.cap_hit', 'system', null, { details: { scope: 'company', today_usd: db.spend, cap_usd: capUsd() } });
    return;
  }
  task.state = 'running';
  db.worker.status = 'running';
  runs += 1;
  log('task.started', 'agent', db.worker.name);
  const failThis = flags.error && task.subject_ref === 'app-1003' && !task.error;
  later(DELAY, () => {
    db.worker.status = 'idle';
    if (failThis) {
      task.state = 'failed';
      task.error = { code: 'timeout', message: 'The run took longer than 240 seconds and was stopped.' };
      openItem('agent_error', `Couldn't draft ${task.subject_label}`, task, null, {
        message: 'Applicant Reader ran out of time on this one and stopped. Nothing was sent. You can try again or dismiss it.',
      });
      log('task.failed', 'agent', db.worker.name, { details: { error: task.error } });
    } else {
      const a = APPLICANTS.find((x) => x.id === task.subject_ref);
      task.state = 'needs_you';
      task.result = { applicant_id: a.id, ...a.page, sources: ['application record', 'entry-rules.md'] };
      task.finished_at = now();
      const item = openItem('draft_review', 'Draft page ready', task, a.name, { agent_name: db.worker.name });
      db.firstDraftDelivered = true;
      log('draft.delivered', 'agent', db.worker.name, { details: { needs_you_id: item.id } });
    }
    spend(flags.cap ? 2.6 : 0.07, db.worker.name);
    runNext();
  });
}

function maybeComplete() {
  if (!db.brief || db.brief.state !== 'confirmed') return;
  if (db.tasks.some((t) => ['queued', 'running', 'blocked'].includes(t.state))) return;
  db.brief.state = 'completed';
  db.brief.completed_at = now();
  log('brief.completed', 'system', null, { details: { tasks: db.tasks.length } });
  say(`All ${db.tasks.length} drafts are in Needs You. Nothing was sent to anyone.`);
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

function resolveItem(item, { action, edited_result, note }) {
  const task = db.tasks.find((t) => t.id === item.task_id);
  const allowed = { draft_review: ['approve', 'approve_edited', 'send_back'], spend_cap: ['raise_cap', 'wait'], agent_error: ['retry', 'dismiss'] }[item.kind];
  if (!allowed.includes(action)) return [400, { error: 'bad_action', message: `Action ${action} does not fit a ${item.kind} item.` }];
  if (action === 'approve_edited') {
    const err = validPage(edited_result);
    if (err) return [400, { error: 'invalid_result', message: err }];
    task.result = edited_result;
  }
  if (action === 'send_back' && !(typeof note === 'string' && note.trim())) return [400, { error: 'note_required', message: 'A note is required.' }];
  item.state = 'resolved';
  item.resolution = action;
  item.resolved_at = now();
  if (item.kind === 'draft_review') {
    task.state = 'done';
    task.reviewed_at = now();
    task.result_state = { approve: 'approved_untouched', approve_edited: 'approved_edited', send_back: 'sent_back' }[action];
    if (note) task.review_note = note;
    log(`result.${task.result_state}`, 'member', db.owner.name, { details: { note } });
  }
  if (action === 'raise_cap') {
    db.capRaised += 5;
    log('spend.cap_raised', 'member', db.owner.name, { details: { amount_usd: 5 } });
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

// ---------- derived state ----------
function stage(req) {
  if (!db.owner) return 'setup';
  if (!authed(req)) return 'login';
  if (!db.chief.name) return 'name_chief';
  const b = db.brief;
  if (!b) return 'ask';
  if (b.state === 'drafting') return 'drafting';
  if (b.state === 'draft') return 'brief_review';
  if (db.tasks.some((t) => t.result)) return 'results';
  return 'working';
}

function counts() {
  const c = { total: db.tasks.length, queued: 0, running: 0, needs_you: 0, done: 0, failed: 0, blocked: 0 };
  for (const t of db.tasks) c[t.state] = (c[t.state] || 0) + 1;
  return c;
}

function fullState(req) {
  const s = stage(req);
  const company = { id: 'co-1', name: 'High Signal', red_lines: RED_LINES };
  if (s === 'setup' || s === 'login') return { stage: s, simulate: flags.simulate, company: { name: company.name } };
  return {
    stage: s,
    simulate: flags.simulate,
    me: { id: 'member-1', name: db.owner.name },
    company,
    chief: db.chief,
    worker: db.worker,
    modules: db.modules,
    show_load_map_card: db.firstDraftDelivered,
    brief: db.brief,
    tasks: counts(),
    inbox_open: db.inbox.filter((i) => i.state === 'open').length,
    chat_pending: db.chatPending,
    spend: { today_usd: db.spend, cap_usd: capUsd() },
    auth: flags.warning
      ? { api_key_source: 'ANTHROPIC_API_KEY', warning: 'An API key is in use, so runs are billed to that key instead of your Claude plan.' }
      : { api_key_source: flags.simulate ? null : 'oauth', warning: null },
  };
}

// ---------- seeding straight into a stage ----------
function seed(start) {
  if (start === 'setup') return;
  db.owner = { name: 'Michael', password: PASSWORD };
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
    const a = APPLICANTS[i];
    t.state = 'needs_you';
    t.result = { applicant_id: a.id, ...a.page, sources: ['application record', 'entry-rules.md'] };
    t.finished_at = now();
    openItem('draft_review', 'Draft page ready', t, a.name, { agent_name: 'Applicant Reader' });
    spend(0.07, 'Applicant Reader');
  }
  db.firstDraftDelivered = true;
  if (flags.error) {
    const t = db.tasks[3];
    t.state = 'failed';
    t.error = { code: 'timeout', message: 'Timed out.' };
    openItem('agent_error', `Couldn't draft ${t.subject_label}`, t, null, {
      message: 'Applicant Reader ran out of time on this one and stopped. Nothing was sent. You can try again or dismiss it.',
    });
  }
  if (flags.cap) {
    db.spend = 10;
    db.tasks.filter((t) => t.state === 'queued').forEach((t) => (t.state = 'blocked'));
    openItem('spend_cap', "Today's cap is reached", null, null, {
      message: "Applicant Reader stopped because today's spend reached the $10.00 cap. Raise it by $5.00 for today, or wait until tomorrow.",
      today_usd: 10, cap_usd: 10,
    });
    return;
  }
  if (process.env.MOCK_HOLD !== '1') later(800, runNext);
}

// ---------- SSE ----------
const clients = new Set();
let pendingKinds = new Set();
let emitTimer = null;
function emit(kind) {
  pendingKinds.add(kind);
  clearTimeout(emitTimer);
  emitTimer = setTimeout(() => {
    const data = JSON.stringify({ kinds: [...pendingKinds] });
    pendingKinds = new Set();
    for (const res of clients) res.write(`event: change\ndata: ${data}\n\n`);
  }, 150);
}

// ---------- http ----------
function cookieSession(req) {
  const m = /(?:^|;\s*)ns_session=([^;]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function authed(req) {
  const s = cookieSession(req);
  return Boolean(s && db.sessions.has(s));
}
function newSession(res) {
  const id = randomUUID();
  db.sessions.add(id);
  res.setHeader('Set-Cookie', `ns_session=${id}; HttpOnly; SameSite=Strict; Path=/`);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;
  if (!QUIET && p !== '/api/stream') console.log(`${m} ${url.pathname}${url.search}${m !== 'GET' ? ` hdr=${req.headers['x-nightshift'] || '-'}` : ''}`);

  if (p.startsWith('/__mock/reset') && m === 'POST') {
    const q = url.searchParams;
    reset({
      start: q.get('start') || 'setup',
      error: q.get('error') === '1',
      cap: q.get('cap') === '1',
      warning: q.get('warning') === '1',
      simulate: q.get('simulate') !== '0',
    });
    emit('mock.reset');
    return send(res, 200, { ok: true });
  }

  if (!p.startsWith('/api/')) return err(res, 404, 'not_found', 'Not found.');

  if (m !== 'GET' && req.headers['x-nightshift'] !== '1') return err(res, 403, 'csrf', 'Missing X-Nightshift header.');
  const body = m === 'GET' ? {} : await readBody(req);
  if (body === null) return err(res, 400, 'bad_json', 'Body is not valid JSON.');
  if (!QUIET && m !== 'GET' && Object.keys(body).length) console.log('   body', JSON.stringify(body).slice(0, 300));

  if (p === '/api/state' && m === 'GET') return send(res, 200, fullState(req));

  if (p === '/api/setup' && m === 'POST') {
    if (db.owner) return err(res, 409, 'exists', 'An owner already exists.');
    if (typeof body.name !== 'string' || !body.name.trim()) return err(res, 400, 'name_required', 'Name is required.');
    if (typeof body.password !== 'string' || body.password.length < 8) return err(res, 400, 'weak_password', 'Password needs 8 characters or more.');
    db.owner = { name: body.name.trim(), password: body.password };
    log('owner.created', 'member', db.owner.name);
    newSession(res);
    return send(res, 201, { ok: true });
  }
  if (p === '/api/login' && m === 'POST') {
    if (!db.owner || body.password !== db.owner.password) return err(res, 401, 'bad_password', 'That password did not match.');
    newSession(res);
    log('session.login', 'member', db.owner.name);
    return send(res, 200, { ok: true });
  }

  if (!authed(req)) return err(res, 401, 'unauthorized', 'Sign in first.');

  if (p === '/api/logout' && m === 'POST') {
    db.sessions.delete(cookieSession(req));
    res.setHeader('Set-Cookie', 'ns_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/stream' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    clients.add(res);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => {
      clearInterval(hb);
      clients.delete(res);
    });
    return;
  }

  if (p === '/api/thread' && m === 'GET') return send(res, 200, { thread_id: 'thread-1', messages: db.messages });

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
    if (!['brief_review', 'working', 'results'].includes(s)) return err(res, 409, 'wrong_stage', 'Not now.');
    ownerSays(text);
    db.chatPending = true;
    log('message.posted', 'member', db.owner.name);
    later(Math.min(DELAY, 1200), () => {
      db.chatPending = false;
      const c = counts();
      say(c.total ? `${c.needs_you + c.done} of ${c.total} drafted so far. Nothing goes out without you.` : 'Noted. Confirm the brief when it reads right to you.');
      log('message.posted', 'agent', db.chief.name);
    });
    return send(res, 202, { ok: true });
  }

  let mm;
  if ((mm = /^\/api\/briefs\/([^/]+)$/.exec(p))) {
    if (!db.brief || db.brief.id !== mm[1]) return err(res, 404, 'not_found', 'No such brief.');
    if (m === 'GET') return send(res, 200, { brief: db.brief });
    if (m === 'PATCH') {
      if (db.brief.state !== 'draft') return err(res, 409, 'not_draft', 'Only a draft brief can change.');
      const allowed = ['goal', 'done_looks_like', 'limits', 'check_in', 'access_needed'];
      const keys = Object.keys(body);
      if (!keys.length || keys.some((k) => !allowed.includes(k) || typeof body[k] !== 'string')) return err(res, 400, 'bad_fields', 'Unknown or invalid fields.');
      for (const k of keys) db.brief[k] = body[k];
      log('brief.edited', 'member', db.owner.name, { details: { fields: keys } });
      return send(res, 200, { brief: db.brief });
    }
  }
  if ((mm = /^\/api\/briefs\/([^/]+)\/confirm$/.exec(p)) && m === 'POST') {
    if (!db.brief || db.brief.id !== mm[1]) return err(res, 404, 'not_found', 'No such brief.');
    if (db.brief.state !== 'draft') return err(res, 409, 'not_draft', 'Already confirmed.');
    const n = confirmBrief();
    return send(res, 200, { ok: true, tasks: n });
  }

  if (p === '/api/inbox' && m === 'GET') {
    const open = db.inbox.filter((i) => i.state === 'open');
    const resolved = db.inbox.filter((i) => i.state !== 'open').sort((a, b) => (b.resolved_at > a.resolved_at ? 1 : -1)).slice(0, 20);
    return send(res, 200, { items: [...open, ...resolved] });
  }
  if ((mm = /^\/api\/inbox\/([^/]+)$/.exec(p)) && m === 'GET') {
    const item = db.inbox.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    return send(res, 200, { item, task: db.tasks.find((t) => t.id === item.task_id) || null });
  }
  if ((mm = /^\/api\/inbox\/([^/]+)\/resolve$/.exec(p)) && m === 'POST') {
    const item = db.inbox.find((i) => i.id === mm[1]);
    if (!item) return err(res, 404, 'not_found', 'No such item.');
    if (item.state !== 'open') return err(res, 409, 'resolved', 'Already resolved.');
    const [status, out] = resolveItem(item, body);
    return send(res, status, out);
  }

  if (p === '/api/events' && m === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
    return send(res, 200, { events: [...db.events].reverse().slice(0, limit) });
  }

  return err(res, 404, 'not_found', 'Not found.');
});

reset();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`nightshift mock api on http://127.0.0.1:${PORT} (start=${process.env.MOCK_START || 'setup'})`);
});
