// Errors and input checks shared by every route. Messages here go to the browser, so they are
// plain words and never contain internals.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message) => new HttpError(400, 'bad_request', message);
export const conflict = (code, message) => new HttpError(409, code, message);
export const notFound = (message = 'Not found.') => new HttpError(404, 'not_found', message);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Route ids that are not uuids cannot exist; answering 404 also keeps Postgres from erroring. */
export function uuidParam(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw notFound();
  return value.toLowerCase();
}

export function bodyObject(req) {
  const b = req.body;
  if (b === undefined) return {};
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.');
  return b;
}

// Control characters other than tab and newlines have no business in typed text.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Reads one string field. `trim` is on by default; lengths are counted after trimming.
 * `singleLine` refuses newlines (names).
 */
export function str(body, key, { min = 1, max, required = true, trim = true, singleLine = false } = {}) {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    if (required) throw badRequest(`${key} is required.`);
    return undefined;
  }
  if (typeof raw !== 'string') throw badRequest(`${key} must be text.`);
  const value = trim ? raw.trim() : raw;
  if (value.length < min) throw badRequest(min <= 1 ? `${key} cannot be empty.` : `${key} needs at least ${min} characters.`);
  if (max !== undefined && value.length > max) throw badRequest(`${key} can be at most ${max} characters.`);
  if (CONTROL.test(value) || (singleLine && /[\r\n]/.test(value))) throw badRequest(`${key} has characters that are not allowed.`);
  return value;
}
