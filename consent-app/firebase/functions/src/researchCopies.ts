import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import type { ObjectInfo } from './exportWrite.js';
import { STAMP_SOURCE } from './exportWrite.js';

/**
 * Keeps what the Research data tool stores about a screenshot (the text read
 * from it, researchDataOcrCache; the team's corrections and notes,
 * researchDataEdits) in step with the screenshot itself (28 December 2026).
 *
 * Both were stored under the screenshot's export name alone. That name comes
 * from a position (run-02), so when a screenshot is taken back the ones after
 * it move up, and a correction could then sit on another image. And when a
 * screenshot was deleted, its text and corrections stayed.
 *
 * Every copy now holds the path of the original it was made from (`source`),
 * and each hourly export:
 *   - moves a copy to its original's new name when the name has changed;
 *   - deletes a copy only when no record points at its original any more AND
 *     the original is not in the study's storage;
 *   - leaves alone anything it is not sure about, and says how many;
 *   - deletes nothing, and alerts the team, when many people's copies would
 *     go at once, because that looks like a fault and not like a withdrawal.
 */
export const COPY_COLLECTIONS = ['researchDataEdits', 'researchDataOcrCache'] as const;
const ROOTS: Record<string, string> = { schools: 'schools/donations/sourcedata/', break: 'social-media-break/donations/sourcedata/' };

export interface CopyDoc {
  id: string;
  study: string;
  participantId: string;
  sessionId: string;
  filename: string;
  source: string | null;
  /** When it was last written (ISO). */
  at: string;
}
export type CopyStep = { do: 'stamp'; doc: CopyDoc; source: string } | { do: 'move'; doc: CopyDoc; source: string; to: { id: string; participantId: string; sessionId: string; filename: string } } | { do: 'delete'; doc: CopyDoc; source: string } | { do: 'unsure'; doc: CopyDoc };

export const pathOf = (d: Pick<CopyDoc, 'study' | 'participantId' | 'sessionId' | 'filename'>) => `${ROOTS[d.study] ?? '?/'}${d.participantId}/${d.sessionId}/${d.filename}`;
export const sourceOf = (o: ObjectInfo | undefined): string | null => o?.metadata?.[STAMP_SOURCE] || null;

/** What should happen to each copy, from the records (`jobs`: original → export name) and the bucket as it was before this run. */
export function planCopySteps(docs: CopyDoc[], jobs: { source: string; target: string }[], existing: Map<string, ObjectInfo & { updated?: string }>): CopyStep[] {
  const targets = new Map(jobs.map((j) => [j.source, j.target]));
  const steps: CopyStep[] = [];
  for (const doc of docs) {
    const here = existing.get(pathOf(doc));
    // Copies made before 28 December 2026 hold no source: the file at that name is theirs if it has not been replaced since.
    const source = doc.source ?? (here?.updated && doc.at && Date.parse(here.updated) <= Date.parse(doc.at) ? sourceOf(here) : null);
    if (!source) {
      steps.push({ do: 'unsure', doc });
      continue;
    }
    const target = targets.get(source);
    if (!target) steps.push({ do: 'delete', doc, source });
    else if (target !== pathOf(doc)) {
      const [participantId, sessionId, filename] = target.slice((ROOTS[doc.study] ?? '').length).split('/');
      if (!target.startsWith(ROOTS[doc.study] ?? '?') || !participantId || !sessionId || !filename) steps.push({ do: 'unsure', doc });
      else steps.push({ do: 'move', doc, source, to: { id: `${doc.study}__${participantId}__${sessionId}__${filename}`, participantId, sessionId, filename } });
    } else if (!doc.source) steps.push({ do: 'stamp', doc, source });
  }
  return steps;
}

/** Whether this many people losing their copies in one hour looks like a fault: more than five people, and more than one in ten. */
export function tooMany(deletes: CopyDoc[], docs: CopyDoc[]): boolean {
  const people = (d: CopyDoc[]) => new Set(d.map((x) => `${x.study}/${x.participantId}`)).size;
  return people(deletes) > 5 && people(deletes) > people(docs) / 10;
}

export interface CopyReport {
  checkedAt: string;
  copies: number;
  moved: number;
  deleted: number;
  unsure: number;
  /** Copies that would have been deleted, and were not, because there were too many at once. */
  held: number;
}

export async function tidyResearchCopies(db: Firestore, jobs: { source: string; target: string }[], existing: Map<string, ObjectInfo & { updated?: string }>, originalExists: (path: string) => Promise<boolean>, now = new Date()): Promise<CopyReport> {
  const report: CopyReport = { checkedAt: now.toISOString(), copies: 0, moved: 0, deleted: 0, unsure: 0, held: 0 };
  const plans: { ref: DocumentReference; step: CopyStep }[] = [];
  const all: CopyDoc[] = [];
  for (const name of COPY_COLLECTIONS) {
    const docs = (await db.collection(name).get()).docs.map((d): CopyDoc => {
      const x = d.data();
      return { id: d.id, study: String(x.study ?? ''), participantId: String(x.participantId ?? ''), sessionId: String(x.sessionId ?? ''), filename: String(x.filename ?? ''), source: typeof x.source === 'string' && x.source ? x.source : null, at: String(x.updatedAtIso ?? x.extractedAtIso ?? '') };
    });
    all.push(...docs);
    for (const step of planCopySteps(docs, jobs, existing)) plans.push({ ref: db.collection(name).doc(step.doc.id), step });
  }
  report.copies = all.length;
  report.unsure = plans.filter((p) => p.step.do === 'unsure').length;

  for (const { ref, step } of plans) if (step.do === 'stamp') await ref.update({ source: step.source });

  // Moves, a collection and a person at a time and all together: run-02 becomes run-01 while run-03 becomes run-02.
  const groups = new Map<string, { ref: DocumentReference; step: Extract<CopyStep, { do: 'move' }> }[]>();
  for (const { ref, step } of plans) {
    if (step.do !== 'move') continue;
    const key = `${ref.parent.id}/${step.doc.study}/${step.doc.participantId}`;
    groups.set(key, [...(groups.get(key) ?? []), { ref, step }]);
  }
  const deletes = plans.filter((p) => p.step.do === 'delete');
  const leaving = new Set(deletes.map((p) => p.ref.path));
  for (const group of groups.values()) {
    const moving = new Set(group.map((g) => g.ref.path));
    report.moved += await db.runTransaction(async (tx) => {
      const from = await Promise.all(group.map((g) => tx.get(g.ref)));
      const to = await Promise.all(group.map((g) => tx.get(g.ref.parent.doc(g.step.to.id))));
      // Never over a copy that is staying: something saved on the new name since is kept, and so is this one, for the next run.
      if (to.some((t) => t.exists && !moving.has(t.ref.path) && !leaving.has(t.ref.path))) return 0;
      const taken = new Set(group.map((g) => g.ref.parent.doc(g.step.to.id).path));
      group.forEach((g, i) => {
        const { id, ...names } = g.step.to;
        if (from[i].exists) tx.set(g.ref.parent.doc(id), { ...from[i].data(), ...names, source: g.step.source });
      });
      for (const g of group) if (!taken.has(g.ref.path)) tx.delete(g.ref);
      // The name a taken-back screenshot's copy was under now belongs to the next one.
      for (const p of taken) leaving.delete(p);
      return group.length;
    });
  }

  const gone: typeof deletes = [];
  for (const p of deletes) if (p.step.do === 'delete' && !(await originalExists(p.step.source))) gone.push(p);
  if (tooMany(gone.map((p) => p.step.doc), all)) {
    report.held = gone.length;
    logger.error('Research copies: too many would be deleted at once, so none were', { ...report });
  } else {
    for (const { ref, step } of gone) {
      if (step.do !== 'delete') continue;
      // Looked at again as it goes: only if it is still the copy of that original.
      const done = await db.runTransaction(async (tx) => {
        const d = (await tx.get(ref)).data();
        if (!d || (typeof d.source === 'string' && d.source !== step.source)) return false;
        tx.delete(ref);
        tx.create(db.collection('portalAudit').doc(), { at: FieldValue.serverTimestamp(), by: 'system', byEmail: '', byName: 'Screenshot withdrawn or deleted', action: 'research-copy-deleted', target: step.doc.participantId, details: { study: step.doc.study, session: step.doc.sessionId, file: step.doc.filename, kind: ref.parent.id === 'researchDataEdits' ? 'corrections' : 'text read' } });
        return true;
      });
      if (done) report.deleted += 1;
    }
  }
  await db.collection('health').doc('researchCopies').set(report);
  logger.info('Research copies', { ...report });
  return report;
}
