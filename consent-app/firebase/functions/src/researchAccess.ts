import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { exportResearchDataset, getScreenshotDetail, listResearchCatalog, saveResearchEdits } from './researchData.js';

/**
 * Who may use the Research data tool (28 December 2026, the PI): people the
 * project manager has named, one by one, on their page in the staff portal
 * (portalUsers `researchData: true`), signed in as themselves. Until then it
 * sat behind the dashboard's shared staff key, so nobody could tell who had
 * opened a young person's screenshot. A role alone never gives access, the
 * project manager's included. Every screenshot opened, every change and every
 * download is in the portal's audit log, with who did it.
 */
export const RESEARCH_ACTIONS = ['research-catalog', 'research-screenshot', 'research-save', 'research-export'];
export const RESEARCH_PM_ACTIONS = ['set-research-access'];

export interface Researcher {
  uid: string;
  email: string;
  name: string;
}

/** An active account the project manager has named. Anything but a plain `true` is a no. */
export const hasResearchAccess = (user: { status?: unknown; researchData?: unknown } | undefined): boolean => user?.status === 'active' && user.researchData === true;

/** What the audit log keeps of a call: which records, never what is in them. */
export function researchAudit(action: string, data: Record<string, unknown>): { action: string; target: string; details: Record<string, unknown> } {
  const s = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : '');
  const study = s(data.study);
  if (action === 'research-export') {
    const ids = Array.isArray(data.participantIds) ? data.participantIds.map(s).filter(Boolean) : s(data.participantId) ? [s(data.participantId)] : [];
    return { action, target: study, details: { participants: ids.length || 'all', ids: ids.slice(0, 50) } };
  }
  if (action === 'research-catalog') return { action, target: study, details: {} };
  return { action, target: s(data.participantId), details: { study, session: s(data.sessionId), file: s(data.filename) } };
}

export async function researchAction(db: Firestore, who: Researcher, action: string, data: Record<string, unknown>): Promise<unknown> {
  const user = (await db.collection('portalUsers').doc(who.uid).get()).data();
  if (!hasResearchAccess(user)) throw new HttpsError('permission-denied', 'You do not have access to the research data. A project manager can give it on your page in People.');
  const run = async () => {
    switch (action) {
      case 'research-catalog':
        return listResearchCatalog(db, data.study);
      case 'research-screenshot':
        return getScreenshotDetail(db, { study: data.study, participantId: data.participantId, sessionId: data.sessionId, filename: data.filename, reextract: data.reextract });
      case 'research-save':
        return saveResearchEdits(db, who, { study: data.study, participantId: data.participantId, sessionId: data.sessionId, filename: data.filename, fields: data.fields, notes: data.notes, version: data.version });
      case 'research-export':
        return exportResearchDataset(db, { study: data.study, participantId: data.participantId, participantIds: data.participantIds });
      default:
        throw new HttpsError('invalid-argument', 'Unknown action.');
    }
  };
  const result = await run();
  // Logged before anything is handed over: if it cannot be logged, it is not shown.
  await db.collection('portalAudit').add({ at: FieldValue.serverTimestamp(), by: who.uid, byEmail: who.email, byName: who.name, ...researchAudit(action, data) });
  return result;
}
