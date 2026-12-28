import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planCopySteps, tooMany, type CopyDoc } from './researchCopies.js';
import { optedOutIn } from './researchData.js';

const file = (run: number, who = 'sub-00001') => `${who}_ses-1_run-0${run}_screenshot.png`;
const target = (run: number, who = 'sub-00001') => `schools/donations/sourcedata/${who}/ses-1/${file(run, who)}`;
const doc = (run: number, source: string | null, who = 'sub-00001'): CopyDoc => ({ id: `schools__${who}__ses-1__${file(run, who)}`, study: 'schools', participantId: who, sessionId: 'ses-1', filename: file(run, who), source, at: '2026-12-10T10:00:00Z' });
const stored = (run: number, source: string, updated = '2026-12-09T10:00:00Z') => [target(run), { name: target(run), metadata: { mpmbSource: source }, updated }] as const;

test('nothing changed, nothing done', () => assert.deepEqual(planCopySteps([doc(1, 'donations/p/A')], [{ source: 'donations/p/A', target: target(1) }], new Map([stored(1, 'donations/p/A')])), []));

test('a copy follows its original to its new name', () => {
  const [step] = planCopySteps([doc(2, 'donations/p/B')], [{ source: 'donations/p/B', target: target(1) }], new Map());
  assert.ok(step.do === 'move' && step.to.filename === file(1) && step.to.id === doc(1, null).id);
});

test('an older copy takes its source from the file only when the file has not changed since', () => {
  const jobs = [{ source: 'donations/p/A', target: target(1) }];
  assert.equal(planCopySteps([doc(1, null)], jobs, new Map([stored(1, 'donations/p/A')]))[0].do, 'stamp');
  assert.equal(planCopySteps([doc(1, null)], jobs, new Map([stored(1, 'donations/p/A', '2026-12-11T10:00:00Z')]))[0].do, 'unsure');
  assert.equal(planCopySteps([doc(1, null)], [], new Map())[0].do, 'unsure', 'never deleted on a guess');
});

test('deleting is planned only when no record points at the original', () => assert.equal(planCopySteps([doc(1, 'donations/p/A')], [], new Map())[0].do, 'delete'));

test('many people at once is held; a few, or one with many screenshots, is not', () => {
  const people = (n: number) => Array.from({ length: n }, (_, i) => doc(1, 's', `sub-${i}`));
  assert.equal(tooMany(people(6), people(20)), true);
  assert.equal(tooMany(people(5), people(5)), false);
  assert.equal(tooMany(people(6), people(100)), false);
  assert.equal(tooMany([1, 2, 3, 4, 5, 6, 7, 8].map((r) => doc(r, 's')), people(3)), false);
});

test('opted-out young people are read from the export’s own table', () => {
  assert.deepEqual([...optedOutIn('participant_id\tage\topted_out\nsub-1\t12\ttrue\nsub-2\t13\tfalse\nsub-3\t13\tn/a\n')], ['sub-1']);
});
