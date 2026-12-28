import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mayDo } from './portalCore.js';
import { hasResearchAccess, researchAudit } from './researchAccess.js';
import { parseStudy, validateParticipantId, validateScreenshotFilename, validateSessionId } from './researchData.js';

test('only people named by the project manager, with an active account: a role is not enough', () => {
  assert.ok(hasResearchAccess({ status: 'active', researchData: true }));
  for (const u of [undefined, {}, { status: 'active' }, { status: 'active', role: 'pm' }, { status: 'active', researchData: 'true' }, { status: 'archived', researchData: true }, { status: 'pending', researchData: true }]) assert.equal(hasResearchAccess(u), false, JSON.stringify(u));
  assert.ok(mayDo('set-research-access', 'pm', 'active') && !mayDo('set-research-access', 'researcher', 'active') && !mayDo('set-research-access', 'ra', 'active'));
  assert.ok(mayDo('research-catalog', 'ra', 'active') && !mayDo('research-catalog', 'researcher', 'archived') && !mayDo('research-catalog', null, 'active'));
});

test('the audit log says which record was opened, never what is in it', () => {
  const a = researchAudit('research-save', { study: 'schools', participantId: 'sub-00001', sessionId: 'ses-1', filename: 'f.png', fields: [{ value: 'TikTok 4h' }], notes: 'private' });
  assert.deepEqual(a, { action: 'research-save', target: 'sub-00001', details: { study: 'schools', session: 'ses-1', file: 'f.png' } });
  assert.equal(researchAudit('research-export', { study: 'break' }).details.participants, 'all');
  assert.equal(researchAudit('research-export', { study: 'break', participantIds: ['sub-1', 'sub-2'] }).details.participants, 2);
});

test('a file outside the research folder cannot be asked for', () => {
  assert.throws(() => parseStudy('identifying'));
  assert.throws(() => validateParticipantId('../identifying'));
  assert.throws(() => validateSessionId('ses-1/..'));
  assert.throws(() => validateScreenshotFilename('../../participants_key.tsv', 'sub-00001', 'ses-1'));
  assert.throws(() => validateScreenshotFilename('sub-00002_ses-1_run-01_screenshot.png', 'sub-00001', 'ses-1'), 'another participant’s file');
});
