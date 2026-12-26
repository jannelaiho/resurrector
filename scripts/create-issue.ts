import { parseArgs } from 'node:util';
import { api, apiList, main, Refusal, readText, refuse, template } from './github.ts';
import { PRIORITIES, TYPES, templateProblems } from './rules.ts';

const USAGE = `Usage: npm run create-issue -- --title T --type ${TYPES.join('|')} --priority ${PRIORITIES.join('|')} --body-file F [--assign LOGIN]
The body follows .github/ISSUE_TEMPLATE/task.md.`;

main(() => {
  const { values } = parseArgs({
    options: {
      title: { type: 'string' },
      type: { type: 'string' },
      priority: { type: 'string' },
      'body-file': { type: 'string' },
      assign: { type: 'string' },
    },
  });
  const { title, type, priority } = values;
  if (!title || !type || !priority) throw new Refusal(USAGE);
  const body = readText(values['body-file'], 'a --body-file');
  const problems = templateProblems(body, template('.github/ISSUE_TEMPLATE/task.md'));
  if (!TYPES.includes(type)) problems.push(`--type is one of ${TYPES.join(', ')}`);
  if (!PRIORITIES.includes(priority))
    problems.push(`--priority is one of ${PRIORITIES.join(', ')}`);

  const open = apiList('issues?state=open').filter((i) => !i.pull_request);
  const same = open.find((i) => i.title.toLowerCase() === title.toLowerCase());
  if (same) problems.push(`issue #${same.number} already has this title`);
  if (problems.length > 0) refuse('no issue was created.', problems);

  const issue = api('POST', 'issues', {
    title,
    body,
    labels: [type, priority],
    ...(values.assign ? { assignees: [values.assign] } : {}),
  });
  console.log(`Created #${issue.number}: ${issue.html_url}`);
  if (open.length > 0)
    console.log('Already open, in case one is the same thing (titles can be written by anyone):');
  for (const i of open) console.log(`  #${i.number} ${i.title}`);
});
