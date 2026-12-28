import assert from 'node:assert/strict';
import { test } from 'node:test';
import { siteAlert } from './siteWatch.js';

const now = new Date('2026-12-28T12:00:00Z');
const later = (h: number) => new Date(now.getTime() + h * 3600_000);
const ok = { name: 'page /' };
const bad = (name: string) => ({ name, problem: 'answered 500' });

test('an outage is one email, more breaking is another, then one a day, then all clear once', () => {
  assert.equal(siteAlert([ok], { failing: [], sentAt: null }, now).alert, null);
  const first = siteAlert([ok, bad('sign-in')], { failing: [], sentAt: null }, now);
  assert.match(first.alert!.text, /- sign-in: answered 500/);
  assert.equal(siteAlert([bad('sign-in')], first.state, later(0.25)).alert, null);
  assert.ok(siteAlert([bad('sign-in'), bad('uploads')], first.state, later(0.25)).alert);
  assert.ok(siteAlert([bad('sign-in')], first.state, later(24)).alert);
  const back = siteAlert([ok], first.state, later(1));
  assert.match(back.alert!.subject, /working again/);
  assert.equal(siteAlert([ok], back.state, later(2)).alert, null);
});
