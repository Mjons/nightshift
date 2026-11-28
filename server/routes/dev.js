// The dev clock: lets the reviewer walk a week in minutes. It exists only when
// NIGHTSHIFT_DEV_CLOCK=1. Otherwise every request here falls through to the normal "No such
// endpoint" 404, so a normal install shows no sign of it.
import express from 'express';
import { now, offset, advance, dayKey, devClockEnabled } from '../clock.js';
import { getCompanyById } from '../flow/company.js';
import { tickNow } from '../guide/ticker.js';
import { safeZone } from '../guide/engine.js';
import { badRequest, bodyObject } from './http.js';

const HOUR_MS = 3_600_000;

async function clockBody(companyId) {
  const company = await getCompanyById(companyId);
  return { now: now().toISOString(), offset_ms: offset(), day: dayKey(safeZone(company?.timezone)) };
}

export function devRouter() {
  const router = express.Router();
  // Checked per request (not when the app is built) so the switch is read the same way the
  // clock reads it; off means the route is simply not there.
  const enabled = (req, res, next) => (devClockEnabled() ? next() : next('route'));

  router.get('/dev/clock', enabled, async (req, res) => {
    res.json(await clockBody(req.session.company_id));
  });

  router.post('/dev/clock', enabled, async (req, res) => {
    const hours = bodyObject(req).hours;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0.25 || hours > 240) {
      throw badRequest('hours must be a number from 0.25 to 240.');
    }
    advance(hours * HOUR_MS);
    // Run the day's jobs and the guide before answering, so the page refetches into the new day.
    await tickNow();
    res.json(await clockBody(req.session.company_id));
  });

  return router;
}
