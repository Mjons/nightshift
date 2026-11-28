// Red lines are edited as plain text, one per line (CONTRACTS.md C.1: each 1 to 200 characters, at most 10).

// The generic lines a new company starts with. Same as `company_defaults.red_lines` in
// config/nightshift.config.json; State carries no defaults before setup, so they live here too.
export const DEFAULT_RED_LINES = [
  'No agent sends, posts or publishes anything.',
  'No agent contacts anyone.',
  'No agent pays, buys or deletes anything.',
];

export const KID_RED_LINES = ['Never contact a parent or a player.', "No child's personal details in drafts."];

export const MAX_RED_LINES = 10;
export const MAX_RED_LINE_CHARS = 200;

export function linesOf(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

// Returns a plain sentence when the lines will not pass, else ''.
export function redLinesProblem(lines) {
  if (!lines.length) return 'Keep at least one red line.';
  if (lines.length > MAX_RED_LINES) return `Keep it to ${MAX_RED_LINES} red lines or fewer.`;
  const long = lines.findIndex((l) => l.length > MAX_RED_LINE_CHARS);
  if (long >= 0) return `Line ${long + 1} is too long. Keep each red line under ${MAX_RED_LINE_CHARS} characters.`;
  return '';
}

export function hasKidLines(lines) {
  const have = new Set(lines.map((l) => l.toLowerCase()));
  return KID_RED_LINES.every((l) => have.has(l.toLowerCase()));
}

// Appends whichever kid lines are missing, once.
export function withKidLines(text) {
  const lines = linesOf(text);
  const have = new Set(lines.map((l) => l.toLowerCase()));
  const add = KID_RED_LINES.filter((l) => !have.has(l.toLowerCase()));
  return [...lines, ...add].join('\n');
}
