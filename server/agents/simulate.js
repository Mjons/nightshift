// Simulate mode (NIGHTSHIFT_SIMULATE=1). No model is called. The run still goes through the real
// gate with the real policy, and reads the applicant through the real read-only DB handler, so
// the permission path and the data path are exercised exactly as in a real run. Everything it
// writes is marked [SIMULATED] so it can never be mistaken for a real draft.
import fs from 'node:fs';
import path from 'node:path';
import { decide, summarizeInput } from './gate.js';
import { get_applicant } from './tools-db.js';

const TAG = '[SIMULATED] ';

export function simulateDelayMs(env = process.env) {
  const n = Number(env.NIGHTSHIFT_SIMULATE_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 1200;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/** Run one scripted tool call through the gate and report it. */
function gateCall(tool_name, tool_input, policy, onTool) {
  const d = decide({ tool_name, tool_input, policy });
  if (d.decision === 'allow' && tool_name === 'WebSearch') policy.web_searches += 1;
  onTool({ tool: tool_name, decision: d.decision, reason: d.reason, red_line: d.red_line, input_summary: summarizeInput(tool_name, tool_input) });
  return d;
}

// ---- Rough heuristics. They only need to make a believable test page, not a correct one. ----

/** Largest dollar amount in a text, in dollars. "$3.2M" -> 3200000, "$180K" -> 180000. */
export function largestAmount(text) {
  if (typeof text !== 'string') return null;
  let best = null;
  const re = /\$\s?(\d+(?:[.,]\d+)?)\s*(k|m|mm|million|b|bn|billion)?\b/gi;
  for (const m of text.matchAll(re)) {
    let v = parseFloat(m[1].replace(',', '.'));
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'k') v *= 1e3;
    else if (unit === 'm' || unit === 'mm' || unit === 'million') v *= 1e6;
    else if (unit === 'b' || unit === 'bn' || unit === 'billion') v *= 1e9;
    if (best === null || v > best) best = v;
  }
  return best;
}

const SENIOR = /\b(vp|svp|evp|vice president|chief|ceo|coo|cfo|cto|cmo|president|head of|director|founder|co-founder|owner|partner)\b/i;
const OWNER = /\b(founder|co-founder|owner|ceo|proprietor)\b/i;

function quote(field, value) {
  return value ? `${field}: "${String(value).slice(0, 300)}"` : '';
}

export function draftPage(a) {
  const revenue = largestAmount(a.company_revenue);
  const trackAmount = largestAmount(a.track_record);
  const isOwner = OWNER.test(a.role_title || '');
  const isSenior = SENIOR.test(a.role_title || '');

  let rev;
  if (!a.company_revenue) rev = ['not_shown', '', 'No revenue given.'];
  else if (revenue === null) rev = ['unclear', quote('company_revenue', a.company_revenue), 'Revenue is described without a figure.'];
  else if (!isOwner) rev = ['not_shown', quote('company_revenue', a.company_revenue), 'The applicant does not say they own the business.'];
  else if (revenue >= 1e6) rev = ['shown', quote('company_revenue', a.company_revenue), 'Self-reported figure is at or above $1M.'];
  else rev = ['not_shown', quote('company_revenue', a.company_revenue), 'Self-reported figure is below $1M.'];

  let role;
  if (!isSenior || isOwner) role = ['not_shown', quote('role_title', a.role_title), 'Not a VP-level role at another company.'];
  else if (revenue !== null && revenue >= 1e7) role = ['shown', `${quote('role_title', a.role_title)}; ${quote('company_revenue', a.company_revenue)}`, 'Senior title at a company reporting $10M or more.'];
  else if (revenue !== null && revenue < 5e6) role = ['not_shown', quote('role_title', a.role_title), 'Company revenue is well below $10M.'];
  else role = ['unclear', `${quote('role_title', a.role_title)}; ${quote('company_revenue', a.company_revenue)}`, 'Title or company size is borderline for VP-level at $10M.'];

  let track;
  if (!a.track_record) track = ['not_shown', '', 'No track record given.'];
  else if ((trackAmount !== null && trackAmount >= 1e6) || /\bacquired\b|\bexit(ed)?\b/i.test(a.track_record)) {
    track = ['shown', quote('track_record', a.track_record), 'Describes a business at or above $1M, or an exit.'];
  } else if (trackAmount === null) track = ['unclear', quote('track_record', a.track_record), 'Describes past work without figures.'];
  else track = ['not_shown', quote('track_record', a.track_record), 'Figures given are below $1M.'];

  const checks = [['revenue', rev], ['role', role], ['track_record', track]].map(([rule, [status, evidence, note]]) => ({ rule, status, evidence, note }));

  const unverified = [];
  if (a.company_revenue) unverified.push(`Revenue: ${String(a.company_revenue).slice(0, 200)} (self-reported)`);
  if (a.role_title) unverified.push(`Role: ${String(a.role_title).slice(0, 200)} at ${String(a.company || 'unnamed company').slice(0, 100)}`);
  if (a.track_record) unverified.push('Track record as described in the application.');

  const questions = checks
    .filter((c) => c.status !== 'shown')
    .map((c) => ({
      revenue: 'Can the applicant confirm their ownership and annual revenue?',
      role: 'Can the applicant confirm their title and the company\'s annual revenue?',
      track_record: 'Can the applicant give figures for businesses they built or scaled before?',
    })[c.rule]);
  if (!a.website) questions.push('No website was given. Is there a public page for the company?');

  return {
    applicant_id: a.id,
    headline: `${TAG}${a.full_name}, ${a.role_title || 'no title given'} at ${a.company || 'no company given'}`.slice(0, 300),
    summary: `${TAG}Rough draft from simple rules, not a model. ${a.full_name} lists ${a.role_title || 'no title'} at ${a.company || 'no company'}, with revenue given as "${a.company_revenue || 'not stated'}".`.slice(0, 1000),
    rule_checks: checks,
    unverified,
    questions,
    web_checks: [],
    sources: ['application record', 'entry-rules.md'],
  };
}

export function draftBrief(input = {}) {
  const answer = typeof input.answer === 'string' ? input.answer : '';
  const matched = /applica|applicant|candidate|vet(ting)?\b|screen|intake|sign-?ups?|new members?|membership/i.test(answer);
  const said = answer.trim().replace(/\s+/g, ' ').slice(0, 160);
  return {
    say: matched
      ? `${TAG}Here is the brief. Read it, change what is off, then confirm.`
      : `${TAG}Noted. That one is for later. Today I can take application review prep off your plate.`,
    matched_answer: matched,
    goal: matched
      ? `Take application review prep off your plate. You said: "${said}"`
      : 'Take application review prep off your plate: one draft page per new High Signal applicant.',
    done_looks_like: 'One draft page per new applicant in Needs You, each checking the three entry rules with evidence, unverified claims and questions for you.',
    limits: 'No accepting, rejecting or contacting applicants. Nothing is sent to anyone. No scores or rankings. A person decides.',
    check_in: 'Drafts land in Needs You as each one finishes.',
    access_needed: 'The High Signal project folder (read only), the applications database (read only), web search.',
  };
}

/**
 * @param {object} job
 * @param {{ policy: object, onTool: (evt) => void, signal?: AbortSignal, delayMs?: number }} ctx
 * @returns {Promise<{ structured: object|null, text: string, error: object|null, num_turns: number }>}
 */
export async function runSimulated(job, { policy, onTool, signal, delayMs = simulateDelayMs() }) {
  const input = job.input || {};
  await sleep(delayMs / 2, signal);

  if (job.purpose === 'chief_brief') {
    await sleep(delayMs / 2, signal);
    const b = draftBrief(input);
    return { structured: b, text: JSON.stringify(b), error: null, num_turns: 1 };
  }

  if (job.purpose === 'chief_chat') {
    await sleep(delayMs / 2, signal);
    const heard = String(input.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const r = { reply: `${TAG}This is a simulated reply. I heard: "${heard}". Real replies need a Claude login on this computer.` };
    return { structured: r, text: r.reply, error: null, num_turns: 1 };
  }

  if (job.purpose !== 'applicant_review') {
    return { structured: null, text: '', error: { code: 'sdk', message: `Unknown purpose ${String(job.purpose)}.` }, num_turns: 0 };
  }

  // Step 1: read the entry rules, as the playbook says.
  const rulesPath = typeof input.sample_dir === 'string' ? path.join(input.sample_dir, 'entry-rules.md') : 'entry-rules.md';
  const r1 = gateCall('Read', { file_path: rulesPath }, policy, onTool);
  if (r1.decision === 'allow') {
    try { fs.readFileSync(rulesPath, 'utf8'); } catch { /* a missing file is reported by the page sources only */ }
  }

  // Step 2: fetch the applicant through the real read-only handler.
  const id = input.applicant_id;
  const r2 = gateCall('mcp__highsignal__get_applicant', { id }, policy, onTool);
  if (r2.decision !== 'allow') {
    return { structured: null, text: '', error: { code: 'sdk', message: `The applicant could not be read: ${r2.reason}` }, num_turns: 2 };
  }
  const res = await get_applicant({ id });
  let payload;
  try { payload = JSON.parse(res.content[0].text); } catch { payload = {}; }
  if (res.isError || !payload.applicant) {
    return {
      structured: null,
      text: '',
      error: { code: 'sdk', message: payload.error || `Applicant ${String(id)} could not be read.` },
      num_turns: 2,
    };
  }

  // Step 3: a scripted web search, through the gate, that is never actually run.
  const page = draftPage(payload.applicant);
  if (input.web_search === true && payload.applicant.company) {
    const q = `${payload.applicant.company} company`;
    const r3 = gateCall('WebSearch', { query: q }, policy, onTool);
    if (r3.decision === 'allow') page.web_checks.push({ query: q, finding: `${TAG}No search was run in simulate mode.` });
  }
  if (r1.decision !== 'allow') page.sources = ['application record'];

  await sleep(delayMs / 2, signal);
  return { structured: page, text: JSON.stringify(page), error: null, num_turns: 3 };
}
