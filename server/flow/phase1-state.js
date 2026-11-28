// Phase 1 additions to State. Each part of the server contributes its own slice, so no two
// workers edit the same function. Later keys win; `modules` is merged key by key.
import { guideState } from '../guide/state.js';
import { workState } from './work-state.js';
import { trustState } from './trust-state.js';

export async function phase1State(company, session, base) {
  const parts = await Promise.all([
    guideState(company, session, base),
    workState(company, session, base),
    trustState(company, session, base),
  ]);
  const out = {};
  const modules = { ...(base.modules || {}) };
  for (const p of parts) {
    if (!p) continue;
    if (p.modules) Object.assign(modules, p.modules);
    Object.assign(out, { ...p, modules: undefined });
  }
  delete out.modules;
  return { ...out, modules };
}
