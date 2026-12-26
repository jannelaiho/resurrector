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
import { badAuthors, closedIssues, creditsAi, templateProblems, titleProblems } from './rules.ts';

const USAGE = `Usage: npm run open-pr -- --title T --body-file F [--base BRANCH]
Pushes this branch and opens a draft, or updates the open pull request. The body follows .github/pull_request_template.md.`;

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
  const problems = titleProblems(title);
  problems.push(...templateProblems(body, template('.github/pull_request_template.md')));
  const issues = closedIssues(body);

  if (issues.length === 0) problems.push('the body needs a line "Closes #N"');
  for (const n of issues) {
    if (api('GET', `issues/${n}`).state !== 'open') problems.push(`#${n} is not open`);
  }
  if (!branch || branch === 'main') problems.push('work on a branch of its own, not on main');
  if (git('status', '--porcelain')) problems.push('there are uncommitted changes');

  git('fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`);
  const emails = git('log', '--format=%ae%n%ce', `origin/${base}..HEAD`)
    .split('\n')
    .filter(Boolean);
  if (emails.length === 0) problems.push(`there are no commits on top of ${base}`);
  const bad = badAuthors(emails);
  if (bad.length > 0) problems.push(`commits must not be by ${bad.join(', ')}`);
  if (creditsAi(body) || creditsAi(git('log', '--format=%B', `origin/${base}..HEAD`))) {
    problems.push('take out the lines that credit an AI, from the body and the commit messages');
  }

  const pulls = apiList('pulls?state=open');
  const mine = pulls.find(
    (p) => p.head.ref === branch && p.head.repo?.full_name === p.base.repo.full_name,
  );
  if (problems.length > 0) refuse('nothing was pushed or opened.', problems);

  try {
    git('push', '--quiet', '-u', 'origin', branch);
  } catch {
    refuse('GitHub did not take the push.', [
      `if you redid commits of your own unmerged branch: git push --force-with-lease origin ${branch}, then run this again`,
    ]);
  }
  if (mine) {
    api('PATCH', `pulls/${mine.number}`, { title, body, base });
    console.log(`Updated #${mine.number}: ${mine.html_url}`);
    return;
  }
  const pr = api('POST', 'pulls', { title, body, base, head: branch, draft: true });
  console.log(`Opened draft #${pr.number}: ${pr.html_url}`);

  const files = changedFiles(pr.number);
  for (const other of pulls) {
    const shared = changedFiles(other.number).filter((f) => files.includes(f));
    if (shared.length > 0) console.log(`Note: #${other.number} also changes ${shared.join(', ')}`);
  }
  console.log(`Next: once CI is green, give a fresh agent: npm run review-pr -- ${pr.number}`);
});
