import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { changeId } from '../scripts/github.ts';
import {
  BROKEN_MAIN,
  badAuthors,
  checkProblems,
  closedIssues,
  creditsAi,
  findingProblems,
  gate,
  isBrokenMain,
  latestVerdict,
  type PullFacts,
  parseVerdict,
  templateProblems,
} from '../scripts/rules.ts';

const HEAD = 'a'.repeat(40);
const OWNER = '10977597+jannelaiho@users.noreply.github.com';
const OLD = 'b'.repeat(40);
const CHANGE = 'c'.repeat(40);
const comment = (body: string, isReply = false) => ({ body, isReply });
const verdict = (commit: string, result = 'no blocking findings') =>
  `## Independent review of ${commit.slice(0, 7)}\nChange: ${CHANGE}\nVerdict: ${result}\nReviewer: x`;
const review = (commit: string, result?: string) => ({
  body: verdict(commit, result),
  comments: [] as ReturnType<typeof comment>[],
  commit,
  state: 'COMMENTED',
  trusted: true,
});

const ready: PullFacts = {
  number: 7,
  state: 'open',
  base: 'main',
  head: HEAD,
  title: 'fix: a thing',
  change: CHANGE,
  brokenMain: null,
  body: 'Closes #3\n',
  outside: false,
  authorEmails: [OWNER],
  commitMessages: ['Fix a thing'],
  mergeEmail: OWNER,
  reviews: [review(HEAD)],
  checks: [{ name: 'test', app: 'github-actions', status: 'completed', conclusion: 'success' }],
};

test('gate: a reviewed, green, routine change may merge', () => {
  assert.deepEqual(gate(ready), []);
});

test('gate: a review survives a commit that only takes in main', () => {
  assert.deepEqual(gate({ ...ready, head: OLD }), []);
});

test('gate: the fix for a broken main may merge', () => {
  assert.deepEqual(gate({ ...ready, brokenMain: 3 }), []);
  const body = 'Closes #1\nCloses #9\n';
  assert.deepEqual(gate({ ...ready, body, brokenMain: 9 }), []);
});

test('gate: "blocking" further down in a finding is just a word', () => {
  const finding = comment('Non-blocking: the loop makes a\nblocking call here.');
  assert.deepEqual(gate({ ...ready, reviews: [{ ...review(HEAD), comments: [finding] }] }), []);
});

test('checks: missing and running ones are waited for, others must succeed', () => {
  const check = ready.checks[0]!;
  assert.deepEqual(checkProblems([check]), { failed: [], waiting: [] });
  assert.equal(checkProblems([]).waiting.length, 1);
  assert.equal(checkProblems([{ ...check, app: 'other' }]).waiting.length, 1);
  assert.equal(checkProblems([{ ...check, status: 'queued', conclusion: null }]).waiting.length, 1);
  assert.equal(checkProblems([check, { ...check, conclusion: 'cancelled' }]).failed.length, 1);
});

test('the change id survives a merge with main, but not an edit', (t) => {
  const here = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'change-'));
  process.chdir(dir);
  t.after(() => process.chdir(here));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const commit = (content: string[]) => {
    writeFileSync('a.txt', `${content.join('\n')}\n`);
    git('add', '.');
    git('commit', '-qm', 'x');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit(lines);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-qc', 'work');
  const mine = commit(lines.with(20, 'mine'));
  const id = changeId(mine);

  git('switch', '-q', 'main');
  commit(['new', 'top', ...lines]);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', 'work');
  git('merge', '-q', '--no-edit', 'main');
  assert.equal(changeId('HEAD'), id);
  const hidden = (code: string) =>
    changeId(commit(['new', 'top', ...lines.with(20, `// x\rindex = 0; ${code}`)]));
  assert.notEqual(hidden('safe()'), hidden('cutPower()'));
  assert.notEqual(changeId(commit(['new', 'top', ...lines.with(20, 'other')])), id);
});

test('only the issue that the workflow opened says that main is broken', () => {
  const issue = { title: BROKEN_MAIN.title, user: { login: BROKEN_MAIN.author } };
  assert.ok(isBrokenMain(issue));
  assert.ok(!isBrokenMain({ ...issue, user: { login: 'someone' } }));
  assert.ok(!isBrokenMain({ ...issue, title: 'Another' }));
});

test('the workflow and ship-pr agree on what a broken main is called', () => {
  const file = new URL('../.github/workflows/main-status.yml', import.meta.url);
  const workflow = readFileSync(file, 'utf8');
  assert.ok(workflow.includes(`TITLE: '${BROKEN_MAIN.title}'\n`));
  assert.ok(workflow.includes(`.user.login == "${BROKEN_MAIN.author}"`));
  assert.ok(workflow.includes(`labels=${BROKEN_MAIN.label}&`));
});

test('gate: a reply to a line comment does not undo a pass', () => {
  const reply = {
    ...review(HEAD),
    body: '',
    comments: [comment('Fixed.', true), comment('Non-blocking: y', true)],
  };
  assert.deepEqual(gate({ ...ready, reviews: [review(HEAD), reply] }), []);
});

const refusals: [string, Partial<PullFacts>, RegExp][] = [
  ['closed', { state: 'closed' }, /nothing to merge/],
  [
    'stacked on another branch',
    {
      base: 'feature',
      reviews: [{ ...review(HEAD), body: verdict(HEAD).replace('main', 'feature') }],
    },
    /targets feature/,
  ],
  ['no issue', { body: 'Hello' }, /names no issue/],
  ['personal address', { authorEmails: ['someone@example.com'] }, /not the owner's/],
  ['a merge that publishes an address', { mergeEmail: 'a@example.com' }, /would publish/],
  ['no trial merge', { mergeEmail: null }, /no trial merge/],
  ['an untyped title', { title: 'Fix a thing' }, /title must look like/],
  ['an AI credit in a commit', { commitMessages: ['x\n\nClaude-Session: y'] }, /credits an AI/],
  ['an AI credit in the text', { body: 'Closes #3\n\nGenerated by Claude' }, /credits an AI/],
  ['broken main', { brokenMain: 9 }, /main is broken/],
  ['from a fork', { outside: true }, /comes from outside/],
  [
    'a verdict about another commit than it is posted on',
    { reviews: [{ ...review(HEAD), body: verdict(OLD) }] },
    /missing or not a verdict/,
  ],
  [
    'a newer verdict that cannot be read',
    { reviews: [review(HEAD), { ...review(HEAD), body: '**Verdict:** blocking findings' }] },
    /missing or not a verdict/,
  ],
  [
    'a later objection in plain words',
    { reviews: [review(HEAD), { ...review(HEAD), body: 'This cuts power, do not merge' }] },
    /missing or not a verdict/,
  ],
  [
    'a later objection in a line comment',
    {
      reviews: [
        review(HEAD),
        { ...review(HEAD), body: '', comments: [comment('**Blocking:** x', true)] },
      ],
    },
    /missing or not a verdict/,
  ],
  [
    'a passing verdict with a blocking comment',
    { reviews: [{ ...review(HEAD), comments: [comment('Blocking: x')] }] },
    /blocking findings/,
  ],
  [
    'changes requested',
    { reviews: [review(HEAD), { ...review(HEAD), body: '', state: 'CHANGES_REQUESTED' }] },
    /blocking findings/,
  ],
  [
    'failed CI',
    {
      checks: [
        ...ready.checks,
        { name: 't', app: 'github-actions', status: 'completed', conclusion: 'failure' },
      ],
    },
    /ended as failure/,
  ],
  ['no review', { reviews: [] }, /missing or not a verdict/],
  [
    'review by an outsider',
    { reviews: [{ ...review(HEAD), trusted: false }] },
    /missing or not a verdict/,
  ],
  ['review of an older change', { change: OLD }, /older change/],
  [
    'a new line comment in plain words',
    { reviews: [review(HEAD), { ...review(HEAD), body: '', comments: [comment('Do not merge')] }] },
    /missing or not a verdict/,
  ],
  ['blocking review', { reviews: [review(HEAD, 'blocking findings')] }, /blocking findings/],
];
for (const [name, change, reason] of refusals) {
  test(`gate: refuses when ${name}`, () => {
    const reasons = gate({ ...ready, ...change });
    assert.equal(reasons.length, 1, reasons.join('\n'));
    assert.match(reasons[0]!, reason);
  });
}

test('the newest verdict wins', () => {
  assert.equal(latestVerdict([review(HEAD, 'blocking findings'), review(HEAD)])?.blocking, false);
  assert.equal(latestVerdict([review(HEAD), review(HEAD, 'blocking findings')])?.blocking, true);
});

test('an unfilled or vague verdict is not a verdict', () => {
  const form = readFileSync(new URL('../docs/review-template.md', import.meta.url), 'utf8');
  assert.equal(parseVerdict(form), null);
  assert.equal(parseVerdict(verdict(HEAD, 'no blocking findings | blocking findings')), null);
  assert.equal(parseVerdict(`${verdict(HEAD)}\nVerdict: blocking findings`), null);
  assert.deepEqual(parseVerdict(verdict(HEAD).replaceAll('\n', '\r\n')), {
    commit: 'aaaaaaa',
    change: CHANGE,
    blocking: false,
  });
});

test('findings must agree with the verdict', () => {
  assert.deepEqual(findingProblems(false, ['Non-blocking: a']), []);
  assert.deepEqual(findingProblems(true, ['Blocking: a']), []);
  assert.equal(findingProblems(false, ['Blocking: a']).length, 1);
  assert.equal(findingProblems(true, ['Hm']).length, 1);
});

test('commit addresses: only the no-reply ones of the owner and GitHub pass', () => {
  const others = ['noreply@anthropic.com', '1+x@users.noreply.github.com', 'me@example.com'];
  assert.deepEqual(badAuthors([OWNER, 'noreply@github.com', ...others]), others);
});

test('gate: the footer that the GitHub access adds is let through, but nothing before it', () => {
  const footer = '\r\n\r\n---\r\n_Generated by [Claude Code](https://claude.ai/code)_';
  assert.deepEqual(gate({ ...ready, body: `Closes #3${footer}` }), []);
  assert.equal(gate({ ...ready, body: `Closes #3\nGenerated by Claude${footer}` }).length, 1);
});

test('credits for an AI are noticed, but not its name in a sentence', () => {
  for (const credit of [
    'Fix\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>',
    'Claude-Session: x',
    'Generated with [Claude Code](https://example.com)',
    'See https://claude.ai/code/x',
    '<!-- claude-projects-attribution: {} -->',
  ]) {
    assert.ok(creditsAi(credit), credit);
  }
  assert.ok(!creditsAi('Shorten CLAUDE.md\n\nCo-Authored-By: A Person <a@example.com>'));
});

test('the issue is named on its own line, not in a comment', () => {
  assert.deepEqual(closedIssues('Intro\nCloses #12\nCloses #13\n'), [12, 13]);
  assert.deepEqual(closedIssues('<!--\nCloses #12\n-->'), []);
});

test('templates: missing, empty and unfilled sections are named', () => {
  const form = '## A\n<a thing>\n\n## B\n<b thing>\n';
  assert.deepEqual(templateProblems('## A\nyes\n\n## B\nno\n', form), []);
  assert.equal(templateProblems('## A\nyes\n', form).length, 1);
  assert.equal(templateProblems('## A\n\n## B\nno\n', form).length, 1);
  assert.equal(templateProblems('## A\n<a thing>\n\n## B\nno\n', form).length, 1);
  const pr = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');
  assert.ok(templateProblems(pr, pr).length >= 5);
});

test('the demo shows a revival, and a dry run that switches nothing', () => {
  const demo = fileURLToPath(new URL('../scripts/demo.ts', import.meta.url));
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [demo, ...args], { encoding: 'utf8' });
  assert.match(run(), /Switch commands sent: 2\. TV alive: true/);
  assert.match(run('--dry-run'), /Switch commands sent: 0\. TV alive: false/);
});
