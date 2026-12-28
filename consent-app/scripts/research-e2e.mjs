// End-to-end test of named access to the Research data tool, against the
// Firebase emulators: nobody has it by role, the project manager included;
// the project manager gives it on a person's page; that person opens a
// screenshot, saves a change and downloads; each is in the audit log with
// their name; taking it away, or archiving them, stops it at once; the
// dashboard's staff key no longer opens it.
//
//   node scripts/research-e2e.mjs        (needs what portal-e2e.mjs needs)
//
// Screenshots go to RESEARCH_SHOTS (default ./research-shots).
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PROJECT = 'demo-mpmb';
const BUCKET = `${PROJECT}.appspot.com`;
const PORT = 8443;
const AUTH = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const FN = `http://127.0.0.1:5001/${PROJECT}/europe-west2`;
const SHOTS = process.env.RESEARCH_SHOTS ?? path.join(root, 'research-shots');
const PASSWORD = 'portal-e2e-password-1';

if (process.env.MPMB_E2E_INNER !== '1') {
  if (!process.env.SKIP_BUILD) {
    const env = { ...process.env, VITE_MPMB_BACKEND: 'firebase', VITE_FIREBASE_EMULATOR_HOST: '127.0.0.1:4000', VITE_FIREBASE_API_KEY: 'demo-key', VITE_FIREBASE_PROJECT_ID: PROJECT, VITE_FIREBASE_APP_ID: '1:demo:web:demo', VITE_FIREBASE_AUTH_DOMAIN: `${PROJECT}.firebaseapp.com`, VITE_FIREBASE_STORAGE_BUCKET: BUCKET };
    execSync('npx vite build --mode emulator --outDir dist-portal-e2e', { cwd: root, stdio: 'inherit', env });
  }
  const run = spawn('firebase', ['emulators:exec', '--project', PROJECT, '--only', 'auth,functions,firestore,storage', `MPMB_E2E_INNER=1 node ${path.join(root, 'scripts/research-e2e.mjs')}`], { cwd: path.join(root, 'firebase'), stdio: 'inherit', env: { ...process.env, RESEARCH_SHOTS: SHOTS, MPMB_EXPORT_BUCKET: BUCKET, FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199' } });
  run.on('exit', (code) => process.exit(code ?? 1));
} else await inner();

async function inner() {
  const require = createRequire(import.meta.url);
  let playwright;
  try {
    playwright = require('playwright');
  } catch {
    playwright = require('/opt/node22/lib/node_modules/playwright');
  }
  const admin = createRequire(path.join(root, 'firebase/functions/node_modules/x.js'));
  Object.assign(process.env, { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' });
  const { initializeApp } = admin('firebase-admin/app');
  const { getFirestore } = admin('firebase-admin/firestore');
  const { getAuth } = admin('firebase-admin/auth');
  const { getStorage } = admin('firebase-admin/storage');
  initializeApp({ projectId: PROJECT, storageBucket: BUCKET });
  const db = getFirestore();
  fs.mkdirSync(SHOTS, { recursive: true });

  const failures = [];
  const ok = (name, cond, detail = '') => {
    console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
    if (!cond) failures.push(name);
  };
  const uids = {};
  for (const [email, name, role] of [['pm@example.org', 'Priya Malik', 'pm'], ['rae@example.org', 'Rae Search', 'researcher'], ['ash@example.org', 'Ash Assist', 'ra']]) {
    const u = await getAuth().createUser({ email, emailVerified: true, password: PASSWORD });
    uids[email] = u.uid;
    await getAuth().setCustomUserClaims(u.uid, { portalRole: role });
    await db.collection('portalUsers').doc(u.uid).set({ email, name, phone: '', requested: 'team', role, status: 'active', smsOptIn: false, archivedAt: null });
  }
  const file = 'sub-00001_ses-1_run-01_screenshot.png';
  await getStorage().bucket(BUCKET).file(`schools/donations/sourcedata/sub-00001/ses-1/${file}`).save(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), { contentType: 'image/png' });

  const post = async (url, body, token) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  const tokenFor = async (email) => (await post(`${AUTH}/accounts:signInWithPassword?key=demo-key`, { email, password: PASSWORD, returnSecureToken: true })).idToken;
  const call = (token, action, data = {}) => post(`${FN}/portalApi`, { data: { ...data, action } }, token);
  const shotOf = { study: 'schools', participantId: 'sub-00001', sessionId: 'ses-1', filename: file };

  const server = spawn('python3', ['-m', 'http.server', String(PORT), '-d', path.join(root, 'dist-portal-e2e')], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1000));
  const browser = await playwright.chromium.launch();
  const open = async (email, viewport) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(`http://127.0.0.1:${PORT}/tools.html?tool=portal`);
    await page.locator('#pw-email').fill(email);
    await page.locator('#pw-password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByTestId('log-problem').waitFor();
    return page;
  };
  const desk = { width: 1280, height: 900 };
  try {
    const [pm, rae, ash] = await Promise.all(['pm@example.org', 'rae@example.org', 'ash@example.org'].map(tokenFor));
    for (const [who, t] of [['the project manager', pm], ['a researcher', rae], ['an assistant', ash]])
      for (const action of ['research-catalog', 'research-screenshot', 'research-save', 'research-export']) ok(`${who} has no access by role: ${action}`, (await call(t, action, { ...shotOf, fields: [] })).error?.status === 'PERMISSION_DENIED');
    ok('a researcher cannot give it to themselves', (await call(rae, 'set-research-access', { uid: uids['rae@example.org'], on: true })).error?.status === 'PERMISSION_DENIED');

    const before = await open('rae@example.org', desk);
    ok('no Research data in the menu without access', (await before.getByRole('link', { name: 'Research data' }).count()) === 0);

    // The project manager gives it, on the person's page.
    const pmPage = await open('pm@example.org', desk);
    pmPage.on('dialog', (d) => void d.accept());
    await pmPage.goto(`${pmPage.url().split('#')[0]}#person/${uids['rae@example.org']}`);
    await pmPage.getByRole('button', { name: 'Give access to research data' }).click();
    await pmPage.getByRole('button', { name: 'Remove access to research data' }).waitFor();
    await pmPage.screenshot({ path: path.join(SHOTS, '1-give.png'), fullPage: true });

    const page = await open('rae@example.org', desk);
    await page.getByRole('link', { name: 'Research data' }).first().click();
    await page.locator('option', { hasText: 'sub-00001' }).first().waitFor({ state: 'attached' });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(SHOTS, '2-tool.png'), fullPage: true });
    await page.getByRole('button', { name: 'Social media break study' }).click();
    await page.waitForTimeout(1500);
    ok('the break study shows its own participants only', (await page.locator('option', { hasText: 'sub-00001' }).count()) === 0);
    const phone = await open('rae@example.org', { width: 390, height: 844 });
    await phone.goto(`${phone.url().split('#')[0]}#research-data`);
    await phone.locator('option', { hasText: 'sub-00001' }).first().waitFor({ state: 'attached' });
    await phone.waitForTimeout(1500);
    ok('nothing runs off the side on a phone', await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await phone.screenshot({ path: path.join(SHOTS, '3-phone.png'), fullPage: true });

    const saved = await call(rae, 'research-save', { ...shotOf, fields: [{ id: 'a', key: 'total', value: 'PRIVATE-4h', originalValue: null, source: 'researcher' }], notes: 'PRIVATE-note' });
    ok('a change is saved', !saved.error, JSON.stringify(saved.error));
    ok('…under their name', (await call(rae, 'research-screenshot', shotOf)).result?.lastEditedBy === 'Rae Search');
    ok('a download works', !(await call(rae, 'research-export', { study: 'schools' })).error);
    const log = (await db.collection('portalAudit').where('by', '==', uids['rae@example.org']).get()).docs.map((d) => d.data());
    for (const a of ['research-catalog', 'research-screenshot', 'research-save', 'research-export']) ok(`the audit log has ${a}, with the name`, log.some((l) => l.action === a && l.byName === 'Rae Search'));
    ok('…and nothing that was written', !JSON.stringify(log).includes('PRIVATE'));
    ok('…and who gave access', !(await db.collection('portalAudit').where('action', '==', 'set-research-access').get()).empty);

    ok('taking it away works at once', !(await call(pm, 'set-research-access', { uid: uids['rae@example.org'], on: false })).error && (await call(rae, 'research-catalog', { study: 'schools' })).error?.status === 'PERMISSION_DENIED');
    await call(pm, 'set-research-access', { uid: uids['ash@example.org'], on: true });
    ok('an assistant can be named too', !(await call(ash, 'research-catalog', { study: 'schools' })).error);
    await call(pm, 'archive', { uid: uids['ash@example.org'] });
    await call(pm, 'restore', { uid: uids['ash@example.org'] });
    ok('archived then restored: they start again without it', (await db.collection('portalUsers').doc(uids['ash@example.org']).get()).data().researchData === false);
    // Screenshots taken back, renumbered and deleted (researchCopies.ts), against real Firestore and Storage.
    const { tidyResearchCopies } = await import(path.join(root, 'firebase/functions/lib/researchCopies.js'));
    const bucket = getStorage().bucket(BUCKET);
    const png = (await bucket.file(`schools/donations/sourcedata/sub-00001/ses-1/${file}`).download())[0];
    const at = (n, r) => `schools/donations/sourcedata/sub-${n}/ses-1/sub-${n}_ses-1_run-0${r}_screenshot.png`;
    const put = (n, r, original) => bucket.file(at(n, r)).save(png, { contentType: 'image/png', metadata: { metadata: { mpmbSource: original } } });
    for (const r of ['A', 'B', 'C']) await bucket.file(`donations/p2/${r}`).save(png);
    await Promise.all([put('00002', 1, 'donations/p2/A'), put('00002', 2, 'donations/p2/B'), put('00002', 3, 'donations/p2/C')]);
    await call(pm, 'set-research-access', { uid: uids['rae@example.org'], on: true });
    const shotNo = (r) => ({ study: 'schools', participantId: 'sub-00002', sessionId: 'ses-1', filename: at('00002', r).split('/').pop() });
    const noteOf = async (r) => (await call(rae, 'research-screenshot', shotNo(r))).result?.notes;
    const opened = (await call(rae, 'research-screenshot', shotNo(2))).result;
    for (const [r, n] of [[1, 'about A'], [2, 'about B'], [3, 'about C']]) await call(rae, 'research-save', { ...shotNo(r), fields: [], notes: n });
    // A is taken back: B is now run-01 and C run-02, exactly as the export renames them.
    await bucket.file('donations/p2/A').delete();
    const listing = async () => new Map((await bucket.getFiles({ prefix: 'schools/' }))[0].map((f) => [f.name, { name: f.name, metadata: f.metadata.metadata, updated: f.metadata.updated }]));
    const was = await listing();
    await Promise.all([put('00002', 1, 'donations/p2/B'), put('00002', 2, 'donations/p2/C'), bucket.file(at('00002', 3)).delete()]);
    ok('before the clean-up, no correction shows on the wrong image', (await noteOf(1)) === '' && (await noteOf(2)) === '');
    ok('a save for an image that has moved is refused', /moved since you opened it/.test((await call(rae, 'research-save', { ...shotNo(2), fields: [], notes: 'wrong image', version: opened.version })).error?.message ?? ''));
    const there = async (p) => (await bucket.file(p).exists())[0];
    const jobs = [{ source: 'donations/p2/B', target: at('00002', 1) }, { source: 'donations/p2/C', target: at('00002', 2) }];
    const tidy = await tidyResearchCopies(db, jobs, was, there);
    ok('each correction followed its image, and the taken-back one’s went', (await noteOf(1)) === 'about B' && (await noteOf(2)) === 'about C' && !JSON.stringify((await db.collection('researchDataEdits').get()).docs.map((d) => d.data())).includes('about A'), JSON.stringify(tidy));
    ok('a correction the export cannot place is kept', JSON.stringify((await db.collection('researchDataEdits').get()).docs.map((d) => d.data())).includes('PRIVATE-note') && tidy.unsure > 0);
    const again = await tidyResearchCopies(db, jobs, await listing(), there);
    ok('running it again changes nothing', again.moved === 0 && again.deleted === 0);
    await tidyResearchCopies(db, [], await listing(), there);
    ok('a record missing while the original is still stored deletes nothing', (await noteOf(1)) === 'about B' && (await noteOf(2)) === 'about C');
    // Opted out: hidden at once, nothing deleted, back when cancelled.
    const tsv = (v) => bucket.file('schools/donations/participants.tsv').save(`participant_id\topted_out\nsub-00002\t${v}\n`);
    await tsv('true');
    const list = async () => JSON.stringify((await call(rae, 'research-catalog', { study: 'schools' })).result);
    ok('an opted-out young person is not listed, opened or exported', !(await list()).includes('sub-00002') && (await call(rae, 'research-screenshot', shotNo(1))).error?.status === 'PERMISSION_DENIED' && !JSON.stringify((await call(rae, 'research-export', { study: 'schools' })).result).includes('sub-00002'));
    await tsv('false');
    ok('…and is back, corrections and all, when it is cancelled', (await list()).includes('sub-00002') && (await noteOf(1)) === 'about B');

    // The dashboard, with the right staff key: everything but this.
    const anon = (await post(`${AUTH}/accounts:signUp?key=demo-key`, { returnSecureToken: true })).idToken;
    const staff = (action) => post(`${FN}/staffApi`, { data: { action, ...shotOf, staffKey: 'emulator-staff-key' } }, anon);
    ok('the staff key still opens the dashboard', !(await staff('overview')).error);
    for (const action of ['research-catalog', 'research-screenshot', 'research-save', 'research-export']) ok(`…but not ${action}, which says where it went`, /moved to the staff portal/.test((await staff(action)).error?.message ?? ''));
  } catch (error) {
    failures.push(String(error?.stack ?? error));
    console.error(error);
  } finally {
    await browser.close();
    server.kill();
  }
  console.log(failures.length ? `\n${failures.length} FAILED:\n${failures.join('\n')}` : '\nAll research access checks passed.');
  process.exit(failures.length ? 1 : 0);
}
