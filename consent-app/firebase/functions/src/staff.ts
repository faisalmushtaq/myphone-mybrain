import { FieldValue, getFirestore, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { redactOptedOutPupils } from './schoolRedact.js';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { createHash, timingSafeEqual } from 'node:crypto';
import { applyBookingRules, bookingFrom, dailyMessagesOffFor, bookingsOf, bookingState, liveRules, loadBookingRules, RULE_LIMITS, bookingView, cancelVisits, contactOf, notifyVisits, placeVisits, toDate, visitWindow, type BookingState, type Contact, type Visit } from './booking.js';
import { dailyPlan } from './dailyMessages.js';
import { groupOf, labBooking, schools } from './forms.js';
import { normaliseCode, notUsedOf, phaseCountsOf, toIso } from './lab.js';
import { participantLinks, schoolUploadLink } from './links.js';
import { sendMail, settingsFromEnv } from './mail.js';
import { exportBucketName } from './export.js';
import { nameKey, optOutFor, optOutsOf } from './exportUpn.js';
import { reminderPlan } from './familyReminders.js';
import { dashboardOf } from './dashboard.js';
import { countFailure, schoolBySlug, setSchoolPassword } from './schoolUpload.js';
import { readSecret } from './secrets.js';
import { sendSms, smsReady, ukMobile } from './sms.js';
import { isObj } from './validate.js';
import { notifyWaitlist, readRecruitment, setRecruitment, waitingList } from './recruitment.js';
import { usageSummary } from './usage.js';
import { exportResearchDataset, getScreenshotDetail, listResearchCatalog, saveResearchEdits } from './researchData.js';

/**
 * The research team's page (myphonemybrain.com/dashboard/; /staff/ until 20 November 2026), behind the
 * staff key: a long random password kept in Secret Manager
 * (scripts/set-staff-key.sh makes it), shared only within the team. One
 * callable, staffApi, does everything the page needs:
 *
 *   overview        the lab slots and bookings from a fortnight ago onwards, whether email and texts are set up, and when the data export last ran
 *   add-slots       new times (one, or a batch the page builds from a pattern)
 *   update-slot     open or close a time, change its places, place name or note
 *   delete-slot     remove a time nobody has booked
 *   book-for        book one visit for a participant, or move it (no notice, window or data checks)
 *   cancel-booking  cancel one visit, telling the participant or not
 *   mark-booking    attended, missed, or back to booked
 *   resend          send the confirmation of a participant's visits again
 *   participants    everyone in the break study, with where they stand
 *   participant     one participant: files, check-ins, stories, visits, contact, messages, their links
 *   pause-messages  stop (or restart) the automatic reminders and messages for someone
 *   schools         each school's upload page, whether it has a password, and what it has sent
 *   school-password a new password for a school's upload page, shown once
 *   school-revoke   close a school's upload page
 *   opt-outs        the opt-outs from the workshop parents have emailed, as logged here
 *   add-opt-out     log one opt-out email (the export flags the young person everywhere)
 *   cancel-opt-out  undo one, for a parent who changes their mind (kept, marked cancelled)
 *   test-message    send a test email and text, to check they arrive
 *   usage           how people use the website: pages, parts read, form steps reached, where they stop and what they get stuck on
 */

const REGION = 'europe-west2';
const callOptions = { region: REGION, memory: '512MiB' as const, timeoutSeconds: 120, enforceAppCheck: process.env.MPMB_ENFORCE_APP_CHECK === 'true' };
const FAILURES_PER_HOUR = 10;
const DOC_ID = /^[A-Za-z0-9]{1,40}$/;
const DAY = 86_400_000;

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Lets the call through only with the staff key; after too many wrong keys from one browser, nothing is checked for an hour. */
async function checkStaff(db: Firestore, uid: string, key: unknown): Promise<void> {
  if (!(await countFailure(db, `staff-fail-${uid}`, FAILURES_PER_HOUR, false))) throw new HttpsError('failed-precondition', 'Too many wrong staff keys from this browser. Please wait an hour.');
  const secret = await readSecret(process.env.MPMB_STAFF_SECRET?.trim() || 'mpmb-staff-key');
  if (!secret) throw new HttpsError('failed-precondition', 'The staff key is not set up yet. Run consent-app/firebase/scripts/set-staff-key.sh once in Cloud Shell.');
  const ok = typeof key === 'string' && key.length <= 200 && timingSafeEqual(digest(key.trim()), digest(secret));
  if (!ok) {
    await countFailure(db, `staff-fail-${uid}`, FAILURES_PER_HOUR, true);
    throw new HttpsError('permission-denied', 'That staff key is not right.');
  }
}

const bad = (message: string) => new HttpsError('invalid-argument', message);
const docId = (v: unknown, what: string) => {
  if (typeof v !== 'string' || !DOC_ID.test(v)) throw bad(`The ${what} is malformed.`);
  return v;
};
const codeOf = (v: unknown) => {
  const code = normaliseCode(v);
  if (!code) throw bad('That is not a participant ID (MP and twelve letters and digits).');
  return code;
};

function slotRow(id: string, d: DocumentData) {
  return { slotId: id, start: toDate(d.start).toISOString(), end: toDate(d.end).toISOString(), visit: d.visit === 1 || d.visit === 2 ? d.visit : null, capacity: Number(d.capacity ?? 1), booked: Number(d.booked ?? 0), status: d.status === 'closed' ? 'closed' : 'open', location: typeof d.location === 'string' ? d.location : null, note: typeof d.note === 'string' ? d.note : null };
}

function bookingRow(id: string, d: DocumentData, contact: Contact | null) {
  const b = bookingFrom(id, d);
  return { ...bookingView(b, new Date()), participantCode: b.participantCode, bookedAt: b.bookedAt.toISOString(), bookedBy: d.bookedBy ?? null, cancelledBy: d.cancelledBy ?? null, cancelReason: d.cancelReason ?? null, confirmation: plainOf(d.confirmation), reminders: plainOf(d.reminders), contact };
}

/** Firestore values as plain JSON for the page (times as ISO strings). */
function plainOf(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const iso = toIso(value);
  if (iso && typeof value !== 'string') return iso;
  if (Array.isArray(value)) return value.map(plainOf);
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainOf(v)]));
  return value;
}

export interface NewSlot {
  start: string;
  minutes: number;
  capacity: number;
  visit: Visit | null;
  location: string | null;
  note: string | null;
}

export function validateNewSlots(input: unknown, now = new Date()): { slots: NewSlot[]; problems: string[] } {
  const problems: string[] = [];
  if (!Array.isArray(input) || !input.length) return { slots: [], problems: ['No times to add.'] };
  if (input.length > 300) return { slots: [], problems: ['At most 300 times at once.'] };
  const slots: NewSlot[] = [];
  input.forEach((s, i) => {
    const n = i + 1;
    if (!isObj(s)) return problems.push(`Time ${n} is malformed.`);
    const start = typeof s.start === 'string' ? new Date(s.start) : new Date(Number.NaN);
    if (Number.isNaN(start.getTime())) return problems.push(`Time ${n} has no valid start.`);
    if (start.getTime() < now.getTime()) return problems.push(`Time ${n} (${start.toISOString()}) is in the past.`);
    if (start.getTime() > now.getTime() + 400 * DAY) return problems.push(`Time ${n} is more than a year ahead.`);
    const minutes = Number(s.minutes ?? labBooking.minutes);
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 600) return problems.push(`Time ${n} needs a length between 15 minutes and 10 hours.`);
    // Within lab hours, UK time: started at 09:00 or later and over by 17:00.
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: labBooking.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(start);
    const [hh, mm] = clock.split(':').map(Number);
    const { from, until } = labBooking.labHours;
    if (hh! * 60 + mm! < from * 60 || hh! * 60 + mm! + minutes > until * 60) return problems.push(`Time ${n} (${clock} UK time, ${minutes} minutes) is outside lab hours: visits run between ${String(from).padStart(2, '0')}:00 and ${until}:00.`);
    const capacity = Number(s.capacity ?? 1);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) return problems.push(`Time ${n} needs between 1 and 20 places.`);
    const visit = s.visit === 1 || s.visit === 2 ? s.visit : s.visit === null || s.visit === undefined ? null : Number.NaN;
    if (Number.isNaN(visit)) return problems.push(`Time ${n} names an unknown visit.`);
    const location = typeof s.location === 'string' && s.location.trim() ? s.location.trim().slice(0, 200) : null;
    const note = typeof s.note === 'string' && s.note.trim() ? s.note.trim().slice(0, 500) : null;
    slots.push({ start: start.toISOString(), minutes, capacity, visit: visit as Visit | null, location, note });
  });
  return { slots, problems };
}

/** When the hourly export last finished, from its manifest.json (export.ts); null if it cannot be read, so the page still opens. */
async function lastExportAt(): Promise<string | null> {
  try {
    const [buffer] = await getStorage().bucket(exportBucketName()).file('manifest.json').download();
    const at = (JSON.parse(buffer.toString('utf8')) as { exportedAt?: unknown }).exportedAt;
    return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

async function overview(db: Firestore) {
  const now = new Date();
  const from = new Date(now.getTime() - 14 * DAY);
  const [slotSnap, bookingSnap, exportedAt] = await Promise.all([db.collection('labSlots').where('start', '>=', from).orderBy('start').limit(2000).get(), db.collection('labBookings').where('start', '>=', from).orderBy('start').limit(2000).get(), lastExportAt()]);
  const codes = Array.from(new Set(bookingSnap.docs.map((d) => String(d.data().participantCode))));
  const contacts = new Map(await Promise.all(codes.map(async (c) => [c, await contactOf(db, c)] as const)));
  return {
    now: now.toISOString(),
    slots: slotSnap.docs.map((d) => slotRow(d.id, d.data())),
    bookings: bookingSnap.docs.map((d) => bookingRow(d.id, d.data(), contacts.get(String(d.data().participantCode)) ?? null)),
    ready: { email: Boolean(settingsFromEnv()), sms: await smsReady() },
    lastExportAt: exportedAt,
    rules: { minutes: labBooking.minutes, minNoticeHours: liveRules.minNoticeHours, changeUntilHours: liveRules.changeUntilHours, defaults: { minNoticeHours: labBooking.minNoticeHours, changeUntilHours: labBooking.changeUntilHours }, limits: RULE_LIMITS, visit2AfterDays: labBooking.visit2AfterDays, location: labBooking.location.name, messages: dailyPlan(new Date(), null).map((m) => ({ id: m.id, day: m.day })), reminders: labBooking.reminders },
  };
}

/** For a visit still to book while the other stands: the days it can be on (30 to 35 days from the other), as the participant would be offered. */
function windowsOf(state: BookingState, now: Date): Partial<Record<Visit, { from: string; to: string }>> {
  const out: Partial<Record<Visit, { from: string; to: string }>> = {};
  for (const v of state.toBook) {
    const other = state.active[v === 1 ? 2 : 1];
    if (other) out[v] = visitWindow(v, other.start, now);
  }
  return out;
}

async function participantDetail(db: Firestore, code: string) {
  const ref = db.collection('labParticipants').doc(code);
  const p = (await ref.get()).data();
  const bookings = await bookingsOf(db, code);
  const bookingDocs = await db.collection('labBookings').where('participantCode', '==', code).get();
  const contact = await contactOf(db, code);
  const reminder = (await db.collection('labReminders').doc(code).get()).data();
  const state = bookingState(p, bookings, new Date());
  return {
    participantCode: code,
    group: groupOf(p),
    exists: Boolean(p?.consentId),
    consentedAt: toIso(p?.consentedAt),
    phases: p ? phaseCountsOf(p) : null,
    platformsNotUsed: p ? notUsedOf(p) : [],
    checkIns: Number(p?.checkInCount ?? 0),
    lastCheckInAt: toIso(p?.lastCheckInAt),
    stories: plainOf(p?.storyCounts) ?? {},
    missing: state.missing,
    toBook: state.toBook,
    windows: windowsOf(state, new Date()),
    bookings: bookingDocs.docs.map((d) => bookingRow(d.id, d.data(), null)).sort((a, b) => a.start.localeCompare(b.start)),
    contact,
    progressEmail: typeof reminder?.email === 'string' ? reminder.email : null,
    messages: plainOf(p?.messages) ?? {},
    messagesPaused: Boolean(p?.messagesPaused),
    dailyMessagesOff: dailyMessagesOffFor(p),
    /** Who chose: the participant, staff, or nobody yet (the default). */
    dailyMessagesBy: typeof p?.dailyMessagesOff === 'boolean' ? (p.dailyMessagesOffBy === 'staff' ? 'staff' : 'participant') : 'default',
    links: participantLinks(code, groupOf(p)),
  };
}

async function participantsList(db: Firestore) {
  const now = new Date();
  const [participants, bookings] = await Promise.all([db.collection('labParticipants').get(), db.collection('labBookings').get()]);
  const byCode = new Map<string, ReturnType<typeof bookingFrom>[]>();
  for (const d of bookings.docs) {
    const b = bookingFrom(d.id, d.data());
    byCode.set(b.participantCode, [...(byCode.get(b.participantCode) ?? []), b]);
  }
  return participants.docs
    .filter((d) => d.data().consentId)
    .map((d) => {
      const p = d.data();
      const state = bookingState(p, byCode.get(d.id) ?? [], now);
      const phases = phaseCountsOf(p);
      return {
        participantCode: d.id,
        group: groupOf(p),
        consentedAt: toIso(p.consentedAt),
        pre: phases.pre,
        mid: phases.mid,
        post: phases.post,
        checkIns: Number(p.checkInCount ?? 0),
        stories: plainOf(p.storyCounts) ?? {},
        visit1: state.active[1] ? { start: state.active[1].start.toISOString(), status: state.active[1].status } : null,
        visit2: state.active[2] ? { start: state.active[2].start.toISOString(), status: state.active[2].status } : null,
        toBook: state.toBook,
        missing: state.missing,
        messagesPaused: Boolean(p.messagesPaused),
        dailyMessagesOff: dailyMessagesOffFor(p),
      };
    })
    .sort((a, b) => String(b.consentedAt).localeCompare(String(a.consentedAt)));
}

export interface NewOptOut {
  firstName: string;
  lastName: string;
  dateOfBirth: string | null;
  schoolId: string;
  yearGroup: string;
  className: string;
  parentName: string;
  receivedOn: string;
  afterWorkshop: boolean;
  /** What the parent asked for (19 October 2026): out of the workshop and the study, or the workshop with their child's data not used. */
  kind: OptOutKind;
  notes: string;
}

export type OptOutKind = 'workshop-and-data' | 'data-only';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** An opt-out email as the team logs it: the young person's names and school are needed to find them; the rest helps. */
export function validateOptOut(input: unknown, now = new Date()): { optOut: NewOptOut | null; problems: string[] } {
  const problems: string[] = [];
  if (!isObj(input)) return { optOut: null, problems: ['The opt-out is malformed.'] };
  const optOut: NewOptOut = {
    firstName: text(input.firstName, 100),
    lastName: text(input.lastName, 100),
    dateOfBirth: text(input.dateOfBirth, 10) || null,
    schoolId: text(input.schoolId, 40),
    yearGroup: text(input.yearGroup, 20),
    className: text(input.className, 40),
    parentName: text(input.parentName, 100),
    receivedOn: text(input.receivedOn, 10) || now.toISOString().slice(0, 10),
    afterWorkshop: input.afterWorkshop === true,
    kind: input.kind === 'data-only' ? 'data-only' : 'workshop-and-data',
    notes: text(input.notes, 500),
  };
  if (input.kind !== undefined && input.kind !== 'data-only' && input.kind !== 'workshop-and-data') problems.push('Choose what the parent asked for.');
  if (!optOut.firstName || !optOut.lastName) problems.push('Enter the young person’s first and last name, as in the email.');
  if (!schools.some((x) => x.id === optOut.schoolId)) problems.push('Choose the school.');
  if (optOut.dateOfBirth && (!ISO_DAY.test(optOut.dateOfBirth) || Number.isNaN(Date.parse(optOut.dateOfBirth)))) problems.push('The date of birth is not a date.');
  if (!ISO_DAY.test(optOut.receivedOn) || Number.isNaN(Date.parse(optOut.receivedOn)) || optOut.receivedOn > now.toISOString().slice(0, 10)) problems.push('The date the email arrived is not a date in the past.');
  return { optOut: problems.length ? null : optOut, problems };
}

/** Every logged opt-out, newest first, with whether a family record on the website names the same young person. */
async function optOutsList(db: Firestore) {
  const [optOuts, participants] = await Promise.all([db.collection('optOuts').get(), db.collection('participants').get()]);
  const records = participants.docs.map((d) => d.data());
  return optOuts.docs
    .map((d) => {
      const o = d.data();
      const onWebsite = records.some((p) => p.schoolId === o.schoolId && nameKey(p.firstName) === nameKey(o.firstName) && nameKey(p.lastName) === nameKey(o.lastName));
      return {
        optOutId: d.id,
        firstName: String(o.firstName ?? ''),
        lastName: String(o.lastName ?? ''),
        dateOfBirth: o.dateOfBirth ?? null,
        schoolId: String(o.schoolId ?? ''),
        schoolName: schools.find((x) => x.id === o.schoolId)?.name ?? String(o.schoolId ?? ''),
        yearGroup: String(o.yearGroup ?? ''),
        className: String(o.className ?? ''),
        parentName: String(o.parentName ?? ''),
        receivedOn: String(o.receivedOn ?? ''),
        afterWorkshop: Boolean(o.afterWorkshop),
        kind: o.kind === 'data-only' ? 'data-only' : 'workshop-and-data',
        notes: String(o.notes ?? ''),
        status: o.status === 'cancelled' ? 'cancelled' : 'active',
        cancelReason: o.cancelReason ?? null,
        recordedAt: toIso(o.recordedAt),
        onWebsite,
      };
    })
    .sort((a, b) => b.receivedOn.localeCompare(a.receivedOn) || String(b.recordedAt).localeCompare(String(a.recordedAt)));
}

/**
 * The schools study's family records that are not finished (16 October 2026): the screen time could still come and hasn't.
 * With the parent's contact details, what is missing, the reminders sent and the link that finishes it, so the team can
 * contact the family themselves. Finished records, a no, and young people deciding alone are left out.
 */
async function familiesList(db: Firestore) {
  const [submissions, participants, assents, optOuts] = await Promise.all([
    db.collection('submissions').where('kind', '==', 'consent').get(),
    db.collection('participants').get(),
    db.collection('assents').get(),
    db.collection('optOuts').get(),
  ]);
  const people = new Map(participants.docs.map((d) => [d.id, d.data()]));
  const assentBy = new Map(assents.docs.map((d) => [d.id, d.data()]));
  const outs = optOutsOf(optOuts.docs.map((d) => ({ id: d.id, data: d.data() })));
  const rows = [];
  for (const d of submissions.docs) {
    const sub = d.data();
    const assent = sub.assentId ? assentBy.get(String(sub.assentId)) : undefined;
    const plan = reminderPlan(sub, typeof assent?.status === 'string' ? assent.status : null, Date.now(), (sub.reminders ?? []).some((r: { kind?: string }) => r.kind === 'screen-time-on'));
    if (!plan) continue;
    const p = people.get(String(sub.participantId)) ?? {};
    const reminders = ((sub.reminders ?? []) as { at?: unknown; outcome?: string; kind?: string; channel?: string }[]).filter((r) => r.channel);
    rows.push({
      referenceCode: d.id,
      startedAt: toIso(sub.createdAt),
      schoolName: schools.find((x) => x.id === p.schoolId)?.name ?? String(p.schoolId ?? ''),
      yearGroup: String(p.yearGroup ?? ''),
      childName: `${String(p.firstName ?? '')} ${String(p.lastName ?? '')}`.trim(),
      parentName: String(p.guardian?.fullName ?? ''),
      relationship: String(p.guardian?.relationship ?? ''),
      phone: p.guardian?.phone ?? null,
      email: p.guardian?.email ?? null,
      missing: plan.kind,
      linkOpened: Boolean(sub.youngLinkFirstOpenedAt),
      screenTimeOff: Boolean(sub.screenTimeOffAt),
      reminders: reminders.map((r) => ({ at: toIso(r.at), outcome: String(r.outcome ?? ''), channel: String(r.channel ?? ''), kind: String(r.kind ?? '') })),
      nextReminderAt: toIso(sub.reminderDueAt),
      link: plan.link,
      optedOut: Boolean(optOutFor(p, outs)),
    });
  }
  return rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

async function schoolsList(db: Firestore) {
  const [access, uploads] = await Promise.all([db.collection('schoolUploadAccess').get(), db.collection('schoolUploads').get()]);
  const accessBy = new Map(access.docs.map((d) => [d.id, d.data()]));
  return schools.map((s) => {
    const a = accessBy.get(s.slug);
    return {
      slug: s.slug,
      id: s.id,
      name: s.name,
      link: schoolUploadLink(s.slug),
      password: a?.active ? 'set' : a ? 'revoked' : 'none',
      setAt: toIso(a?.setAt),
      uploads: uploads.docs
        .filter((u) => u.data().schoolSlug === s.slug)
        .map((u) => ({ uploadId: u.id, receivedAt: toIso(u.data().receivedAt), fileName: u.data().fileName, pupils: Number(u.data().pupilCount ?? 0), valid: Number(u.data().validUpns ?? 0), problems: Array.isArray(u.data().problems) ? u.data().problems.length : 0, manual: u.data().needsManualReading === true, uploader: plainOf(u.data().uploader) }))
        .sort((x, y) => String(y.receivedAt).localeCompare(String(x.receivedAt))),
    };
  });
}

export const staffApi = onCall(callOptions, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please try again.');
  const data = (isObj(request.data) ? request.data : {}) as Record<string, unknown>;
  const db = getFirestore();
  await checkStaff(db, uid, data.staffKey);
  await loadBookingRules(db);
  const action = String(data.action ?? '');
  const now = new Date();
  switch (action) {
    case 'overview':
      return overview(db);

    case 'add-slots': {
      const { slots, problems } = validateNewSlots(data.slots, now);
      if (problems.length) throw new HttpsError('invalid-argument', problems[0], { problems });
      // The same start at the same place twice is a double click, not two rooms: skipped.
      const starts = slots.map((s) => new Date(s.start).getTime());
      const existing = await db.collection('labSlots').where('start', '>=', new Date(Math.min(...starts))).where('start', '<=', new Date(Math.max(...starts))).get();
      const taken = new Set(existing.docs.map((d) => `${toDate(d.data().start).toISOString()}|${d.data().location ?? ''}`));
      const batch = db.batch();
      const created: string[] = [];
      let skipped = 0;
      for (const s of slots) {
        const key = `${s.start}|${s.location ?? ''}`;
        if (taken.has(key)) {
          skipped += 1;
          continue;
        }
        taken.add(key);
        const ref = db.collection('labSlots').doc();
        const start = new Date(s.start);
        batch.set(ref, { start, end: new Date(start.getTime() + s.minutes * 60_000), visit: s.visit, capacity: s.capacity, booked: 0, bookingIds: [], location: s.location, note: s.note, status: 'open', createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        created.push(ref.id);
      }
      await batch.commit();
      logger.info('Lab slots added', { created: created.length, skipped });
      return { created: created.length, skipped };
    }

    case 'update-slot': {
      const ref = db.collection('labSlots').doc(docId(data.slotId, 'time'));
      return db.runTransaction(async (tx) => {
        const slot = (await tx.get(ref)).data();
        if (!slot) throw new HttpsError('not-found', 'That time was not found.');
        const patch: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
        if (data.status === 'open' || data.status === 'closed') patch.status = data.status;
        if (data.capacity !== undefined) {
          const capacity = Number(data.capacity);
          if (!Number.isInteger(capacity) || capacity < Number(slot.booked ?? 0) || capacity > 20) throw bad(`Places must be a whole number from ${Math.max(1, Number(slot.booked ?? 0))} (already booked) to 20.`);
          patch.capacity = capacity;
        }
        if (data.location !== undefined) patch.location = typeof data.location === 'string' && data.location.trim() ? data.location.trim().slice(0, 200) : null;
        if (data.note !== undefined) patch.note = typeof data.note === 'string' && data.note.trim() ? data.note.trim().slice(0, 500) : null;
        if (data.visit !== undefined) patch.visit = data.visit === 1 || data.visit === 2 ? data.visit : null;
        tx.update(ref, patch);
        return { ok: true };
      });
    }

    case 'delete-slot': {
      const ref = db.collection('labSlots').doc(docId(data.slotId, 'time'));
      return db.runTransaction(async (tx) => {
        const slot = (await tx.get(ref)).data();
        if (!slot) throw new HttpsError('not-found', 'That time was not found.');
        if (Number(slot.booked ?? 0) > 0) throw new HttpsError('failed-precondition', 'Someone is booked into this time. Cancel or move their booking first, or close the time instead.');
        tx.delete(ref);
        return { ok: true };
      });
    }

    case 'book-for': {
      const code = codeOf(data.participantCode);
      const visit = data.visit === 2 ? 2 : data.visit === 1 ? 1 : null;
      if (!visit) throw bad('Choose the visit.');
      // A visit already booked moves to the new time.
      const result = await placeVisits(db, { code, choices: [{ visit, slotId: docId(data.slotId, 'time') }], by: 'staff', uid, client: null }, now);
      const current = await contactOf(db, code);
      const email = typeof data.email === 'string' && data.email.trim() ? data.email.trim() : current.email;
      const mobile = typeof data.mobile === 'string' && data.mobile.trim() ? ukMobile(data.mobile) : current.mobile;
      if (typeof data.mobile === 'string' && data.mobile.trim() && !mobile) throw bad('That is not a UK mobile number.');
      const contact: Contact = { email, mobile, smsReminders: typeof data.smsReminders === 'boolean' ? data.smsReminders && Boolean(mobile) : current.smsReminders && Boolean(mobile) };
      if (email !== current.email || mobile !== current.mobile || contact.smsReminders !== current.smsReminders) await db.collection('labContacts').doc(code).set({ participantCode: code, ...contact, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      const kind = result.replaced.length ? 'moved' : 'booked';
      const outcome = data.notify === false ? { email: 'not-asked', sms: 'not-asked' } : await notifyVisits(kind, result.standing, contact, { changed: result.booked.map((b) => b.id), byTeam: true });
      const [booking] = result.booked;
      await db.collection('labBookings').doc(booking.id).set({ confirmation: { at: new Date(), ...outcome } }, { merge: true });
      logger.info(kind === 'moved' ? 'Lab visit moved by the team' : 'Lab visit booked by the team', { participantCode: code, bookingId: booking.id, visit, ...outcome });
      return { bookingId: booking.id, kind, ...outcome };
    }

    case 'cancel-booking': {
      const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim().slice(0, 300) : null;
      const [cancelled] = await cancelVisits(db, { code: null, bookingIds: [docId(data.bookingId, 'booking')], by: 'staff', reason }, now);
      const outcome = data.notify === false ? { email: 'not-asked', sms: 'not-asked' } : await notifyVisits('cancelled', [cancelled], await contactOf(db, cancelled.participantCode), { byTeam: true, reason: reason ?? undefined });
      await db.collection('labBookings').doc(cancelled.id).set({ cancellation: { at: new Date(), ...outcome } }, { merge: true });
      return { ok: true, ...outcome };
    }

    case 'mark-booking': {
      const status = data.status;
      if (status !== 'attended' && status !== 'missed' && status !== 'booked') throw bad('Mark it attended, missed, or booked.');
      const ref = db.collection('labBookings').doc(docId(data.bookingId, 'booking'));
      const b = (await ref.get()).data();
      if (!b) throw new HttpsError('not-found', 'That booking was not found.');
      if (b.status === 'cancelled') throw new HttpsError('failed-precondition', 'That booking was cancelled.');
      await ref.set({ status, markedAt: now, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { ok: true };
    }

    case 'resend': {
      const snap = await db.collection('labBookings').doc(docId(data.bookingId, 'booking')).get();
      if (!snap.exists) throw new HttpsError('not-found', 'That booking was not found.');
      const b = bookingFrom(snap.id, snap.data()!);
      if (b.status !== 'booked') throw new HttpsError('failed-precondition', 'Only a standing booking can be confirmed again.');
      // The confirmation lists every visit still to come, as the first one did.
      const visits = (await bookingsOf(db, b.participantCode)).filter((x) => x.id === b.id || (x.status === 'booked' && x.end.getTime() > now.getTime()));
      const outcome = await notifyVisits('booked', visits, await contactOf(db, b.participantCode));
      await Promise.all(visits.map((x) => db.collection('labBookings').doc(x.id).set({ resent: FieldValue.arrayUnion({ at: now, ...outcome }) }, { merge: true })));
      return outcome;
    }

    case 'participants':
      return { participants: await participantsList(db) };

    case 'participant':
      return participantDetail(db, codeOf(data.participantCode));

    case 'set-booking-rules': {
      // How much notice online booking needs, and how close to a visit it can still be changed online (9 November 2026).
      const hours = (v: unknown) => Number.isInteger(v) && (v as number) >= RULE_LIMITS.min && (v as number) <= RULE_LIMITS.max;
      if (!hours(data.minNoticeHours) || !hours(data.changeUntilHours)) throw bad(`Hours must be whole numbers from ${RULE_LIMITS.min} to ${RULE_LIMITS.max}.`);
      const stored = { minNoticeHours: data.minNoticeHours as number, changeUntilHours: data.changeUntilHours as number };
      await db.collection('meta').doc('labBookingRules').set({ ...stored, updatedAt: FieldValue.serverTimestamp() });
      applyBookingRules(stored);
      return overview(db);
    }

    // Only the everyday messages (16 November 2026), for someone who asked by email: the check-ins and visit reminders still go.
    case 'daily-messages': {
      const code = codeOf(data.participantCode);
      const off = Boolean(data.off);
      await db.collection('labParticipants').doc(code).set({ dailyMessagesOff: off, dailyMessagesOffAt: off ? now : null, dailyMessagesOffBy: 'staff', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { ok: true, dailyMessagesOff: off };
    }

    case 'pause-messages': {
      const code = codeOf(data.participantCode);
      await db.collection('labParticipants').doc(code).set({ messagesPaused: Boolean(data.paused), messagesPausedAt: data.paused ? now : null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { ok: true, messagesPaused: Boolean(data.paused) };
    }

    case 'recruitment':
      return { ...(await readRecruitment(db)), waiting: await waitingList(db) };

    case 'set-recruitment': {
      if (data.group !== 'break' && data.group !== 'control') throw bad('Unknown group.');
      return { ...(await setRecruitment(db, data.group, data.paused, data.message, 'dashboard')), waiting: await waitingList(db) };
    }

    case 'notify-waitlist': {
      if (data.group !== 'break' && data.group !== 'control') throw bad('Unknown group.');
      const result = await notifyWaitlist(db, data.group);
      return { ...(await readRecruitment(db)), waiting: await waitingList(db), result };
    }

    case 'remove-waiting': {
      if (typeof data.id !== 'string' || !/^[a-f0-9]{32}$/.test(data.id)) throw bad('Unknown entry.');
      await db.collection('labWaitlist').doc(data.id).delete();
      return { ...(await readRecruitment(db)), waiting: await waitingList(db) };
    }

    case 'schools':
      return { schools: await schoolsList(db) };

    case 'school-password': {
      const school = schoolBySlug(data.school);
      if (!school) throw bad('Unknown school.');
      return setSchoolPassword(db, school);
    }

    case 'school-revoke': {
      const school = schoolBySlug(data.school);
      if (!school) throw bad('Unknown school.');
      await db.collection('schoolUploadAccess').doc(school.slug).set({ active: false, revokedAt: now }, { merge: true });
      return { ok: true };
    }

    case 'dashboard': {
      // With the last data health check (health.ts, run with the hourly export).
      const [counts, health] = await Promise.all([dashboardOf(db), db.collection('health').doc('latest').get()]);
      return { ...counts, health: health.data() ?? null };
    }

    case 'families':
      return { families: await familiesList(db) };

    case 'opt-outs':
      return { optOuts: await optOutsList(db), schools: schools.map((x) => ({ id: x.id, name: x.name })) };

    case 'add-opt-out': {
      const { optOut, problems } = validateOptOut(data.optOut, now);
      if (!optOut) throw new HttpsError('invalid-argument', problems[0], { problems });
      const ref = db.collection('optOuts').doc();
      await ref.set({ ...optOut, status: 'active', recordedAt: FieldValue.serverTimestamp(), recordedBy: 'staff' });
      logger.info('Opt-out logged', { optOutId: ref.id, schoolId: optOut.schoolId, afterWorkshop: optOut.afterWorkshop });
      // The pupil's extra class-list details go at once (schoolRedact.ts), not just at the next hourly export.
      await redactOptedOutPupils(db);
      return { optOutId: ref.id };
    }

    case 'cancel-opt-out': {
      const ref = db.collection('optOuts').doc(docId(data.optOutId, 'opt-out'));
      const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim().slice(0, 300) : null;
      return db.runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data();
        if (!current) throw new HttpsError('not-found', 'That opt-out was not found.');
        tx.update(ref, { status: 'cancelled', cancelReason: reason, cancelledAt: now });
        return { ok: true };
      });
    }

    case 'usage':
      return usageSummary(db, Number(data.days ?? 30), now);
    case 'test-message': {
      const email = typeof data.email === 'string' && data.email.trim() ? data.email.trim() : null;
      const mobile = typeof data.mobile === 'string' && data.mobile.trim() ? data.mobile.trim() : null;
      if (!email && !mobile) throw bad('Enter an email address or a mobile number to test.');
      return {
        email: email ? await sendMail({ to: email, subject: 'MyPhone/MyBrain: test email', text: 'This is a test from the MyPhone/MyBrain dashboard. Booking confirmations and reminders will arrive like this.' }) : null,
        sms: mobile ? await sendSms(mobile, 'MyPhone/MyBrain: this is a test text from the dashboard. Reminders will arrive like this.') : null,
      };
    }
    case 'research-catalog':
      return listResearchCatalog(db, data.study);

    case 'research-screenshot':
      return getScreenshotDetail(db, {
        study: data.study,
        participantId: data.participantId,
        sessionId: data.sessionId,
        filename: data.filename,
        reextract: data.reextract,
      });

    case 'research-save':
      return saveResearchEdits(db, uid, {
        study: data.study,
        participantId: data.participantId,
        sessionId: data.sessionId,
        filename: data.filename,
        fields: data.fields,
        notes: data.notes,
      });

    case 'research-export':
      return exportResearchDataset(db, {
        study: data.study,
        participantId: data.participantId,
        participantIds: data.participantIds,
      });

    default:
      throw bad('Unknown action.');
  }
});
