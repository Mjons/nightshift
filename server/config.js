// Non-secret settings: spend caps, models, limits. Edit config/nightshift.config.json, not code.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './env.js';

const file = path.join(ROOT, 'config', 'nightshift.config.json');
export const config = JSON.parse(fs.readFileSync(file, 'utf8'));

export function agentConfig(playbook) {
  return config.agents[playbook] || {};
}
