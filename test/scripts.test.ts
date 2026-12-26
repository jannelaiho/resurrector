import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  badAuthors,
  closedIssue,
  findingProblems,
  gate,
  latestVerdict,
  type PullFacts,
  parseVerdict,
  templateProblems,
} from '../scripts/rules.ts';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const verdict = (commit: string, result = 'no blocking findings') =>
  `## Independent review of ${commit.slice(0, 7)}\nBase: main\nVerdict: ${result}\nReviewer: x`;
const review = (commit: string, result?: string) => ({
  body: verdict(commit, result),
  comments: [] as string[],
  commit,
  state: 'COMMENTED',
  trusted: true,
});

const ready: PullFacts = {
  number: 7,
  state: 'open',
  base: 'main',
  head: HEAD,
  body: 'Closes #3\n',
  outside: false,
  authorEmails: ['noreply@anthropic.com'],
  mergeEmail: '1+x@users.noreply.github.com',
  behindBy: 0,
  reviews: [review(HEAD)],
  checks: [{ name: 'test', app: 'github-actions', status: 'completed', conclusion: 'success' }],
};

test('gate: a reviewed, green, routine change may merge', () => {
  assert.deepEqual(gate(ready), []);
});

test('gate: a reply to a line comment does not undo a pass', () => {
  const reply = { ...review(HEAD), body: '', comments: ['Fixed.', 'Non-blocking: y'] };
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
  ['personal address', { authorEmails: ['someone@example.com'] }, /personal/],
  ['a merge that publishes an address', { mergeEmail: 'a@example.com' }, /would publish/],
  ['no trial merge', { mergeEmail: null }, /no trial merge/],
  ['behind main', { behindBy: 1 }, /behind main/],
  ['no CI', { checks: [] }, /has not run/],
  ['only another app', { checks: [{ ...ready.checks[0]!, app: 'other' }] }, /has not run/],
  ['from a fork', { outside: true }, /comes from outside/],
  [
    'reviewed against another base',
    { reviews: [{ ...review(HEAD), body: verdict(HEAD).replace('main', 'feature') }] },
    /compared it with feature/,
  ],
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
      reviews: [review(HEAD), { ...review(HEAD), body: '', comments: ['**Blocking:** x'] }],
    },
    /missing or not a verdict/,
  ],
  [
    'a passing verdict with a blocking comment',
    { reviews: [{ ...review(HEAD), comments: ['Blocking: x'] }] },
    /blocking findings/,
  ],
  [
    'changes requested',
    { reviews: [review(HEAD), { ...review(HEAD), body: '', state: 'CHANGES_REQUESTED' }] },
    /blocking findings/,
  ],
  [
    'running CI',
    { checks: [{ name: 't', app: 'github-actions', status: 'in_progress', conclusion: null }] },
    /still running/,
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
  ['review of an older commit', { reviews: [review(OLD)] }, /older commit/],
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
    base: 'main',
    blocking: false,
  });
});

test('findings must agree with the verdict', () => {
  assert.deepEqual(findingProblems(false, ['Non-blocking: a']), []);
  assert.deepEqual(findingProblems(true, ['Blocking: a']), []);
  assert.equal(findingProblems(false, ['Blocking: a']).length, 1);
  assert.equal(findingProblems(true, ['Hm']).length, 1);
});

test('commit addresses: only noreply ones pass', () => {
  assert.deepEqual(
    badAuthors(['noreply@anthropic.com', '1+x@users.noreply.github.com', 'me@example.com']),
    ['me@example.com'],
  );
});

test('the issue is named on its own line, not in a comment', () => {
  assert.equal(closedIssue('Intro\nCloses #12\n'), 12);
  assert.equal(closedIssue('<!--\nCloses #12\n-->'), null);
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
