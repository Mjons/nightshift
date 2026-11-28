// What accepting (or tweaking) an offer does, per module. The guide engine decides WHEN to offer;
// these handlers, owned by the parts of the server that own the data, decide WHAT happens.
// Each handler runs inside the engine's transaction: (client, { company, offer, tweak, memberId }).
import { onLoadMapUnlocked } from '../flow/loadmap.js';
import { createSpecialist } from '../flow/roster.js';
import { promote } from '../flow/trust.js';
import { grantFromOffer } from '../flow/keyring.js';

export const EFFECTS = Object.freeze({
  load_map: { accept: onLoadMapUnlocked, tweak_fields: [] },
  // Naming the specialist is the point of the offer, so the name is required.
  roster: {
    accept: createSpecialist,
    requires_tweak: true,
    tweak_fields: [{ key: 'name', label: 'Name your specialist', type: 'text', required: true, max: 24 }],
  },
  trust_ladder: { accept: promote, tweak_fields: [] },
  keyring: {
    accept: grantFromOffer,
    tweak_fields: [{ key: 'days', label: 'Days', type: 'int', min: 1, max: 30 }],
  },
  scoreboard: { accept: null, tweak_fields: [] },
});
