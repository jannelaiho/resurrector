import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { PullFacts, Review } from './rules.ts';

/** A refusal: printed without a stack trace. */
export class Refusal extends Error {}

export function main(run: () => void): void {
  try {
    run();
  } catch (err) {
    console.error(err instanceof Refusal ? err.message : err);
    process.exitCode = 1;
  }
}

export function refuse(what: string, reasons: string[]): never {
  throw new Refusal([`REFUSED: ${what}`, ...reasons.map((r) => `- ${r}`)].join('\n'));
}

export const git = (...args: string[]): string =>
  execFileSync('git', args, { encoding: 'utf8' }).trim();

let repository: string | undefined;
function repo(): string {
  repository ??= /([^/:]+\/[^/]+?)(\.git)?\/?$/.exec(git('remote', 'get-url', 'origin'))?.[1];
  if (!repository) throw new Refusal('Cannot tell the GitHub repository from the origin remote.');
  return repository;
}

// biome-ignore lint/suspicious/noExplicitAny: GitHub's JSON, read field by field
type Json = any;

/** Only REST calls, because agents' GitHub access may not include GraphQL (`gh pr` needs it). */
export function api(method: string, path: string, body?: object): Json {
  const args = ['api', '-X', method, `repos/${repo()}/${path}`];
  const out = execFileSync('gh', body ? [...args, '--input', '-'] : args, {
    encoding: 'utf8',
    input: body ? JSON.stringify(body) : '',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out ? JSON.parse(out) : null;
}

/** Every page of a list. `key` is for answers that wrap the list in an object. */
export function apiList(path: string, key?: string): Json[] {
  const all: Json[] = [];
  for (let page = 1; ; page++) {
    const answer = api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items: Json[] = key ? answer[key] : answer;
    all.push(...items);
    if (items.length < 100) return all;
  }
}

export function pullNumber(value: string | undefined): number {
  if (!value || !/^[1-9]\d*$/.test(value)) throw new Refusal('Give the pull request number.');
  return Number(value);
}

export function readText(path: string | undefined, what: string): string {
  if (!path) throw new Refusal(`Give ${what}.`);
  return readFileSync(path, 'utf8');
}

export const template = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');

export const changedFiles = (number: number): string[] =>
  apiList(`pulls/${number}/files`).map((f) => f.filename);

export function reviews(number: number): Review[] {
  const comments = apiList(`pulls/${number}/comments`);
  return apiList(`pulls/${number}/reviews`).map((r) => ({
    body: r.body ?? '',
    comments: comments.filter((c) => c.pull_request_review_id === r.id).map((c) => c.body),
    commit: r.commit_id ?? '',
    state: r.state,
    trusted: ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(r.author_association),
  }));
}

export function pullFacts(number: number): PullFacts & { title: string; draft: boolean } {
  let pr = api('GET', `pulls/${number}`);
  // GitHub works out `mergeable` in the background, and until then it is null.
  for (let i = 0; pr.state === 'open' && pr.mergeable === null && i < 10; i++) {
    execFileSync('sleep', ['2']);
    pr = api('GET', `pulls/${number}`);
  }
  // The trial merge has the same author as the real one would.
  const trial: string | null = pr.mergeable ? pr.merge_commit_sha : null;
  const head: string = pr.head.sha;
  const commits = apiList(`pulls/${number}/commits`);
  // GitHub cuts this list off at 250 without an error.
  if (commits.length !== pr.commits) {
    throw new Refusal('This pull request is too large to check. Split it.');
  }
  return {
    number,
    title: pr.title,
    draft: pr.draft,
    state: pr.merged ? 'merged' : pr.state,
    base: pr.base.ref,
    head,
    body: pr.body ?? '',
    outside: pr.head.repo?.full_name !== pr.base.repo.full_name,
    authorEmails: commits.flatMap((c) => [c.commit.author.email, c.commit.committer.email]),
    mergeEmail: trial ? api('GET', `git/commits/${trial}`).author.email : null,
    behindBy: api('GET', `compare/${pr.base.ref}...${head}`).behind_by,
    reviews: reviews(number),
    checks: apiList(`commits/${head}/check-runs`, 'check_runs').map((c) => ({
      name: c.name,
      app: c.app?.slug ?? '',
      status: c.status,
      conclusion: c.conclusion,
    })),
  };
}
