// Owner setup, login and logout. There is one owner per company in Phase 0, so login is a
// password only: there is no username to guess.
import { Router } from 'express';
import { tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { createSession, deleteSession, deleteExpiredSessions, clearCookieHeader } from '../auth/sessions.js';
import { makeLoginLimiter, requireSession } from '../auth/middleware.js';
import { getCompany, getAgents, getOwner, ensureThread } from '../flow/company.js';
import { parseSetupCompany, applyCompanySetup } from '../flow/company-setup.js';
import { HttpError, bodyObject, str, conflict } from './http.js';

const PASSWORD_MAX = 200;

export function authRouter() {
  const router = Router();
  // One limiter per app instance, so each test app (and each server run) starts clean.
  const loginLimiter = makeLoginLimiter({ max: 5, windowMs: 60_000 });

  router.post('/setup', async (req, res) => {
    const body = bodyObject(req);
    const name = str(body, 'name', { max: 60, singleLine: true });
    const password = str(body, 'password', { min: 8, max: PASSWORD_MAX, trim: false });
    // Checked before anything is written: the folder check reads the disk, and a bad folder
    // must not leave an owner behind with a half set up company.
    const setup = parseSetupCompany(body.company);
    const company = await getCompany();
    if (await getOwner(company.id)) throw conflict('already_set_up', 'This Nightshift already has an owner.');
    const { chief } = await getAgents(company.id);
    // Hash outside the transaction: scrypt is deliberately slow and should not hold a lock.
    const hash = await hashPassword(password);

    let cookie;
    try {
      cookie = await tx(async (client) => {
        // Serialize concurrent setups; the unique owner index is the backstop.
        await client.query('select id from company where id = $1 for update', [company.id]);
        if (await getOwner(company.id, client)) throw conflict('already_set_up', 'This Nightshift already has an owner.');
        const { rows: [member] } = await client.query(
          `insert into member (company_id, name, role, password_hash) values ($1, $2, 'owner', $3) returning id`,
          [company.id, name, hash]);
        await ensureThread(client, { companyId: company.id, ownerId: member.id, chiefId: chief.id });
        const who = { company_id: company.id, actor_type: 'member', actor_id: member.id, subject_type: 'member', subject_id: member.id };
        await logEvent({ ...who, kind: 'owner.created', details: {} }, client);
        await applyCompanySetup(client, { companyId: company.id, memberId: member.id, setup });
        const setCookie = await createSession({ company_id: company.id, member_id: member.id }, client);
        await logEvent({ ...who, kind: 'session.login', details: {} }, client);
        return setCookie;
      });
    } catch (err) {
      if (err.code === '23505') throw conflict('already_set_up', 'This Nightshift already has an owner.');
      throw err;
    }
    res.set('Set-Cookie', cookie).status(201).json({ ok: true });
  });

  router.post('/login', loginLimiter, async (req, res) => {
    const body = bodyObject(req);
    const password = str(body, 'password', { max: PASSWORD_MAX, trim: false });
    const company = await getCompany();
    const owner = await getOwner(company.id);
    if (!owner) throw conflict('setup_needed', 'Create the owner login first.');
    if (!(await verifyPassword(password, owner.password_hash))) {
      throw new HttpError(401, 'bad_password', 'That password is not right.');
    }
    await deleteExpiredSessions();
    const cookie = await tx(async (client) => {
      const setCookie = await createSession({ company_id: company.id, member_id: owner.id }, client);
      await logEvent({
        company_id: company.id, actor_type: 'member', actor_id: owner.id,
        kind: 'session.login', subject_type: 'member', subject_id: owner.id, details: {},
      }, client);
      return setCookie;
    });
    res.set('Set-Cookie', cookie).json({ ok: true });
  });

  router.post('/logout', requireSession, async (req, res) => {
    const s = req.session;
    await tx(async (client) => {
      await deleteSession(s.id, client);
      await logEvent({
        company_id: s.company_id, actor_type: 'member', actor_id: s.member_id,
        kind: 'session.logout', subject_type: 'member', subject_id: s.member_id, details: {},
      }, client);
    });
    res.set('Set-Cookie', clearCookieHeader()).json({ ok: true });
  });

  return router;
}
