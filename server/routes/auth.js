// Owner setup, login and logout. There is one owner login (owner_account) for every company on
// this Nightshift, so login is a password only: there is no username to guess. The session opens
// on a company: the last one used, else the oldest active one (M.1).
import { Router } from 'express';
import { tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { createSession, deleteSession, deleteExpiredSessions, clearCookieHeader } from '../auth/sessions.js';
import { makeLoginLimiter, requireSession } from '../auth/middleware.js';
import { seededCompany, getAccount, getAgents, getOwner, ensureThread, openingCompany } from '../flow/company.js';
import { parseSetupCompany, applyCompanySetup } from '../flow/company-setup.js';
import { HttpError, bodyObject, str, conflict } from './http.js';

const PASSWORD_MAX = 200;
const ALREADY = 'This Nightshift already has an owner.';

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
    if (await getAccount()) throw conflict('already_set_up', ALREADY);
    // First run: the company row the first migration seeded.
    const company = await seededCompany();
    if (await getOwner(company.id)) throw conflict('already_set_up', ALREADY);
    const { chief } = await getAgents(company.id);
    // Hash outside the transaction: scrypt is deliberately slow and should not hold a lock.
    const hash = await hashPassword(password);

    let cookie;
    try {
      cookie = await tx(async (client) => {
        // Serialize concurrent setups; the unique owner and account indexes are the backstop.
        await client.query('select id from company where id = $1 for update', [company.id]);
        if (await getAccount(client)) throw conflict('already_set_up', ALREADY);
        if (await getOwner(company.id, client)) throw conflict('already_set_up', ALREADY);
        const { rows: [account] } = await client.query(
          `insert into owner_account (name, password_hash, last_company_id) values ($1, $2, $3) returning id`,
          [name, hash, company.id]);
        const { rows: [member] } = await client.query(
          `insert into member (company_id, name, role, password_hash, account_id) values ($1, $2, 'owner', $3, $4) returning id`,
          [company.id, name, hash, account.id]);
        await ensureThread(client, { companyId: company.id, ownerId: member.id, chiefId: chief.id });
        const who = { company_id: company.id, actor_type: 'member', actor_id: member.id, subject_type: 'member', subject_id: member.id };
        await logEvent({ ...who, kind: 'owner.created', details: {} }, client);
        await applyCompanySetup(client, { companyId: company.id, memberId: member.id, setup });
        const setCookie = await createSession({ company_id: company.id, member_id: member.id, account_id: account.id }, client);
        await logEvent({ ...who, kind: 'session.login', details: {} }, client);
        return setCookie;
      });
    } catch (err) {
      if (err.code === '23505') throw conflict('already_set_up', ALREADY);
      throw err;
    }
    res.set('Set-Cookie', cookie).status(201).json({ ok: true });
  });

  router.post('/login', loginLimiter, async (req, res) => {
    const body = bodyObject(req);
    const password = str(body, 'password', { max: PASSWORD_MAX, trim: false });
    const account = await getAccount();
    if (!account) throw conflict('setup_needed', 'Create the owner login first.');
    if (!(await verifyPassword(password, account.password_hash))) {
      throw new HttpError(401, 'bad_password', 'That password is not right.');
    }
    const opening = await openingCompany(account.id);
    if (!opening) throw conflict('no_company', 'There is no active company to open.');
    await deleteExpiredSessions();
    const cookie = await tx(async (client) => {
      const setCookie = await createSession(
        { company_id: opening.id, member_id: opening.owner_member_id, account_id: account.id }, client);
      await client.query('update owner_account set last_company_id = $2 where id = $1', [account.id, opening.id]);
      await logEvent({
        company_id: opening.id, actor_type: 'member', actor_id: opening.owner_member_id,
        kind: 'session.login', subject_type: 'member', subject_id: opening.owner_member_id, details: {},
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
