import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { digestSettingsOf } from './issues.js';
import { sendMail, type MailOutcome } from './mail.js';
import { checkSite, type Result } from './siteChecks.js';

/**
 * Every 15 minutes, whether a new visitor can use the live site
 * (siteChecks.ts), and an email to the team when they cannot: one when it
 * breaks or something more does, one a day while it stays broken, one when it
 * works again. It was a scheduled GitHub workflow for its first three hours
 * (28 December 2026), which GitHub never started.
 */
export const REMIND_MS = 86_400_000;

export interface SiteState {
  failing: string[];
  sentAt: string | null;
}

export function siteAlert(results: Pick<Result, 'name' | 'problem'>[], before: SiteState, now: Date): { alert: { subject: string; text: string } | null; state: SiteState } {
  const bad = results.filter((r) => r.problem);
  const failing = bad.map((r) => r.name).sort();
  if (!failing.length) {
    const alert = before.failing.length ? { subject: 'MyPhone/MyBrain website: working again', text: 'Every check of the live site passes again.' } : null;
    return { alert, state: { failing: [], sentAt: null } };
  }
  const more = failing.some((f) => !before.failing.includes(f));
  const due = !before.sentAt || now.getTime() - Date.parse(before.sentAt) >= REMIND_MS;
  if (!more && !due) return { alert: null, state: { failing, sentAt: before.sentAt } };
  return {
    alert: {
      subject: 'MyPhone/MyBrain website: something is not working',
      text: `The 15-minute check of myphonemybrain.com found:\n\n${bad.map((r) => `- ${r.name}: ${r.problem}`).join('\n')}\n\nEach was tried three times. What to look at first: https://github.com/faisalmushtaq/myphone-mybrain/blob/main/consent-app/docs/monitoring.md\n\nYou will hear again if more breaks, once a day while it lasts, and when it works again.`,
    },
    state: { failing, sentAt: now.toISOString() },
  };
}

export async function watchSite(db: Firestore, now = new Date(), check: () => Promise<Result[]> = checkSite, send: (m: { to: string; subject: string; text: string }) => Promise<MailOutcome> = sendMail): Promise<MailOutcome | 'nothing'> {
  const ref = db.collection('health').doc('site');
  const [results, stored, settings] = await Promise.all([check(), ref.get(), db.collection('portalSettings').doc('issues').get()]);
  const s = stored.data();
  const before: SiteState = { failing: Array.isArray(s?.failing) ? s.failing.map(String) : [], sentAt: typeof s?.sentAt === 'string' ? s.sentAt : null };
  const { alert, state } = siteAlert(results, before, now);
  const keep = (x: SiteState) => ref.set({ ...x, checks: results.length, checkedAt: now.toISOString(), updatedAt: FieldValue.serverTimestamp() });
  if (!alert) {
    await keep(state);
    return 'nothing';
  }
  const { to } = digestSettingsOf(settings.data());
  const outcome = to.length ? await send({ to: to.join(', '), ...alert }) : 'not-configured';
  // An email that did not go is tried again at the next check.
  await keep(outcome === 'sent' ? state : before);
  logger[outcome === 'sent' ? 'warn' : 'error']('Site check', { outcome, failing: state.failing });
  return outcome;
}

export const siteWatch = onSchedule({ region: 'europe-west2', schedule: 'every 15 minutes', timeZone: 'Europe/London', memory: '256MiB', timeoutSeconds: 300 }, async () => {
  logger.info('Site check', { outcome: await watchSite(getFirestore()) });
});
