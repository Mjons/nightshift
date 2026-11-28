// Builds { systemPrompt, prompt } for a job. Chief's words live in server/chief/prompts.js,
// the worker's standing instructions in playbooks/<playbook>.md (the owner can read that file).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chiefSystemPrompt, chiefBriefPrompt, chiefChatPrompt } from '../chief/prompts.js';

const PLAYBOOK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'playbooks');

function clip(v, max = 1000) {
  const s = typeof v === 'string' ? v : v == null ? '' : String(v);
  return s.length > max ? s.slice(0, max) + ' [cut]' : s;
}

/** Load a playbook by name. The name is checked so it can never point outside playbooks/. */
export function loadPlaybook(name = 'applicant-review') {
  const safe = typeof name === 'string' && /^[a-z0-9-]{1,60}$/.test(name) ? name : 'applicant-review';
  return fs.readFileSync(path.join(PLAYBOOK_DIR, `${safe}.md`), 'utf8');
}

export function applicantReviewPrompt(input = {}) {
  const b = input.brief || {};
  const searches = input.web_search === true && Number.isInteger(input.max_web_searches) && input.max_web_searches > 0
    ? `Web search is on. You may run at most ${input.max_web_searches} searches.`
    : 'Web search is off for this run. Do not try to search.';
  return `Prepare the review page for applicant id: ${clip(input.applicant_id, 100)}
(${clip(input.applicant_label, 120)})

Your working folder is the High Signal project folder. entry-rules.md is in it.
${searches}

The brief the owner confirmed:
- Goal: ${clip(b.goal)}
- Done looks like: ${clip(b.done_looks_like)}
- Limits: ${clip(b.limits)}
- Check-in: ${clip(b.check_in)}

Follow your playbook. Finish with the page in the required format.`;
}

/** @returns {{ systemPrompt: string, prompt: string }} */
export function buildPrompts(job) {
  const input = job.input || {};
  switch (job.purpose) {
    case 'chief_brief':
      return { systemPrompt: chiefSystemPrompt('chief_brief', input), prompt: chiefBriefPrompt(input) };
    case 'chief_chat':
      return { systemPrompt: chiefSystemPrompt('chief_chat', input), prompt: chiefChatPrompt(input) };
    case 'applicant_review':
      return { systemPrompt: loadPlaybook(job.agent?.playbook), prompt: applicantReviewPrompt(input) };
    default:
      throw new Error(`Unknown purpose ${String(job.purpose)}`);
  }
}
