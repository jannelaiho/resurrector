import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { api, git, main, pullFacts, pullNumber, refuse } from './github.ts';
import { closedIssue, gate } from './rules.ts';

// Usage: npm run ship-pr -- N [--dry-run]
main(() => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' } },
  });
  const number = pullNumber(positionals[0]);

  // A change must not be judged by its own version of the rules, or by an old one.
  git('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  if (git('diff', '--name-only', 'origin/main', '--', ':/scripts')) {
    refuse(`#${number} was not merged.`, [
      'Your scripts/ differs from main. Run this from an up-to-date main: git switch --detach origin/main',
    ]);
  }

  const pr = pullFacts(number);
  const reasons = gate(pr);
  if (reasons.length > 0) refuse(`#${number} was not merged.`, reasons);
  // npm keeps the flag for itself when someone forgets the "--" before it.
  const dryRun = values['dry-run'] || process.env.npm_config_dry_run === 'true';
  if (dryRun) return console.log(`#${number} may merge. Nothing was done.`);

  if (pr.draft) {
    try {
      execFileSync('gh', ['pr', 'ready', String(number)], { stdio: 'pipe' });
    } catch {
      api('POST', `pulls/${number}/ccr/ready_for_review`); // where agents have no GraphQL
    }
  }
  // `sha` makes GitHub refuse if someone pushed after the checks above.
  const merged = api('PUT', `pulls/${number}/merge`, {
    merge_method: 'squash',
    sha: pr.head,
    commit_title: `${pr.title} (#${number})`,
    commit_message: `Closes #${closedIssue(pr.body)}`,
  });
  console.log(
    `Merged #${number} as ${merged.sha}. Next: file leftovers, report, close the thread.`,
  );
});
