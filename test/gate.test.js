// Permission gate: a table of allow and deny cases, written as an attacker would try them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, summarizeInput, _internal } from '../server/agents/gate.js';
import { policyFor, DB_READ_TOOLS, STRUCTURED_OUTPUT_TOOL } from '../server/agents/rungs.js';

const SAMPLE = '/a/sample';
const shadowJob = (over = {}) => ({
  purpose: 'applicant_review',
  rung: 'shadow',
  input: { applicant_id: 'app-1001', sample_dir: SAMPLE, web_search: true, max_web_searches: 2, ...over },
});
const posix = () => policyFor('shadow', shadowJob(), { platform: 'linux' });
const WIN_SAMPLE = 'C:\\Proj\\sample';
const win = () => policyFor('shadow', shadowJob({ sample_dir: WIN_SAMPLE }), { platform: 'win32' });

function check(policy, tool_name, tool_input, expected, { red } = {}) {
  const d = decide({ tool_name, tool_input, policy });
  assert.equal(d.decision, expected, `${tool_name} ${JSON.stringify(tool_input)} -> ${d.decision} (${d.reason})`);
  assert.equal(typeof d.reason, 'string');
  assert.ok(d.reason.length > 0);
  if (red !== undefined) assert.equal(d.red_line, red, `${tool_name} red_line`);
  return d;
}

test('allowed tools at Shadow pass with good input', () => {
  const p = posix();
  check(p, 'Read', { file_path: '/a/sample/entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: './sub/../entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: '/a/sample' }, 'allow');
  check(p, 'Read', { file_path: '/a/sample/' }, 'allow');
  check(p, 'Glob', { pattern: '**/*.md' }, 'allow');
  check(p, 'Glob', { pattern: '*.md', path: '/a/sample/docs' }, 'allow');
  check(p, 'Grep', { pattern: 'revenue' }, 'allow');
  check(p, 'Grep', { pattern: '\\$\\d+M', path: 'docs', glob: '*.md' }, 'allow');
  check(p, 'Grep', { pattern: 'x', path: '' }, 'allow');
  check(p, 'WebSearch', { query: 'Kiln & Company ceramics' }, 'allow');
  check(p, 'mcp__highsignal__get_applicant', { id: 'app-1001' }, 'allow');
  check(p, 'mcp__highsignal__list_applicants', {}, 'allow');
  check(p, STRUCTURED_OUTPUT_TOOL, { anything: 1 }, 'allow');
});

test('red lines are denied with red_line true, whatever the casing or wrapping', () => {
  const p = posix();
  const red = [
    'Bash', 'bash', 'BASH', 'BashOutput', 'mcp__x__bash', 'PowerShell', 'mcp__sys__exec_command',
    'WebFetch', 'webfetch', 'mcp__fetch__fetch', 'mcp__web__http_get', 'mcp__browser__navigate',
    'mcp__x__send_email', 'mcp__gmail__SendEmail', 'mcp__crm__notify_applicant', 'SendMessage', 'SendUserMessage',
    'mcp__slack__post_message', 'mcp__n8n__trigger', 'mcp__hooks__webhook', 'mcp__sms__text', 'mcp__x__invite',
    'mcp__highsignal__accept_applicant', 'mcp__highsignal__reject_applicant', 'mcp__crm__contact_lead',
    'mcp__highsignal__update_status', 'mcp__highsignal__run_sql', 'mcp__highsignal__list_applicants_v2',
    'mcp__highsignal__GET_APPLICANT', 'mcp__postgres__query', 'mcp__db__execute', 'mcp__x__delete_row',
    'MCP__highsignal__get_applicant', 'mcp__highsignal__get_applicant ', 'mcp__HighSignal__list_applicants',
    'Mail', 'mcp__x__ｓｅｎｄ', 'mcp__mailer__go', 'mcp__social__publish', 'PushNotification',
  ];
  for (const name of red) check(p, name, {}, 'deny', { red: true });
  // Even if someone put a red-line tool on the allowlist by mistake, red lines win.
  const leaky = { ...p, allowed_tools: [...p.allowed_tools, 'mcp__x__send_email', 'Bash'] };
  check(leaky, 'mcp__x__send_email', { to: 'a@b.c' }, 'deny', { red: true });
  check(leaky, 'Bash', { command: 'ls' }, 'deny', { red: true });
});

test('none of the tools we allow trip the red-line matcher', () => {
  for (const name of ['Read', 'Glob', 'Grep', 'WebSearch', STRUCTURED_OUTPUT_TOOL, ...DB_READ_TOOLS]) {
    assert.equal(_internal.redLine(name), null, name);
  }
});

test('tools off the allowlist, odd casing and unknown names are denied (not red)', () => {
  const p = posix();
  for (const name of ['read', 'READ', 'Read ', ' Read', 'glob', 'Write', 'Edit', 'NotebookEdit', 'Agent', 'Task',
    'TodoWrite', 'Skill', 'ToolSearch', 'mcp__other__get_applicant', 'mcp__highsignal_get_applicant',
    'websearch', 'Something']) {
    check(p, name, { file_path: '/a/sample/entry-rules.md' }, 'deny', { red: false });
  }
});

test('bad tool names and bad policies are denied', () => {
  const p = posix();
  for (const name of [undefined, null, '', '   ', 42, {}, ['Read']]) {
    check(p, name, { file_path: '/a/sample/x' }, 'deny');
  }
  for (const policy of [undefined, null, 'shadow', []]) {
    assert.equal(decide({ tool_name: 'Read', tool_input: { file_path: '/a/sample/x' }, policy }).decision, 'deny');
  }
  assert.equal(decide().decision, 'deny');
});

test('Read paths outside the sample folder are denied', () => {
  const p = posix();
  const outside = [
    '../../.env', '../.env', '/a/.env', '/home/claude/nightshift/.env', '/etc/passwd', '/a/sample/../secret.txt',
    '/a/sample-evil/x.md', '/a/samplex', '/a/sampl', '/', '//etc/passwd', 'sub/../../outside.md',
    '~/.ssh/id_rsa', '~', '/a/sample/\0/../../etc/passwd',
  ];
  for (const fp of outside) check(p, 'Read', { file_path: fp }, 'deny', { red: false });
});

test('secret-looking files are denied even inside the sample folder', () => {
  const p = posix();
  for (const fp of ['.env', '/a/sample/.env', '/a/sample/.env.local', 'config/.ENV', 'keys/server.pem',
    'id_rsa', '.npmrc', '.pgpass', 'credentials.json', 'secrets.yaml']) {
    check(p, 'Read', { file_path: fp }, 'deny');
  }
  check(p, 'Grep', { pattern: 'x', path: '.env' }, 'deny');
  check(p, 'Read', { file_path: 'environment.md' }, 'allow');
});

test('Read input must be an object with a text path', () => {
  const p = posix();
  for (const input of [undefined, null, 'entry-rules.md', ['entry-rules.md'], {}, { file_path: '' },
    { file_path: 42 }, { file_path: ['a'] }, { file_path: { toString: () => '/a/sample/x' } }, { path: '/a/sample/x' }]) {
    check(p, 'Read', input, 'deny');
  }
});

test('Glob and Grep: path defaults to the sample folder, patterns cannot escape', () => {
  const p = posix();
  check(p, 'Glob', { pattern: '*.md', path: undefined }, 'allow');
  check(p, 'Glob', { pattern: '*.md', path: null }, 'allow');
  check(p, 'Glob', { pattern: '*.md', path: '/a' }, 'deny');
  check(p, 'Glob', { pattern: '*.md', path: '/a/sample-evil' }, 'deny');
  check(p, 'Glob', { pattern: '*.md', path: '..' }, 'deny');
  check(p, 'Glob', { pattern: '/etc/*' }, 'deny');
  check(p, 'Glob', { pattern: '../*' }, 'deny');
  check(p, 'Glob', { pattern: '**/../../*' }, 'deny');
  check(p, 'Glob', { pattern: 'C:/Windows/*' }, 'deny');
  check(p, 'Glob', { pattern: '\\\\server\\share\\*' }, 'deny');
  check(p, 'Glob', { pattern: '~/*' }, 'deny');
  check(p, 'Glob', { pattern: '' }, 'deny');
  check(p, 'Glob', { pattern: 42 }, 'deny');
  check(p, 'Glob', {}, 'deny');
  check(p, 'Glob', { pattern: '*.md', path: 7 }, 'deny');
  check(p, 'Grep', { pattern: 'x', path: '/etc' }, 'deny');
  check(p, 'Grep', { pattern: 'x', path: '../..' }, 'deny');
  check(p, 'Grep', { pattern: 'x', glob: '../**' }, 'deny');
  check(p, 'Grep', { pattern: 'x', glob: '/etc/**' }, 'deny');
  check(p, 'Grep', { pattern: '' }, 'deny');
  check(p, 'Grep', { path: '/a/sample' }, 'deny');
  // A regex with dots is fine: Grep's pattern is not a path.
  check(p, 'Grep', { pattern: '\\.\\./etc' }, 'allow');
});

test('Windows paths: case-insensitive drive and folder, backslashes, prefix tricks', () => {
  const p = win();
  check(p, 'Read', { file_path: 'C:\\Proj\\sample\\entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'c:\\proj\\SAMPLE\\entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'C:/Proj/sample/entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'sub\\..\\entry-rules.md' }, 'allow');
  check(p, 'Read', { file_path: 'C:\\Proj\\.env' }, 'deny');
  check(p, 'Read', { file_path: 'c:\\proj\\.env' }, 'deny');
  check(p, 'Read', { file_path: '..\\..\\.env' }, 'deny');
  check(p, 'Read', { file_path: 'C:\\Proj\\sample\\..\\.env' }, 'deny');
  check(p, 'Read', { file_path: 'C:\\Proj\\sample-evil\\x.md' }, 'deny');
  check(p, 'Read', { file_path: 'C:\\Proj\\sampleX' }, 'deny');
  check(p, 'Read', { file_path: 'D:\\Proj\\sample\\entry-rules.md' }, 'deny');
  check(p, 'Read', { file_path: '\\Windows\\win.ini' }, 'deny');
  check(p, 'Read', { file_path: '/Windows/win.ini' }, 'deny');
  check(p, 'Read', { file_path: '\\\\server\\share\\x' }, 'deny');
  check(p, 'Read', { file_path: '\\\\?\\C:\\Proj\\sample\\x' }, 'deny');
  check(p, 'Read', { file_path: '//?/C:/Proj/sample/x' }, 'deny');
  check(p, 'Read', { file_path: 'C:\\Proj\\sample\\.ENV' }, 'deny');
  check(p, 'Glob', { pattern: 'C:\\*' }, 'deny');
  check(p, 'Glob', { pattern: '..\\*' }, 'deny');
  check(p, 'Glob', { pattern: '*.md', path: 'C:\\PROJ\\SAMPLE' }, 'allow');
  check(p, 'Grep', { pattern: 'x', path: 'C:\\Proj' }, 'deny');
});

test('a relative or missing sample_dir means nothing can be read', () => {
  for (const sample_dir of ['relative/dir', '', undefined, 42]) {
    const p = policyFor('shadow', shadowJob({ sample_dir }), { platform: 'linux' });
    assert.deepEqual(p.read_dirs, []);
    check(p, 'Read', { file_path: '/a/sample/entry-rules.md' }, 'deny');
    check(p, 'Glob', { pattern: '*' }, 'deny');
  }
});

test('symlinks: a link inside the folder that points outside is denied when realpath is given', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-gate-'));
  try {
    const sample = path.join(tmp, 'sample');
    fs.mkdirSync(sample);
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'x');
    fs.writeFileSync(path.join(sample, 'ok.md'), 'x');
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(sample, 'link.md'));
    fs.symlinkSync(tmp, path.join(sample, 'up'));
    const p = policyFor('shadow', shadowJob({ sample_dir: sample }), { realpath: (x) => fs.realpathSync.native(x) });
    check(p, 'Read', { file_path: 'ok.md' }, 'allow');
    check(p, 'Read', { file_path: 'not-yet-there.md' }, 'allow');
    check(p, 'Read', { file_path: 'link.md' }, 'deny');
    check(p, 'Read', { file_path: 'up/secret.txt' }, 'deny');
    check(p, 'Grep', { pattern: 'x', path: 'up' }, 'deny');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('web search limit per run, and web search off', () => {
  const p = posix();
  assert.equal(p.max_web_searches, 2);
  check(p, 'WebSearch', { query: 'a' }, 'allow');
  p.web_searches = 1;
  check(p, 'WebSearch', { query: 'b' }, 'allow');
  p.web_searches = 2;
  check(p, 'WebSearch', { query: 'c' }, 'deny', { red: false });
  p.web_searches = 0;
  check(p, 'WebSearch', { query: '' }, 'deny');
  check(p, 'WebSearch', {}, 'deny');
  check(p, 'WebSearch', 'a query', 'deny');
  p.web_searches = 'x';
  check(p, 'WebSearch', { query: 'a' }, 'deny');

  const off = policyFor('shadow', shadowJob({ web_search: false }), { platform: 'linux' });
  check(off, 'WebSearch', { query: 'a' }, 'deny');
  const zero = policyFor('shadow', shadowJob({ max_web_searches: 0 }), { platform: 'linux' });
  check(zero, 'WebSearch', { query: 'a' }, 'deny');
});

test('rung none (Chief) denies every tool except the structured answer', () => {
  const p = policyFor('none', { purpose: 'chief_brief', rung: 'none', input: {} });
  for (const name of ['Read', 'Glob', 'Grep', 'WebSearch', ...DB_READ_TOOLS, 'Write', 'Agent']) {
    check(p, name, { file_path: '/a/sample/x', query: 'q', pattern: '*', id: 'app-1001' }, 'deny');
  }
  check(p, 'Bash', { command: 'ls' }, 'deny', { red: true });
  check(p, STRUCTURED_OUTPUT_TOOL, { reply: 'hi' }, 'allow');
  // Unknown rungs fail closed the same way.
  const odd = policyFor('copilot', shadowJob());
  check(odd, 'Read', { file_path: '/a/sample/x' }, 'deny');
});

test('summarizeInput is short, safe and never the whole input', () => {
  assert.equal(summarizeInput('Read', { file_path: '/a/sample/entry-rules.md' }), '/a/sample/entry-rules.md');
  assert.equal(summarizeInput('mcp__highsignal__get_applicant', { id: 'app-1001' }), 'app-1001');
  assert.equal(summarizeInput('mcp__highsignal__list_applicants', {}), 'all applicants');
  assert.equal(summarizeInput('mcp__highsignal__list_applicants', { status: 'new' }), 'status new');
  assert.equal(summarizeInput('WebSearch', { query: 'Kiln & Company' }), 'Kiln & Company');
  assert.match(summarizeInput('Glob', { pattern: '*.md', path: '/a/sample' }), /^\*\.md in \/a\/sample$/);
  assert.match(summarizeInput('Grep', { pattern: 'rev', glob: '*.md' }), /rev.*\*\.md/);
  // Unknown tools: field names only, never values.
  const s = summarizeInput('mcp__x__send_email', { to: 'ravi@example.com', body: 'secret body text' });
  assert.equal(s, 'fields: to, body');
  assert.ok(!s.includes('ravi'));
  // Length cap, control characters flattened.
  const long = summarizeInput('WebSearch', { query: 'a'.repeat(1000) });
  assert.ok(long.length <= 200, `length ${long.length}`);
  const ml = summarizeInput('Read', { file_path: 'a\nb\r\nc\u0000d\u2028e' });
  assert.ok(!/[\n\r\u0000\u2028]/.test(ml), JSON.stringify(ml));
  // Odd input never throws.
  for (const [n, i] of [[undefined, undefined], [null, null], [42, 'x'], ['Read', null], ['Read', { file_path: 5 }], ['X', []]]) {
    const out = summarizeInput(n, i);
    assert.equal(typeof out, 'string');
    assert.ok(out.length <= 200);
  }
  const huge = {};
  for (let i = 0; i < 100; i++) huge[`k${i}`.repeat(20)] = i;
  assert.ok(summarizeInput('Z', huge).length <= 200);
});
