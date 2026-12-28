// Does the live site work for a new visitor? The checks are in firebase/functions/src/siteChecks.ts; the same ones run
// every 15 minutes on the server (siteWatch.ts), which emails the team. This runs them now, by hand or on GitHub.
//
//   node consent-app/scripts/live-check.mjs        (Node 22.18 or later)
import { appendFileSync } from 'node:fs';
import { checkSite } from '../firebase/functions/src/siteChecks.ts';

const results = await checkSite();
for (const r of results) console.log(r.problem ? `FAIL ${r.name}: ${r.problem}` : `ok   ${r.name}`);
const problems = results.filter((r) => r.problem);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ok=${problems.length ? 'no' : 'yes'}\nproblems<<END_OF_PROBLEMS\n${problems.map((p) => `- ${p.name}: ${p.problem}`).join('\n')}\nEND_OF_PROBLEMS\n`);
console.log(problems.length ? `\n${problems.length} of ${results.length} checks failed.` : `\nAll ${results.length} checks passed.`);
// In the workflow the next steps decide what to do; by hand, the exit code says.
process.exitCode = problems.length && !process.env.GITHUB_OUTPUT ? 1 : 0;
