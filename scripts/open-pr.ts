import { parseArgs } from 'node:util';
import {
  api,
  apiList,
  changedFiles,
  git,
  main,
  Refusal,
  readText,
  refuse,
  template,
} from './github.ts';
import { badAuthors, closedIssue, templateProblems } from './rules.ts';

const USAGE = `Usage: npm run open-pr -- --title T --body-file F [--base BRANCH]
Pushes this branch and opens a draft. The body follows .github/pull_request_template.md.`;

main(() => {
  const { values } = parseArgs({
    options: {
      title: { type: 'string' },
      'body-file': { type: 'string' },
      base: { type: 'string', default: 'main' },
    },
  });
  const { title, base } = values;
  if (!title) throw new Refusal(USAGE);
  const body = readText(values['body-file'], 'a --body-file');
  const branch = git('branch', '--show-current');
  const problems = templateProblems(body, template('.github/pull_request_template.md'));
  const issue = closedIssue(body);

  if (issue === null) problems.push('the body needs a line "Closes #N"');
  else if (api('GET', `issues/${issue}`).state !== 'open') problems.push(`#${issue} is not open`);
  if (!branch || branch === 'main') problems.push('work on a branch of its own, not on main');
  if (git('status', '--porcelain')) problems.push('there are uncommitted changes');

  git('fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`);
  const emails = git('log', '--format=%ae%n%ce', `origin/${base}..HEAD`)
    .split('\n')
    .filter(Boolean);
  if (emails.length === 0) problems.push(`there are no commits on top of ${base}`);
  const bad = badAuthors(emails);
  if (bad.length > 0) problems.push(`use a noreply address instead of ${bad.join(', ')}`);

  const pulls = apiList('pulls?state=open');
  const mine = pulls.find((p) => p.head.ref === branch);
  if (mine) problems.push(`#${mine.number} is already open for this branch; just push to it`);
  if (problems.length > 0) refuse('nothing was pushed or opened.', problems);

  git('push', '--quiet', '-u', 'origin', branch);
  const pr = api('POST', 'pulls', { title, body, base, head: branch, draft: true });
  console.log(`Opened draft #${pr.number}: ${pr.html_url}`);

  const files = changedFiles(pr.number);
  for (const other of pulls) {
    const shared = changedFiles(other.number).filter((f) => files.includes(f));
    if (shared.length > 0) console.log(`Note: #${other.number} also changes ${shared.join(', ')}`);
  }
  console.log(`Next: once CI is green, give a fresh agent: npm run review-pr -- ${pr.number}`);
});
