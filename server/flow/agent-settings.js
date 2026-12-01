// Agent settings (Phase 1.6): what one agent is, what it may touch right now, and the few things
// the owner can change about it: its name, its model, its standing rules, its lessons, and moving
// a worker down a rung. Everything is read from the same tables and helpers the runs use
// (rungs.toolsFor, chiefSearch, checkSpend, the trust rows), so the page cannot claim a tool or a
// limit the agent does not really have. Promotion is never here: it is earned through the Trust
// Ladder offer. Spend caps stay in config and are shown read only. Every change is logged.
//
// Phase 1.9: the owner's own agents. Once the Roster is open the owner makes one here (a name, the
// kind of work it owns, a model and their own instructions); it works like a specialist and starts
// at Shadow. Any general drafting worker's instructions can be changed or reset here too.
import { query, tx } from '../db/pool.js';
import { config, agentConfig } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { HttpError, badRequest, conflict, notFound } from '../routes/http.js';
import { getCompanyById, companyFolder, isHighSignal, usesSampleData } from './company.js';
import { checkSpend } from './spend.js';
import { chiefSearch } from './chat.js';
import {
  checkName, NAME_MAX, KIND_MAX, INSTRUCTIONS_MAX, bindSpecialist, checkCanMakeAgent, checkInstructions,
  countWorkers, maxAgents, resolveKind, startingInstructions, HIGHSIGNAL_AGENTS_MESSAGE,
} from './roster.js';
import { demoteByOwner, sampleEvery } from './trust.js';
import { actionLabel } from './actions.js';
import { activeRules, addRule, removeRule, RULES_PER_KIND, RULE_MAX } from './rules.js';
import { ensureTaskType, GENERAL_TYPE, APPLICANT_TYPE } from './brief.js';
import { lockGuide, withdrawStaleRosterOffers } from '../guide/engine.js';
import { toolsFor, ACTION_TOOLS } from '../agents/rungs.js';
import { generalDraftFacts, generalDraftSystemPrompt, loadPlaybook, PURPOSE_PLAYBOOK } from '../agents/prompts.js';

const RUNG_LABEL = Object.freeze({ shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' });
const RUNG_ORDER = Object.freeze(['shadow', 'copilot', 'solo', 'silent']);

/** The models the owner may pick (config models.allowed). Anything else is refused. */
export function allowedModels() {
  const list = Array.isArray(config.models?.allowed) ? config.models.allowed : [];
  return list
    .filter((m) => m && typeof m.id === 'string' && m.id && typeof m.label === 'string' && m.label)
    .map(({ id, label }) => ({ id, label }));
}

export const modelLabel = (id) => allowedModels().find((m) => m.id === id)?.label || null;

const CHIEF_PLAYBOOK = [
  'Chief is your lead agent. It does not do the work itself; workers do.',
  'It words each brief from what you said, for you to edit and confirm. Nothing starts until you press Confirm brief.',
  'It sorts your answers to the daily question onto the Load Map, as keep or hand off.',
  'It answers your questions in chat from a plain guide to Nightshift and a read-only picture of your Needs You, agents and spend, and ends with one next step.',
  'It says the day\'s one offer. Plain rules over your activity decide which offer and when; Chief only words it.',
  'It never sends anything, never contacts anyone and never decides for you. A person decides.',
].join('\n');

const runner = (client) => (client ? client.query.bind(client) : query);

/** The agent, or 404 for another company's agent, a retired one, or none. */
async function loadAgent(companyId, agentId, client, { lock = false } = {}) {
  const { rows: [agent] } = await runner(client)(
    `select * from agent where id = $1 and company_id = $2${lock ? ' for update' : ''}`, [agentId, companyId]);
  if (!agent || agent.retired) throw notFound('No such agent.');
  return agent;
}

/** Only general drafting workers take the owner's instructions: never Chief, never the applicant reader. */
const canHaveInstructions = (agent) =>
  agent.kind === 'worker' && agent.playbook === PURPOSE_PLAYBOOK.general_draft && !agent.retired;

/** The part of a general draft's input its system prompt reads, exactly as the queue builds it. */
const draftPromptInput = (company, agent) => ({ worker_name: agent.name || '', ...generalDraftFacts(company, agent) });

const purposeFor = (typeKey) => (typeKey === 'applicant_review' ? 'applicant_review' : 'general_draft');
const lower = (s) => String(s || '').toLowerCase();

/** The kinds of work a worker does: its trust rows, plus its specialist type. Oldest type first. */
async function workerKinds(companyId, agent, client) {
  const { rows } = await runner(client)(
    `select tt.id as task_type_id, tt.key as type_key, tt.label as type_label, tr.rung, tr.streak
       from task_type tt left join trust tr on tr.task_type_id = tt.id and tr.agent_id = $2
      where tt.company_id = $1 and (tr.id is not null or tt.id = $3::uuid)
      order by tt.created_at, tt.key`, [companyId, agent.id, agent.task_type_id || null]);
  return rows.map((r) => ({ ...r, rung: RUNG_ORDER.includes(r.rung) ? r.rung : 'shadow', streak: r.streak ?? 0 }));
}

/**
 * The tools a worker has for one kind of work at its rung, from rungs.toolsFor with the same web
 * search settings the queue passes (company switch and config). Plain lines plus the facts.
 */
export function workerTools(company, kind) {
  const purpose = purposeFor(kind.type_key);
  const base = { type_key: kind.type_key, type_label: kind.type_label, rung: kind.rung };
  if (purpose === 'applicant_review' && !isHighSignal(company)) {
    return {
      ...base, runs: false, reads_folder: null, web_search: false, max_web_searches: 0, database_read: false, actions: [],
      lines: ['This kind of work only runs in the High Signal sample, so it has no tools here.'],
    };
  }
  const settings = (purpose === 'applicant_review' ? config.applicant_review : config.general_draft) || {};
  const companySearch = company.web_search === true;
  const input = { web_search: companySearch && settings.web_search === true, max_web_searches: Number(settings.max_web_searches) || 0 };
  const t = toolsFor(kind.rung, { purpose, input });
  const readsFolder = t.builtins.includes('Read') ? companyFolder(company, { create: false }) : null;
  const web = t.builtins.includes('WebSearch') && input.max_web_searches > 0;
  const database = t.mcp.length > 0;
  const actions = t.actions.map((tool) => {
    const action = ACTION_TOOLS[tool];
    const label = actionLabel(action);
    const how = kind.rung === 'copilot'
      ? `May ask to ${label}. It waits on the draft page until you approve it.`
      : `May ask to ${label}. On drafts that skip your review it runs only while a Keyring grant you gave covers it.`;
    return { action, label, how };
  });

  const lines = [];
  if (readsFolder) lines.push(`Reads the files in ${readsFolder}. Nothing outside it.`);
  if (database) lines.push('Reads the applications database, read only.');
  if (web) lines.push(`Searches the web, at most ${input.max_web_searches} searches per draft.`);
  else lines.push(companySearch ? 'Web search is off for this kind of work.' : 'Web search is off for this company.');
  for (const a of actions) lines.push(a.how);
  lines.push('It cannot write files, run commands, send anything or contact anyone.');
  return {
    ...base, runs: true, reads_folder: readsFolder, web_search: web, max_web_searches: web ? input.max_web_searches : 0,
    database_read: database, actions, lines,
  };
}

/** Chief's tools: none, except web search in chat when the company switch and config allow it. */
export function chiefTools(company) {
  const search = chiefSearch(company);
  const t = toolsFor('none', { purpose: 'chief_chat', input: { web_search: search.on, max_web_searches: search.max } });
  const web = t.builtins.includes('WebSearch');
  const lines = web
    ? [`Web search in chat only, at most ${search.max} searches per answer.`, 'No other tools. Briefs and the Load Map run with no tools at all.']
    : [company.web_search === true ? 'No tools. Web search in chat is off in Nightshift\'s config.' : 'No tools. Web search is off for this company, so Chief does not search either.'];
  lines.push('It cannot read files, send anything or contact anyone.');
  return [{ type_key: null, type_label: null, rung: 'none', runs: true, reads_folder: null, web_search: web, max_web_searches: web ? search.max : 0, database_read: false, actions: [], lines }];
}

function doesLine(agent, kinds) {
  if (agent.kind === 'chief') return 'Your lead agent. It words the briefs you confirm, sorts your answers onto the Load Map and answers your questions in chat. Workers do the work.';
  const spec = agent.specialist ? kinds.find((k) => k.task_type_id === agent.task_type_id) : null;
  if (spec) return `Specialist for ${lower(spec.type_label)}. It drafts that work for you to review. Nothing is sent to anyone.`;
  if (agent.playbook === 'applicant-review') return 'Reads each new applicant and drafts one review page against the entry rules. It never accepts, rejects or contacts anyone. A person decides.';
  return 'Takes the work you hand off from your Load Map and writes a first draft of each, for you to review. Nothing is sent to anyone.';
}

/** What the next rung allows, in plain words, or null at the top. */
function nextRung(kind) {
  const i = RUNG_ORDER.indexOf(kind.rung);
  const to = RUNG_ORDER[i + 1];
  if (!to) return null;
  // Whether this kind of work has any action to ask for once it reaches Co-pilot (rungs.js decides).
  const hasAction = toolsFor('copilot', { purpose: purposeFor(kind.type_key), input: {} }).actions.length > 0;
  const allows = {
    copilot: hasAction
      ? 'It may ask for an action on its drafts, such as marking an applicant reviewed. Every draft still comes to you.'
      : 'Every draft still comes to you. This kind of work has no actions to ask for yet.',
    solo: `You review one draft in ${sampleEvery()}. The rest are filed as done without your review. Nothing is sent to anyone.`,
    silent: 'No drafts come to you for review; all are filed as done. Nothing is sent to anyone.',
  }[to];
  const streak = Number(config.trust?.promote_streak) || 5;
  return { rung: to, label: RUNG_LABEL[to], allows, earned: `Earned with ${streak} approvals in a row, untouched. Chief then offers it.` };
}

async function moduleStatus(companyId, module, client) {
  const { rows: [m] } = await runner(client)(
    'select status from module_state where company_id = $1 and module = $2', [companyId, module]);
  return m?.status || 'locked';
}

/** The settings view for one agent (GET /api/agents/:id). */
export async function agentSettings(companyId, agentId) {
  const agent = await loadAgent(companyId, agentId);
  const company = await getCompanyById(companyId);
  const isChief = agent.kind === 'chief';
  const kinds = isChief ? [] : await workerKinds(companyId, agent);
  const [spend, rules, ladder] = await Promise.all([
    checkSpend(company, agent),
    activeRules(companyId, agent.id),
    isChief ? Promise.resolve('locked') : moduleStatus(companyId, 'trust_ladder'),
  ]);

  let playbook;
  if (isChief) playbook = { title: 'How Chief works', text: CHIEF_PLAYBOOK };
  else if (agent.playbook === PURPOSE_PLAYBOOK.general_draft) {
    // The exact system prompt its next general draft gets, built by the function the run uses.
    playbook = { title: 'Its standing instructions', text: generalDraftSystemPrompt(draftPromptInput(company, agent)) };
  } else {
    let text = '';
    try { text = loadPlaybook(agent.playbook, 'general-draft'); } catch { text = ''; }
    playbook = { title: 'Its standing instructions', text };
  }
  // The High Signal sample keeps the agents it has: no instructions there, not even for its Drafter.
  const instructionsEditable = canHaveInstructions(agent) && !isHighSignal(company);

  const lessons = (Array.isArray(agent.lessons) ? agent.lessons : [])
    .map((text, index) => ({ index, text }))
    .filter((l) => typeof l.text === 'string' && l.text.trim());

  const view = {
    id: agent.id,
    name: agent.name,
    kind: agent.kind,
    role: isChief ? 'chief' : agent.specialist ? 'specialist' : 'worker',
    status: agent.status,
    model: agent.model,
    model_label: modelLabel(agent.model),
    does: doesLine(agent, kinds),
    work: kinds.map((k) => ({ type_key: k.type_key, type_label: k.type_label })),
    tools: isChief ? chiefTools(company) : kinds.map((k) => workerTools(company, k)),
    spend: { today_usd: spend.agent_today_usd, cap_usd: Number.isFinite(spend.agent_cap_usd) ? spend.agent_cap_usd : null },
    red_lines: Array.isArray(company.red_lines) ? company.red_lines : [],
    red_lines_where: 'Change them on a brief card: open a brief from the map and press Edit red lines.',
    playbook,
    // Phase 1.9: the owner's own instructions (null text = the standard playbook).
    instructions: {
      editable: instructionsEditable,
      custom: instructionsEditable && typeof agent.instructions === 'string',
      text: instructionsEditable && typeof agent.instructions === 'string' ? agent.instructions : null,
      version: Number.isInteger(agent.instructions_version) ? agent.instructions_version : 0,
      max: INSTRUCTIONS_MAX,
    },
    rules: rules.map((r) => ({
      id: r.id, text: r.text, source: r.source, created_at: r.created_at,
      type_key: r.type_key || null, type_label: r.type_label || null,
    })),
    lessons,
    // Rungs show only for workers, and only once the Trust Ladder is open.
    rungs: !isChief && ladder === 'unlocked'
      ? kinds.map((k) => ({
        type_key: k.type_key, type_label: k.type_label, rung: k.rung, rung_label: RUNG_LABEL[k.rung], streak: k.streak,
        next: nextRung(k), can_move_down: RUNG_ORDER.indexOf(k.rung) > 0,
      }))
      : null,
  };
  return {
    agent: view,
    models: allowedModels(),
    limits: { name_max: NAME_MAX, rule_max: RULE_MAX, rules_per_kind: RULES_PER_KIND },
  };
}

/**
 * PATCH /api/agents/:id: { name?, model?, instructions? }. Logs agent.renamed, agent.updated and
 * agent.instructions_changed. `instructions` text sets them, null resets to the standard playbook.
 */
export async function updateAgent({ companyId, memberId, agentId, name, model, instructions }) {
  await tx(async (client) => {
    const agent = await loadAgent(companyId, agentId, client, { lock: true });
    if (name !== undefined) {
      if (agent.kind === 'chief' && !agent.name) throw conflict('not_named', 'Name Chief first, in the message box.');
      // One rename at a time per company, so two quick renames cannot both take the same name.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', ['agent_names:' + companyId]);
      const next = await checkName(client, companyId, name, agent.id, { activeOnly: true, empty: 'Give it a name.' });
      if (next !== agent.name) {
        await client.query('update agent set name = $2 where id = $1', [agent.id, next]);
        await logEvent({
          company_id: companyId, actor_type: 'member', actor_id: memberId,
          kind: 'agent.renamed', subject_type: 'agent', subject_id: agent.id, details: { from: agent.name, to: next },
        }, client);
      }
    }
    if (model !== undefined) {
      const allowed = allowedModels();
      if (typeof model !== 'string' || !allowed.some((m) => m.id === model)) {
        throw badRequest(`Pick one of these models: ${allowed.map((m) => m.label).join(', ')}.`);
      }
      if (model !== agent.model) {
        await client.query('update agent set model = $2 where id = $1', [agent.id, model]);
        await logEvent({
          company_id: companyId, actor_type: 'member', actor_id: memberId,
          kind: 'agent.updated', subject_type: 'agent', subject_id: agent.id,
          details: { agent_id: agent.id, fields: ['model'], model: { from: agent.model, to: model } },
        }, client);
      }
    }
    if (instructions !== undefined) {
      const company = await getCompanyById(companyId, client);
      if (isHighSignal(company) || (await usesSampleData(company, client))) {
        throw new HttpError(403, 'highsignal', HIGHSIGNAL_AGENTS_MESSAGE);
      }
      if (!canHaveInstructions(agent)) throw badRequest("This agent's instructions cannot be changed.");
      const next = instructions === null ? null : checkInstructions(instructions);
      const current = typeof agent.instructions === 'string' ? agent.instructions : null;
      if (next !== current) {
        const version = (Number.isInteger(agent.instructions_version) ? agent.instructions_version : 0) + 1;
        await client.query(
          'update agent set instructions = $2, instructions_version = $3 where id = $1', [agent.id, next, version]);
        await logEvent({
          company_id: companyId, actor_type: 'member', actor_id: memberId,
          kind: 'agent.instructions_changed', subject_type: 'agent', subject_id: agent.id,
          details: { agent_id: agent.id, version, text: next, reset: next === null },
        }, client);
      }
    }
  });
  return agentSettings(companyId, agentId);
}

// ---- your own agents (Phase 1.9) ---------------------------------------------------------------

/** Kinds of work here with no agent of their own yet, oldest first (never general or applicant review). */
async function openKinds(client, companyId) {
  const { rows } = await client.query(
    `select key as type_key, label as type_label from task_type
      where company_id = $1 and specialist_agent_id is null and key <> all($2)
      order by created_at, key`, [companyId, [GENERAL_TYPE, APPLICANT_TYPE]]);
  return rows;
}

/** The model a new agent gets when none is picked: the Drafter's, from config. */
const defaultModel = () => agentConfig(PURPOSE_PLAYBOOK.general_draft).model || allowedModels()[0]?.id || null;

/** GET /api/agents/new: what the New agent form needs. 403 highsignal / locked. */
export async function newAgentView(companyId) {
  const company = await getCompanyById(companyId);
  const client = { query };
  await checkCanMakeAgent(client, company);
  const [kinds, agentsNow] = await Promise.all([openKinds(client, companyId), countWorkers(client, companyId)]);
  const max = maxAgents();
  const full = agentsNow >= max;
  return {
    can_create: !full,
    reason: full ? `This company has ${agentsNow} agents, the most it can have.` : null,
    kinds,
    models: allowedModels(),
    default_model: defaultModel(),
    limits: {
      name_max: NAME_MAX, instructions_max: INSTRUCTIONS_MAX, kind_max: KIND_MAX, agents_max: max, agents_now: agentsNow,
    },
  };
}

/**
 * GET /api/agents/new/prefill: the kind of work as create would resolve it, and a plain starting
 * text for its instructions. Reads only.
 */
export async function prefillView(companyId, { typeKey, kind }) {
  const company = await getCompanyById(companyId);
  const client = { query };
  await checkCanMakeAgent(client, company);
  const r = await resolveKind(client, companyId, { typeKey, kind });
  return {
    type_key: r.key,
    type_label: r.label,
    starter: Boolean(r.starter),
    instructions: startingInstructions({ label: r.label, starter: r.starter }),
  };
}

/**
 * POST /api/agents: the owner's own agent. One transaction under the Roster's name lock: it owns
 * one kind of work like a specialist, runs the general draft playbook with the owner's
 * instructions, and starts at Shadow whatever the Drafter earned on that work.
 * -> the new agent's settings view.
 */
export async function createCustomAgent({ companyId, memberId, name, typeKey, kind, model, instructions }) {
  const agentId = await tx(async (client) => {
    // The guide's lock first (no offer can be made for this kind meanwhile), then the names lock.
    await lockGuide(client, companyId);
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['agent_names:' + companyId]);
    const company = await getCompanyById(companyId, client);
    await checkCanMakeAgent(client, company);
    const count = await countWorkers(client, companyId);
    if (count >= maxAgents()) {
      throw conflict('too_many_agents', `This company has ${count} agents, the most it can have.`);
    }

    const kindOf = await resolveKind(client, companyId, { typeKey, kind }, { lock: true });
    const cleanName = await checkName(client, companyId, name, null, { empty: 'Give your agent a name.' });
    const allowed = allowedModels();
    const pick = model === undefined || model === null || model === '' ? defaultModel() : model;
    if (typeof pick !== 'string' || !allowed.some((m) => m.id === pick)) {
      throw badRequest(`Pick one of these models: ${allowed.map((m) => m.label).join(', ')}.`);
    }
    const text = checkInstructions(instructions);

    const taskType = await ensureTaskType(client, companyId, kindOf.key, kindOf.label);
    const { rows: [locked] } = await client.query('select * from task_type where id = $1 for update', [taskType.id]);
    if (locked.specialist_agent_id) throw conflict('has_specialist', 'That kind of work already has its own agent.');

    const playbook = PURPOSE_PLAYBOOK.general_draft;
    const { rows: [agent] } = await client.query(
      `insert into agent (company_id, kind, name, playbook, model, daily_cap_usd, specialist, task_type_id,
                          instructions, instructions_version)
       values ($1, 'worker', $2, $3, $4, $5, true, $6, $7, 1) returning *`,
      [companyId, cleanName, playbook, pick, agentConfig(playbook).daily_cap_usd ?? null, locked.id, text]);
    // Always Shadow: an agent with new instructions has earned nothing yet, whatever the Drafter has.
    await client.query(
      `insert into trust (company_id, agent_id, task_type_id, rung, streak, updated_at)
       values ($1, $2, $3, 'shadow', 0, $4)`, [companyId, agent.id, locked.id, now()]);
    await bindSpecialist(client, { companyId, taskType: locked, agentId: agent.id });
    // An open Roster offer for this kind could only fail now; withdraw it so it blocks nothing.
    await withdrawStaleRosterOffers(client, companyId);

    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'agent.created', subject_type: 'agent', subject_id: agent.id,
      details: {
        name: cleanName, type: locked.key, specialist: true, custom: true, from_agent_id: null,
        model: pick, instructions_version: 1, instructions: text,
      },
    }, client);
    return agent.id;
  });
  return agentSettings(companyId, agentId);
}

/** POST /api/agents/:id/rules: { text, type_key? } (no type_key = all its work). */
export async function addOwnerRule({ companyId, memberId, agentId, text, typeKey = null }) {
  await tx(async (client) => {
    const agent = await loadAgent(companyId, agentId, client);
    let taskTypeId = null;
    if (typeKey) {
      if (agent.kind === 'chief') throw badRequest("Chief's rules cover all its work.");
      const kinds = await workerKinds(companyId, agent, client);
      const kind = kinds.find((k) => k.type_key === typeKey);
      if (!kind) throw badRequest('This agent does not do that kind of work.');
      taskTypeId = kind.task_type_id;
    }
    await addRule(client, { companyId, agentId: agent.id, taskTypeId, text, source: 'owner', memberId });
  });
  return agentSettings(companyId, agentId);
}

/** POST /api/agents/:id/rules/:ruleId/remove */
export async function removeOwnerRule({ companyId, memberId, agentId, ruleId }) {
  await tx(async (client) => {
    await loadAgent(companyId, agentId, client);
    await removeRule(client, { companyId, agentId, ruleId, memberId });
  });
  return agentSettings(companyId, agentId);
}

/**
 * POST /api/agents/:id/lessons/remove: { index?, text? }. With both, the lesson at index must still
 * read text (the list can shift when a new lesson lands), else 409 so the owner never removes the
 * wrong one. The lessons list is agent data, rewritten; the removal is logged with its text.
 */
export async function removeLesson({ companyId, memberId, agentId, index, text }) {
  await tx(async (client) => {
    const agent = await loadAgent(companyId, agentId, client, { lock: true });
    const list = Array.isArray(agent.lessons) ? [...agent.lessons] : [];
    let i;
    if (Number.isInteger(index)) {
      i = index;
      if (i < 0 || i >= list.length || typeof list[i] !== 'string' || (typeof text === 'string' && list[i] !== text)) {
        throw conflict('stale', 'That lesson is no longer there. Look again and try once more.');
      }
    } else if (typeof text === 'string') {
      i = list.indexOf(text);
      if (i < 0) throw conflict('stale', 'That lesson is no longer there. Look again and try once more.');
    } else {
      throw badRequest('Say which lesson to remove.');
    }
    const [removed] = list.splice(i, 1);
    await client.query('update agent set lessons = $2 where id = $1', [agent.id, JSON.stringify(list)]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'agent.lesson_removed', subject_type: 'agent', subject_id: agent.id,
      details: { agent_id: agent.id, index: i, text: removed },
    }, client);
  });
  return agentSettings(companyId, agentId);
}

/** POST /api/agents/:id/trust/:typeKey/demote: the owner moves a worker down one rung. */
export async function ownerDemote({ companyId, memberId, agentId, typeKey }) {
  await tx(async (client) => {
    const agent = await loadAgent(companyId, agentId, client);
    if (agent.kind === 'chief') throw conflict('no_rungs', 'Chief has no rungs.');
    if ((await moduleStatus(companyId, 'trust_ladder', client)) !== 'unlocked') {
      throw new HttpError(403, 'locked', 'The Trust Ladder is not open yet.');
    }
    const { rows: [type] } = await client.query(
      'select id from task_type where company_id = $1 and key = $2', [companyId, typeKey]);
    if (!type) throw notFound('That kind of work is not known here.');
    await demoteByOwner(client, { companyId, agentId: agent.id, taskTypeId: type.id, memberId });
  });
  return agentSettings(companyId, agentId);
}
