import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthAlert, STOPPED } from './healthWatch.js';

const now = new Date('2026-12-28T12:35:00Z');
const later = (h: number) => new Date(now.getTime() + h * 3600_000);
const report = (whats: string[], at = now) => ({ checkedAt: new Date(at.getTime() - 30 * 60_000).toISOString(), problems: whats.map((what) => ({ area: 'schools' as const, what, action: 'Tell the developer.', count: 2, examples: ['MPMB-SECRET-1'] })) });
const none = { kinds: [], sentAt: null };

test('nothing wrong, nothing sent; a new problem is sent once, with no reference in it', () => {
  assert.equal(healthAlert(report([]), none, now).alert, null);
  const first = healthAlert(report(['A']), none, now);
  assert.match(first.alert!.text, /Schools study: A \(2\)/);
  assert.ok(!JSON.stringify(first).includes('MPMB-SECRET'));
  assert.equal(healthAlert(report(['A'], later(1)), first.state, later(1)).alert, null, 'the same problem an hour later');
  assert.ok(healthAlert(report(['A', 'B'], later(1)), first.state, later(1)).alert, 'another kind');
  assert.match(healthAlert(report(['A'], later(169)), first.state, later(169)).alert!.text, /still open/, 'a week later');
});

test('all well again is said once', () => {
  const back = healthAlert(report([]), { kinds: ['A'], sentAt: now.toISOString() }, now);
  assert.match(back.alert!.subject, /all well/);
  assert.equal(healthAlert(report([]), back.state, now).alert, null);
});

test('a check that has stopped, or never ran, is itself the problem, and hides nothing already known', () => {
  const old = { checkedAt: later(-4).toISOString(), problems: [] };
  const a = healthAlert(old, { kinds: ['A'], sentAt: later(-10).toISOString() }, now);
  assert.deepEqual(a.state.kinds, ['A', STOPPED]);
  assert.match(a.alert!.text, /stopped running/);
  assert.equal(healthAlert(old, a.state, later(1)).alert, null);
  assert.ok(healthAlert(null, none, now).alert);
  assert.ok(healthAlert({ checkedAt: 'nonsense', problems: [] }, none, now).alert);
});
