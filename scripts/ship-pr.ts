import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import {
  api,
  checksOf,
  git,
  main,
  pullFacts,
  pullNumber,
  Refusal,
  refuse,
  sleep,
} from './github.ts';
import { checkProblems, closedIssues, gate } from './rules.ts';

// For each of the two waits. Agents' shells often stop a command after ten minutes.
const PATIENCE_SECONDS = 4 * 60;

// Usage: npm run ship-pr -- N [--dry-run]
main(() => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' } },
  });
  const number = pullNumber(positionals[0]);
  // npm keeps the flag for itself when someone forgets the "--" before it.
  const dryRun = values['dry-run'] || process.env.npm_config_dry_run === 'true';
  const deadline = Date.now() + PATIENCE_SECONDS * 1000;

  for (;;) {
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
    const { waiting } = checkProblems(pr.checks);

    if (dryRun) {
      if (pr.behindBy > 0) waiting.unshift('It has to take in the newest main first.');
      console.log([`#${number} may merge. Nothing was done.`, ...waiting].join('\n- '));
      return;
    }
    if (pr.behindBy > 0) {
      try {
        api('PUT', `pulls/${number}/update-branch`, { expected_head_sha: pr.head });
      } catch {
        refuse(`#${number} was not merged.`, [
          'GitHub could not take in the newest main. Merge origin/main into the branch and push.',
        ]);
      }
      console.log('Taking in the newest main. The checks run again.');
    } else if (waiting.length === 0) {
      merge(pr);
      return;
    }
    if (Date.now() > deadline) {
      refuse(`#${number} was not merged yet. Run this again.`, waiting);
    }
    sleep(15);
  }
});

function merge(pr: ReturnType<typeof pullFacts>): void {
  if (pr.draft) {
    try {
      execFileSync('gh', ['pr', 'ready', String(pr.number)], { stdio: 'pipe' });
    } catch {
      api('POST', `pulls/${pr.number}/ccr/ready_for_review`); // where agents have no GraphQL
    }
  }
  // `sha` makes GitHub refuse if someone pushed after the checks above.
  const merged = api('PUT', `pulls/${pr.number}/merge`, {
    merge_method: 'squash',
    sha: pr.head,
    commit_title: `${pr.title} (#${pr.number})`,
    commit_message: closedIssues(pr.body)
      .map((n) => `Closes #${n}`)
      .join('\n'),
  });
  console.log(`MERGED #${pr.number} as ${merged.sha}. Waiting for the checks on main.`);

  const names = new Set(pr.checks.map((c) => c.name));
  const deadline = Date.now() + PATIENCE_SECONDS * 1000;
  while (Date.now() < deadline) {
    const checks = checksOf(merged.sha).filter((c) => names.has(c.name));
    const { failed } = checkProblems(checks);
    if (failed.length > 0) {
      throw new Refusal(
        `MAIN IS BROKEN, and you merged last, so mend it.\n- ${failed.join('\n- ')}`,
      );
    }
    const passed = new Set(checks.filter((c) => c.conclusion === 'success').map((c) => c.name));
    if (passed.size === names.size) {
      console.log('MAIN IS GREEN. Next: file leftovers, report, close the thread.');
      return;
    }
    sleep(15);
  }
  throw new Refusal('The checks on main have not finished. Look at them before you report.');
}
