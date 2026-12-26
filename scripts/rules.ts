// The project's workflow rules as pure functions. No network, no git: see github.ts for those.

export const TYPES = ['bug', 'enhancement', 'chore'];
export const PRIORITIES = ['P1', 'P2', 'P3'];

/** Commits are public forever once pushed, so personal addresses are refused. */
export function badAuthors(emails: string[]): string[] {
  const ok = (e: string) =>
    e === 'noreply@anthropic.com' ||
    e === 'noreply@github.com' ||
    e.endsWith('@users.noreply.github.com');
  return [...new Set(emails)].filter((e) => !ok(e));
}

const stripComments = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '');

export function closedIssue(body: string): number | null {
  const match = /^Closes #(\d+)\s*$/m.exec(stripComments(body));
  return match ? Number(match[1]) : null;
}

/** What is missing from a text that should follow a template. */
export function templateProblems(text: string, template: string): string[] {
  const problems: string[] = [];
  const clean = stripComments(text);
  const lines = clean.split('\n').map((l) => l.trim());
  const headings = stripComments(template)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('## '));
  for (const heading of headings) {
    const at = lines.indexOf(heading);
    if (at === -1) {
      problems.push(`the section "${heading}" is missing`);
      continue;
    }
    const next = lines.findIndex((l, i) => i > at && l.startsWith('## '));
    const content = lines.slice(at + 1, next === -1 ? undefined : next).join('');
    if (content === '') problems.push(`the section "${heading}" is empty`);
  }
  for (const [placeholder] of stripComments(template).matchAll(/<[^>\n]+>/g)) {
    if (clean.includes(placeholder))
      problems.push(`the placeholder ${placeholder} is not filled in`);
  }
  return problems;
}

export interface Verdict {
  commit: string;
  blocking: boolean;
}

export function parseVerdict(body: string): Verdict | null {
  const text = body.replaceAll('\r', '');
  const commit = /^## Independent review of ([0-9a-f]{7,40})$/m.exec(text)?.[1];
  const verdicts = [...text.matchAll(/^Verdict: (.*?)\s*$/gm)].map((m) => m[1]);
  const [verdict] = verdicts;
  if (!commit || verdicts.length !== 1) return null;
  if (verdict !== 'no blocking findings' && verdict !== 'blocking findings') return null;
  return { commit, blocking: verdict === 'blocking findings' };
}

export interface Review {
  body: string;
  commit: string;
  /** Whether the poster may write to the repository. */
  trusted: boolean;
}

/** The newest verdict, whatever commit it is for. Reviews are oldest first. */
export function latestVerdict(reviews: Review[]): (Verdict & { fullCommit: string }) | null {
  for (const review of reviews.toReversed()) {
    const verdict = review.trusted ? parseVerdict(review.body) : null;
    if (verdict && review.commit.startsWith(verdict.commit)) {
      return { ...verdict, fullCommit: review.commit };
    }
  }
  return null;
}

export interface PullFacts {
  number: number;
  state: string;
  base: string;
  head: string;
  body: string;
  authorEmails: string[];
  behindBy: number;
  reviews: Review[];
  checks: { name: string; status: string; conclusion: string | null }[];
}

/** Why a pull request may not merge yet, each with the next step. Empty means it may. */
export function gate(pr: PullFacts): string[] {
  const no: string[] = [];
  if (pr.state !== 'open') return [`The pull request is ${pr.state}. There is nothing to merge.`];
  if (pr.base !== 'main') {
    no.push(`It targets ${pr.base}. Merge that branch first, then point this one at main.`);
  }
  if (closedIssue(pr.body) === null) {
    no.push('It names no issue. Add a line "Closes #N" to the description.');
  }

  const bad = badAuthors(pr.authorEmails);
  if (bad.length > 0) {
    no.push(`${bad.length} commit address(es) are personal. Use a noreply address and recommit.`);
  }
  if (pr.behindBy > 0) {
    no.push('The branch is behind main. Merge origin/main into it, push, and review what changed.');
  }

  if (pr.checks.length === 0) {
    no.push('CI has not run on the newest commit. Check that the workflow started.');
  }
  for (const c of pr.checks) {
    if (c.status !== 'completed') no.push(`CI job "${c.name}" is still running. Wait for it.`);
    else if (c.conclusion !== 'success') {
      no.push(`CI job "${c.name}" ended as ${c.conclusion}. Read its log and fix the cause.`);
    }
  }

  const verdict = latestVerdict(pr.reviews);
  const review = `npm run review-pr -- ${pr.number}`;
  if (!verdict) no.push(`No independent review. Give a fresh agent: ${review}`);
  else if (verdict.fullCommit !== pr.head) {
    no.push(`The review is for an older commit. Have the reviewer read the changes: ${review}`);
  } else if (verdict.blocking) {
    no.push('The review has blocking findings. Fix them, push, and have the reviewer look again.');
  }
  return no;
}
