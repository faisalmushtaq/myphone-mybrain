// Does the live site work for a new visitor? Run every 15 minutes by .github/workflows/monitor.yml (28 December 2026).
// From 20 to 23 November 2026 no new visitor could start a form, and a participant's email was how the team found out.
//
// It does what a new visitor's browser does: opens the pages, signs in anonymously, and puts a one-pixel image in each
// upload area. It then deletes the images and the sign-in. It submits nothing, so no record is ever made.
//
//   node consent-app/scripts/live-check.mjs
import { randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync } from 'node:fs';

const SITE = 'https://myphonemybrain.com';
const env = Object.fromEntries(readFileSync(new URL('../.env.production', import.meta.url), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const KEY = env.VITE_FIREBASE_API_KEY;
const BUCKET = env.VITE_FIREBASE_STORAGE_BUCKET;
const FN = `https://europe-west2-${env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net`;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const get = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(25_000) });
const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json', referer: `${SITE}/`, origin: SITE }, body: JSON.stringify(body) });

/** Tried three times, ten seconds apart: a passing blip is not an outage. */
async function check(name, run) {
  let last;
  for (let i = 0; i < 3; i += 1) {
    if (i) await new Promise((r) => setTimeout(r, 10_000));
    try {
      const value = await run();
      console.log(`ok   ${name}`);
      return { name, value };
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  console.log(`FAIL ${name}: ${last}`);
  return { name, problem: last };
}

const page = (path, words) =>
  check(`page ${path}`, async () => {
    const r = await get(SITE + path);
    if (r.status !== 200) throw new Error(`answered ${r.status}`);
    const html = await r.text();
    if (!html.includes(words)) throw new Error('did not hold what it should');
    // The scripts the page needs are there too.
    for (const src of new Set([...html.matchAll(/<script[^>]+src="(\/[^"]+)"/g)].map((m) => m[1]))) {
      const s = await get(SITE + src, { method: 'HEAD' });
      if (s.status !== 200) throw new Error(`its script ${src.split('?')[0]} answered ${s.status}`);
    }
  });

/** A call with nothing in it: refused politely (400 or 401) by a function that is up. */
const fn = (name) =>
  check(`function ${name}`, async () => {
    const r = await get(`${FN}/${name}`, json({}));
    if (![400, 401].includes(r.status)) throw new Error(`answered ${r.status}`);
  });

async function visitor() {
  const signIn = await check('a new visitor can start a form (anonymous sign-in)', async () => {
    const r = await get(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${KEY}`, json({ returnSecureToken: true }));
    const body = await r.json();
    if (!r.ok) throw new Error(body?.error?.message ?? `answered ${r.status}`);
    return { token: body.idToken, uid: body.localId };
  });
  if (!signIn.value) return [signIn];
  const { token, uid } = signIn.value;
  const uploads = [];
  try {
    for (const [area, what] of [['quarantine', 'a family can upload a screenshot'], ['labquarantine', 'a lab participant can upload a screenshot']])
      uploads.push(
        await check(what, async () => {
          const name = encodeURIComponent(`${area}/${uid}/${randomUUID()}`);
          const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o`;
          const up = await get(`${url}?name=${name}`, { method: 'POST', headers: { authorization: `Firebase ${token}`, 'content-type': 'image/png' }, body: PIXEL });
          if (!up.ok) throw new Error(`the upload answered ${up.status}`);
          const gone = await get(`${url}/${name}`, { method: 'DELETE', headers: { authorization: `Firebase ${token}` } });
          if (!gone.ok) throw new Error(`deleting it answered ${gone.status}`);
        }),
      );
  } finally {
    const r = await get(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${KEY}`, json({ idToken: token })).catch(() => null);
    if (!r?.ok) console.log('note the test sign-in could not be deleted');
  }
  return [signIn, ...uploads];
}

const results = (
  await Promise.all([
    visitor(),
    page('/', 'MyPhone/MyBrain'),
    page('/families/', 'Start now'),
    page('/gsal/', 'Start now'),
    page('/schools/', 'signup'),
    page('/information/', 'Information'),
    page('/take-part/consent/?who=parent', 'consent-app'),
    page('/break/', 'Social media break'),
    page('/portal/', 'tools-app'),
    ...['submitConsent', 'submitDonation', 'resumeRecord', 'enquiry', 'submitLabConsent', 'submitLabDonation', 'submitLabCheckIn', 'labStoryChat', 'schoolUpload', 'portalApi'].map(fn),
  ])
).flat();
const problems = results.filter((r) => r.problem);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ok=${problems.length ? 'no' : 'yes'}\nproblems<<END_OF_PROBLEMS\n${problems.map((p) => `- ${p.name}: ${p.problem}`).join('\n')}\nEND_OF_PROBLEMS\n`);
console.log(problems.length ? `\n${problems.length} of ${results.length} checks failed.` : `\nAll ${results.length} checks passed.`);
// In the workflow the next steps decide what to do; by hand, the exit code says.
process.exitCode = problems.length && !process.env.GITHUB_OUTPUT ? 1 : 0;
