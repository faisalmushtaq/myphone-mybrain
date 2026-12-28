import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import type { HealthReport } from './health.js';
import { digestSettingsOf } from './issues.js';
import { sendMail, type MailOutcome } from './mail.js';

/**
 * Tells the team when the hourly data check (health.ts) finds something, or
 * has stopped running (28 December 2026). Until then the result was only on
 * the dashboard and in OneDrive, for whoever happened to look.
 *
 * One email when a new kind of problem appears, one a week while any remain,
 * and one when all is well again. Kinds and counts only: never a reference, a
 * participant ID or a file name.
 */
export const STALE_MS = 3 * 3600_000;
export const REMIND_MS = 7 * 86_400_000;
export const STOPPED = 'The hourly export and data check have stopped running';

export const HELD = 'Many people’s screenshots have disappeared at once, so what the team recorded about them was kept';

export interface AlertState {
  kinds: string[];
  sentAt: string | null;
}
export interface Alert {
  subject: string;
  text: string;
}

/** What to send now, if anything, and what to remember. `report` is null when there has never been one. */
export function healthAlert(report: Pick<HealthReport, 'checkedAt' | 'problems'> | null, before: AlertState, now: Date): { alert: Alert | null; state: AlertState } {
  const stale = !report || !(now.getTime() - Date.parse(report.checkedAt) < STALE_MS);
  // A stopped check says nothing about the problems it last found, so they stay as they were.
  const kinds = stale ? [...new Set([...before.kinds, STOPPED])].sort() : [...new Set(report.problems.map((p) => p.what))].sort();
  const fresh = kinds.filter((k) => !before.kinds.includes(k));
  const due = kinds.length > 0 && (!before.sentAt || now.getTime() - Date.parse(before.sentAt) >= REMIND_MS);
  const cleared = !kinds.length && before.kinds.length > 0;
  if (!fresh.length && !due && !cleared) return { alert: null, state: { kinds, sentAt: before.sentAt } };
  const state = { kinds, sentAt: cleared ? null : now.toISOString() };
  const where = 'Details, and what to do about each: https://myphonemybrain.com/dashboard/ or DATA HEALTH.txt in the OneDrive copy.';
  if (cleared) return { alert: { subject: 'MyPhone/MyBrain data check: all well again', text: `The hourly data check finds no problems now.\n\n${where}` }, state };
  const line = (k: string) => {
    if (k === STOPPED) return `- ${k}. Last run: ${report ? new Date(report.checkedAt).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }) : 'never'}. The live records are safe, but the OneDrive copy is not being updated. Tell the developer.`;
    const p = stale ? undefined : report.problems.find((x) => x.what === k);
    return p ? `- ${p.area === 'schools' ? 'Schools study' : p.area === 'break' ? 'Break study' : 'Uploads'}: ${k} (${p.count}). ${p.action}` : `- ${k} (when last checked).`;
  };
  return {
    alert: {
      subject: `MyPhone/MyBrain data check: ${kinds.length} thing${kinds.length === 1 ? '' : 's'} to look at`,
      text: `${fresh.length ? 'The hourly data check has found something new.' : 'These are still open from the hourly data check.'}\n\n${kinds.map(line).join('\n')}\n\n${where}\n\nYou will hear again if something new comes up, once a week while any remain, and when all is well.`,
    },
    state,
  };
}

export async function watchHealth(db: Firestore, now = new Date(), send: (m: { to: string; subject: string; text: string }) => Promise<MailOutcome> = sendMail): Promise<MailOutcome | 'nothing'> {
  const [latest, stored, settings, copies] = await Promise.all([db.collection('health').doc('latest').get(), db.collection('health').doc('alert').get(), db.collection('portalSettings').doc('issues').get(), db.collection('health').doc('researchCopies').get()]);
  const s = stored.data();
  const before: AlertState = { kinds: Array.isArray(s?.kinds) ? s.kinds.map(String) : [], sentAt: typeof s?.sentAt === 'string' ? s.sentAt : null };
  const report = latest.exists ? (latest.data() as HealthReport) : null;
  const held = Number(copies.data()?.held ?? 0);
  // Held back by researchCopies.ts, for a person to look at.
  const more: HealthReport['problems'] = held ? [{ area: 'uploads', what: HELD, action: 'Nothing was deleted. Tell the developer, who can see whether many people really withdrew at once.', count: held, examples: [] }] : [];
  const { alert, state } = healthAlert(report && { checkedAt: report.checkedAt, problems: [...report.problems, ...more] }, before, now);
  if (!alert) {
    await stored.ref.set({ ...state, updatedAt: FieldValue.serverTimestamp() });
    return 'nothing';
  }
  // The people who get the daily problems email (Notebook, in the portal).
  const { to } = digestSettingsOf(settings.data());
  const outcome = to.length ? await send({ to: to.join(', '), ...alert }) : 'not-configured';
  // Remembered only once it has gone, so a failed email is tried again next hour.
  if (outcome === 'sent') await stored.ref.set({ ...state, updatedAt: FieldValue.serverTimestamp() });
  else logger.error('Data check: the alert email did not go', { outcome });
  return outcome;
}

/** Half an hour after each export. Its own function, so it still runs when the export does not. */
export const healthWatch = onSchedule({ region: 'europe-west2', schedule: '35 * * * *', timeZone: 'Europe/London', memory: '256MiB', timeoutSeconds: 60 }, async () => {
  logger.info('Data check: alert', { outcome: await watchHealth(getFirestore()) });
});
