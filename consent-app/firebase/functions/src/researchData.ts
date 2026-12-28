import { ImageAnnotatorClient } from '@google-cloud/vision';
import { createHash } from 'node:crypto';
import { FieldValue, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError } from 'firebase-functions/v2/https';
import { STAMP_SOURCE } from './exportWrite.js';
import { exportBucketName } from './export.js';
import { isObj } from './validate.js';

export type ResearchStudy = 'schools' | 'break';

export interface ResearchFieldEntry {
  id: string;
  key: string;
  value: string;
  originalValue: string | null;
  source: 'extracted' | 'researcher';
}

export interface ScreenshotMeta {
  study: ResearchStudy;
  participantId: string;
  sessionId: string;
  filename: string;
  run: string;
  sizeBytes: number | null;
  updatedAt: string | null;
  /** Which image is at this name now. */
  version: string;
  hasEdits: boolean;
  editedCount: number;
  lastEditedAt: string | null;
}

export interface ScreenshotDetail extends ScreenshotMeta {
  signedUrl: string;
  signedUrlExpiresAt: string;
  hasExtractedData: boolean;
  ocrEngine: string;
  qualitySummary: Record<string, string>;
  extractedSummary: Record<string, string>;
  fields: ResearchFieldEntry[];
  notes: string;
  lastEditedBy: string | null;
}

const STUDY_ROOT: Record<ResearchStudy, string> = {
  schools: 'schools/donations',
  break: 'social-media-break/donations',
};

const PARTICIPANT_RE = /^sub-[A-Za-z0-9]{1,32}$/;
const SESSION_RE = /^ses-[A-Za-z0-9]{1,20}$/;
const SCREENSHOT_FILE_RE =
  /^sub-[A-Za-z0-9]{1,32}_ses-[A-Za-z0-9]{1,20}_(?:task-[a-z0-9]+_)?run-\d{2}_screenshot\.(?:png|jpe?g)$/i;

const EDIT_COLLECTION = 'researchDataEdits';
const OCR_CACHE_COLLECTION = 'researchDataOcrCache';
const SIGNED_URL_TTL_MS = 5 * 60 * 1000; // 5 minutes

let visionClient: ImageAnnotatorClient | null = null;
function getVisionClient(): ImageAnnotatorClient {
  visionClient ??= new ImageAnnotatorClient({ apiEndpoint: 'eu-vision.googleapis.com' });
  return visionClient;
}

export function parseStudy(v: unknown): ResearchStudy {
  if (v === 'schools' || v === 'break') return v;
  throw new HttpsError('invalid-argument', 'Study must be "schools" or "break".');
}

export function validateParticipantId(v: unknown): string {
  if (typeof v !== 'string' || !PARTICIPANT_RE.test(v)) {
    throw new HttpsError('invalid-argument', 'Invalid participant ID.');
  }
  return v;
}

export function validateSessionId(v: unknown): string {
  if (typeof v !== 'string' || !SESSION_RE.test(v)) {
    throw new HttpsError('invalid-argument', 'Invalid session ID.');
  }
  return v;
}

export function validateScreenshotFilename(v: unknown, participantId: string, sessionId: string): string {
  if (typeof v !== 'string' || !SCREENSHOT_FILE_RE.test(v)) {
    throw new HttpsError('invalid-argument', 'Invalid screenshot filename.');
  }
  if (!v.startsWith(`${participantId}_${sessionId}_`)) {
    throw new HttpsError('invalid-argument', 'Screenshot filename does not match participant or session.');
  }
  if (v.includes('/') || v.includes('\\') || v.includes('..')) {
    throw new HttpsError('invalid-argument', 'Path traversal is not allowed.');
  }
  return v;
}

/** The original a file in the export was copied from, as its stamp says. */
const stampOf = (metadata: { metadata?: Record<string, unknown> | null } | undefined): string | null => {
  const v = metadata?.metadata?.[STAMP_SOURCE];
  return typeof v === 'string' && v ? v : null;
};

/** Whether what is stored was made from the image now at that name (researchCopies.ts). Stored before sources were kept: taken as it is until the next export settles it. */
const isOf = (saved: DocumentData | undefined, source: string | null): boolean => Boolean(saved) && (typeof saved!.source !== 'string' || !source || saved!.source === source);

/** Sent to the browser in place of the original's path, and back with a save. */
const versionOf = (source: string | null): string => (source ? createHash('sha256').update(source).digest('hex').slice(0, 24) : '');

/**
 * Young people whose parent has opted them out (docs/opt-outs.md): nothing of
 * theirs is to be used, so the tool does not list, open or export them.
 * Nothing is deleted: an opt-out that is cancelled brings them back at the
 * next export.
 */
export function optedOutIn(participantsTsv: string): Set<string> {
  return new Set(parseTsv(participantsTsv).filter((r) => r.opted_out === 'true').map((r) => r.participant_id ?? ''));
}

async function optedOut(study: ResearchStudy): Promise<Set<string>> {
  if (study !== 'schools') return new Set();
  const file = getStorage().bucket(exportBucketName()).file(`${STUDY_ROOT[study]}/participants.tsv`);
  if (!(await file.exists())[0]) return new Set();
  return optedOutIn((await file.download())[0].toString('utf8'));
}

async function refuseOptedOut(study: ResearchStudy, participantId: string): Promise<void> {
  if ((await optedOut(study)).has(participantId)) throw new HttpsError('permission-denied', 'This young person has been opted out, so their data is not to be used.');
}

function docKey(study: ResearchStudy, participantId: string, sessionId: string, filename: string): string {
  return `${study}__${participantId}__${sessionId}__${filename}`;
}

function safeObjectPath(study: ResearchStudy, participantId: string, sessionId: string, filename: string): string {
  const root = STUDY_ROOT[study];
  const fullPath = `${root}/sourcedata/${participantId}/${sessionId}/${filename}`;
  if (
    fullPath.includes('/identifying/') ||
    fullPath.includes('/signatures/') ||
    !fullPath.startsWith(`${root}/sourcedata/`)
  ) {
    throw new HttpsError('permission-denied', 'Access to restricted paths is blocked.');
  }
  return fullPath;
}

/** Parse a BIDS TSV string into rows of key -> value. */
function parseTsv(tsvText: string): Record<string, string>[] {
  const lines = tsvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0]!.split('\t').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split('\t');
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      row[h] = (cells[i] ?? '').trim();
    });
    return row;
  });
}

type BehRowMap = Map<string, Record<string, string>>;

async function readSessionBehRows(study: ResearchStudy, participantId: string, sessionId: string): Promise<BehRowMap> {
  const bucket = getStorage().bucket(exportBucketName());
  const root = STUDY_ROOT[study];
  const taskName = study === 'schools' ? 'screentime' : 'donation';
  const behPath = `${root}/${participantId}/${sessionId}/beh/${participantId}_${sessionId}_task-${taskName}_beh.tsv`;
  const byFile: BehRowMap = new Map();
  try {
    const [buf] = await bucket.file(behPath).download();
    const rows = parseTsv(buf.toString('utf8'));
    for (const r of rows) {
      const fn = r.filename ? r.filename.split('/').pop() ?? '' : '';
      if (fn && SCREENSHOT_FILE_RE.test(fn)) {
        byFile.set(fn, r);
      }
    }
  } catch {
    // Missing beh.tsv is handled gracefully.
  }
  return byFile;
}

function qualitySummaryFromBehRow(row: Record<string, string> | undefined): Record<string, string> {
  if (!row) return {};
  const summary: Record<string, string> = {};
  const keys: [string, string][] = [
    ['verdict', 'Quality Verdict'],
    ['apps_visible', 'Apps Visible'],
    ['looks_like_screen', 'Looks Like Screen'],
    ['checked_with_vision', 'Initial Vision Check'],
    ['terms_found', 'Detected Terms'],
    ['reasons', 'Quality Notes'],
  ];
  for (const [col, label] of keys) {
    const val = row[col];
    if (val && val !== 'n/a') summary[label] = val;
  }
  return summary;
}

const DURATION_TOKEN_RE = /\b(?:\d{1,2}\s*(?:h|hr|hrs|hour|hours)\s*\d{0,2}\s*(?:m|min|mins|minutes)?|\d{1,3}\s*(?:m|min|mins|minutes)|\d{1,2}:\d{2})\b/i;

const UI_NOISE_RE =
  /^(?:screen\s*time|digital\s*wellbeing|digital\s*well-?being|today|yesterday|this\s*week|last\s*7\s*days|last\s*week|most\s*used|show\s*categories|show\s*apps|see\s*all\s*activity|see\s*all\s*app.*|app\s*limits|downtime|dashboard|settings|back|edit|all\s*apps|updated\s*today.*|\d{1,2}:\d{2}\s*(?:am|pm)?|\d+%)$/i;

/** Parses raw OCR text from iOS Screen Time / Android Digital Wellbeing screenshots into structured fields. */
export function parseScreenTimeText(rawText: string): ResearchFieldEntry[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/[›>»•|]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const fields: ResearchFieldEntry[] = [];
  const seenKeys = new Set<string>();
  const pushField = (id: string, key: string, value: string) => {
    const cleanKey = key.trim();
    const cleanVal = value.trim();
    if (!cleanKey || !cleanVal) return;
    const norm = `${cleanKey.toLowerCase()}::${cleanVal.toLowerCase()}`;
    if (seenKeys.has(norm)) return;
    seenKeys.add(norm);
    fields.push({
      id,
      key: cleanKey,
      value: cleanVal,
      originalValue: cleanVal,
      source: 'extracted',
    });
  };

  let appIndex = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const next = lines[i + 1] ?? '';
    const prev = i > 0 ? lines[i - 1]! : '';

    // 1. Daily Average
    if (/daily\s*average|daily\s*total/i.test(line)) {
      const m = line.match(DURATION_TOKEN_RE) ?? next.match(DURATION_TOKEN_RE);
      if (m) {
        pushField('ocr_daily_avg', 'Daily Average', m[0].trim());
        continue;
      }
    }

    // 2. Total Screen Time
    if (/total\s*screen\s*time|time\s*on\s*screen|screen\s*time/i.test(line)) {
      const m = line.match(DURATION_TOKEN_RE) ?? next.match(DURATION_TOKEN_RE);
      if (m) {
        pushField('ocr_total_time', 'Total Screen Time', m[0].trim());
        continue;
      }
    }

    // 3. Pickups / Unlocks
    if (/pickups|unlocks/i.test(line)) {
      const num = line.match(/\b(\d{1,4})\b/) ?? next.match(/\b(\d{1,4})\b/) ?? prev.match(/\b(\d{1,4})\b/);
      if (num) {
        const label = /unlocks/i.test(line) ? 'Unlocks' : 'Pickups';
        pushField(`ocr_${label.toLowerCase()}`, label, num[1]!);
        continue;
      }
    }

    // 4. Notifications
    if (/notifications/i.test(line)) {
      const num = line.match(/\b(\d{1,5})\b/) ?? next.match(/\b(\d{1,5})\b/) ?? prev.match(/\b(\d{1,5})\b/);
      if (num) {
        pushField('ocr_notifications', 'Notifications', num[1]!);
        continue;
      }
    }

    // 5. Same-line "App or Category Name + Duration" (e.g. "Social 4h 05m", "Instagram 1h 20m", "Games 2h 40m")
    const durMatch = line.match(DURATION_TOKEN_RE);
    if (durMatch && durMatch.index !== undefined) {
      const duration = durMatch[0].trim();
      const before = line.slice(0, durMatch.index).trim().replace(/[-–:]+$/, '').trim();
      const after = line.slice(durMatch.index + durMatch[0].length).trim();

      if (before && before.length >= 2 && !UI_NOISE_RE.test(before) && !/^\d+$/.test(before)) {
        // Check if this is the top headline total right below "Screen Time"
        if (fields.length === 0 && /screen\s*time|today|this\s*week|last\s*7\s*days/i.test(prev)) {
          pushField('ocr_total_time', 'Total Screen Time', duration);
        } else {
          appIndex += 1;
          pushField(`ocr_app_${appIndex}`, before, duration);
        }
        continue;
      }

      // 6. Duration-only line where app/category name is on the previous or next line
      if (!before && !after) {
        if (/screen\s*time|today|this\s*week|last\s*7\s*days/i.test(prev) && !seenKeys.has(`total screen time::${duration.toLowerCase()}`)) {
          pushField('ocr_total_time', 'Total Screen Time', duration);
          continue;
        }
        if (prev && prev.length >= 2 && !UI_NOISE_RE.test(prev) && !DURATION_TOKEN_RE.test(prev) && !/^\d+$/.test(prev)) {
          appIndex += 1;
          pushField(`ocr_app_${appIndex}`, prev, duration);
          continue;
        }
        if (next && next.length >= 2 && !UI_NOISE_RE.test(next) && !DURATION_TOKEN_RE.test(next) && !/^\d+$/.test(next)) {
          appIndex += 1;
          pushField(`ocr_app_${appIndex}`, next, duration);
          i += 1;
          continue;
        }
      }
    }
  }

  return fields;
}

/** Extracts screen-time text via Cloud Vision (with Firestore caching) and parses structured fields. */
async function extractScreenshotOcr(
  db: Firestore,
  params: {
    study: ResearchStudy;
    participantId: string;
    sessionId: string;
    filename: string;
    objectPath: string;
    source: string | null;
    forceReextract?: boolean;
  },
): Promise<{ fields: ResearchFieldEntry[]; ocrEngine: string; rawText: string }> {
  const id = docKey(params.study, params.participantId, params.sessionId, params.filename);
  const cacheRef = db.collection(OCR_CACHE_COLLECTION).doc(id);

  if (!params.forceReextract) {
    const cached = await cacheRef.get();
    if (cached.exists && isOf(cached.data(), params.source)) {
      const d = cached.data()!;
      const rawText = typeof d.rawText === 'string' ? d.rawText : '';
      const storedFields = Array.isArray(d.fields)
        ? (d.fields as ResearchFieldEntry[])
        : parseScreenTimeText(rawText);
      return {
        fields: storedFields,
        ocrEngine: typeof d.ocrEngine === 'string' ? d.ocrEngine : 'cached-vision',
        rawText,
      };
    }
  }

  // Skip external Vision API in local emulator unless explicitly enabled
  if (process.env.FUNCTIONS_EMULATOR === 'true' && process.env.MPMB_VISION !== 'true') {
    return {
      fields: [],
      ocrEngine: 'emulator-skipped',
      rawText: '',
    };
  }

  try {
    const bucket = getStorage().bucket(exportBucketName());
    const [imageBytes] = await bucket.file(params.objectPath).download();
    const [result] = await getVisionClient().textDetection({ image: { content: imageBytes } });
    const rawText = result.fullTextAnnotation?.text ?? result.textAnnotations?.[0]?.description ?? '';
    const fields = parseScreenTimeText(rawText);

    await cacheRef.set({
      study: params.study,
      participantId: params.participantId,
      sessionId: params.sessionId,
      filename: params.filename,
      source: params.source,
      rawText: rawText.slice(0, 15000),
      fields,
      ocrEngine: 'google-cloud-vision',
      extractedAt: FieldValue.serverTimestamp(),
      extractedAtIso: new Date().toISOString(),
    });

    return {
      fields,
      ocrEngine: 'google-cloud-vision',
      rawText,
    };
  } catch {
    return {
      fields: [],
      ocrEngine: 'vision-unavailable',
      rawText: '',
    };
  }
}

/** Lists all participants and their sessions that have screenshot files in donations/sourcedata/. */
export async function listResearchCatalog(db: Firestore, studyInput: unknown) {
  const study = parseStudy(studyInput);
  const bucket = getStorage().bucket(exportBucketName());
  const prefix = `${STUDY_ROOT[study]}/sourcedata/`;

  const [[files], out] = await Promise.all([bucket.getFiles({ prefix }), optedOut(study)]);
  const editSnap = await db.collection(EDIT_COLLECTION).where('study', '==', study).get();
  const editsByDocId = new Map(editSnap.docs.map((d) => [d.id, d.data()]));

  const participantMap = new Map<string, Map<string, ScreenshotMeta[]>>();

  for (const file of files) {
    const rel = file.name.slice(prefix.length);
    const parts = rel.split('/');
    if (parts.length !== 3) continue;
    const [participantId, sessionId, filename] = parts;
    if (!participantId || !sessionId || !filename) continue;
    if (!PARTICIPANT_RE.test(participantId) || !SESSION_RE.test(sessionId)) continue;
    if (!SCREENSHOT_FILE_RE.test(filename)) continue;
    if (out.has(participantId)) continue;

    const runMatch = filename.match(/_run-(\d{2})_screenshot\./i);
    const id = docKey(study, participantId, sessionId, filename);
    const source = stampOf(file.metadata);
    const found = editsByDocId.get(id);
    const savedEdit = isOf(found, source) ? found : undefined;
    const savedFields = Array.isArray(savedEdit?.fields) ? (savedEdit.fields as ResearchFieldEntry[]) : [];
    const editedCount = savedFields.filter((f) => f.source === 'researcher' || f.value !== f.originalValue).length;

    const meta: ScreenshotMeta = {
      study,
      participantId,
      sessionId,
      filename,
      run: runMatch ? runMatch[1]! : '01',
      sizeBytes: file.metadata?.size ? Number(file.metadata.size) : null,
      updatedAt: typeof file.metadata?.updated === 'string' ? file.metadata.updated : null,
      version: versionOf(source),
      hasEdits: Boolean(savedEdit),
      editedCount,
      lastEditedAt: typeof savedEdit?.updatedAtIso === 'string' ? savedEdit.updatedAtIso : null,
    };

    if (!participantMap.has(participantId)) participantMap.set(participantId, new Map());
    const sessMap = participantMap.get(participantId)!;
    if (!sessMap.has(sessionId)) sessMap.set(sessionId, []);
    sessMap.get(sessionId)!.push(meta);
  }

  const participants = Array.from(participantMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([participantId, sessMap]) => {
      const sessions = Array.from(sessMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([sessionId, screenshots]) => ({
          sessionId,
          screenshots: screenshots.sort((a, b) => a.filename.localeCompare(b.filename)),
        }));
      const screenshotCount = sessions.reduce((acc, s) => acc + s.screenshots.length, 0);
      const editedScreenshots = sessions.reduce((acc, s) => acc + s.screenshots.filter((x) => x.hasEdits).length, 0);
      return {
        participantId,
        sessions,
        screenshotCount,
        editedScreenshots,
      };
    });

  return { study, participants };
}

/** Fetches a single screenshot's 5-minute signed URL, OCR-extracted screen-time fields, and persisted researcher edits. */
export async function getScreenshotDetail(
  db: Firestore,
  params: { study: unknown; participantId: unknown; sessionId: unknown; filename: unknown; reextract?: unknown },
): Promise<ScreenshotDetail> {
  const study = parseStudy(params.study);
  const participantId = validateParticipantId(params.participantId);
  const sessionId = validateSessionId(params.sessionId);
  const filename = validateScreenshotFilename(params.filename, participantId, sessionId);
  const forceReextract = params.reextract === true;

  const objectPath = safeObjectPath(study, participantId, sessionId, filename);
  const bucket = getStorage().bucket(exportBucketName());
  const file = bucket.file(objectPath);

  const [exists] = await file.exists();
  if (!exists) {
    throw new HttpsError('not-found', 'Screenshot file was not found in the export bucket.');
  }
  await refuseOptedOut(study, participantId);
  const source = stampOf((await file.getMetadata())[0]);

  const expiresAtMs = Date.now() + SIGNED_URL_TTL_MS;
  const emulatorHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST;

  const [[metadata], [signedUrl], behRows, ocrResult, editSnap] = await Promise.all([
    file.getMetadata(),
    emulatorHost
      ? Promise.resolve([`http://${emulatorHost}/v0/b/${bucket.name}/o/${encodeURIComponent(objectPath)}?alt=media`])
      : file.getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: expiresAtMs,
        }),
    readSessionBehRows(study, participantId, sessionId),
    extractScreenshotOcr(db, { study, participantId, sessionId, filename, objectPath, source, forceReextract }),
    db.collection(EDIT_COLLECTION).doc(docKey(study, participantId, sessionId, filename)).get(),
  ]);

  const qualitySummary = qualitySummaryFromBehRow(behRows.get(filename));
  const saved = isOf(editSnap.data(), source) ? editSnap.data() : undefined;

  const extractedSummary: Record<string, string> = {};
  for (const f of ocrResult.fields) {
    extractedSummary[f.key] = f.value;
  }

  let fields: ResearchFieldEntry[] = ocrResult.fields;
  if (!forceReextract && saved && Array.isArray(saved.fields)) {
    fields = (saved.fields as ResearchFieldEntry[]).map((f, idx) => ({
      id: typeof f.id === 'string' && f.id ? f.id : `field_${idx}`,
      key: typeof f.key === 'string' ? f.key : '',
      value: typeof f.value === 'string' ? f.value : '',
      originalValue: typeof f.originalValue === 'string' ? f.originalValue : null,
      source: f.source === 'extracted' ? 'extracted' : 'researcher',
    }));
  }

  const runMatch = filename.match(/_run-(\d{2})_screenshot\./i);
  const editedCount = fields.filter((f) => f.source === 'researcher' || f.value !== f.originalValue).length;

  return {
    study,
    participantId,
    sessionId,
    filename,
    run: runMatch ? runMatch[1]! : '01',
    sizeBytes: metadata?.size ? Number(metadata.size) : null,
    updatedAt: typeof metadata?.updated === 'string' ? metadata.updated : null,
    signedUrl,
    signedUrlExpiresAt: new Date(expiresAtMs).toISOString(),
    hasExtractedData: ocrResult.fields.length > 0,
    ocrEngine: ocrResult.ocrEngine,
    qualitySummary,
    extractedSummary,
    fields,
    notes: typeof saved?.notes === 'string' ? saved.notes : '',
    version: versionOf(source),
    hasEdits: Boolean(saved),
    editedCount,
    lastEditedAt: typeof saved?.updatedAtIso === 'string' ? saved.updatedAtIso : null,
    lastEditedBy: typeof saved?.updatedByName === 'string' ? saved.updatedByName : null,
  };
}

/** Saves researcher-edited fields and notes separately from original OCR records. */
export async function saveResearchEdits(
  db: Firestore,
  who: { uid: string; name: string; email: string },
  params: {
    study: unknown;
    participantId: unknown;
    sessionId: unknown;
    filename: unknown;
    fields: unknown;
    notes?: unknown;
    version?: unknown;
  },
) {
  const study = parseStudy(params.study);
  const participantId = validateParticipantId(params.participantId);
  const sessionId = validateSessionId(params.sessionId);
  const filename = validateScreenshotFilename(params.filename, participantId, sessionId);

  const objectPath = safeObjectPath(study, participantId, sessionId, filename);
  const file = getStorage().bucket(exportBucketName()).file(objectPath);
  const [exists] = await file.exists();
  if (!exists) {
    throw new HttpsError('not-found', 'Cannot save edits for a screenshot that does not exist.');
  }
  await refuseOptedOut(study, participantId);
  const source = stampOf((await file.getMetadata())[0]);
  // Opened before the hourly export and saved after it: the name may now hold another image.
  if (typeof params.version === 'string' && params.version !== versionOf(source)) {
    throw new HttpsError('failed-precondition', 'This screenshot has moved since you opened it. Nothing was saved. Copy what you typed, reload the page and open it again.');
  }

  if (!Array.isArray(params.fields)) {
    throw new HttpsError('invalid-argument', 'Fields must be an array.');
  }
  if (params.fields.length > 100) {
    throw new HttpsError('invalid-argument', 'Too many fields (maximum 100).');
  }

  const cleanFields: ResearchFieldEntry[] = [];
  params.fields.forEach((raw, i) => {
    if (!isObj(raw)) return;
    const key = typeof raw.key === 'string' ? raw.key.trim().slice(0, 120) : '';
    const value = typeof raw.value === 'string' ? raw.value.trim().slice(0, 1000) : '';
    if (!key && !value) return;
    if (!key) {
      throw new HttpsError('invalid-argument', `Row ${i + 1} needs a field name.`);
    }
    cleanFields.push({
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 60) : `field_${i + 1}`,
      key,
      value,
      originalValue: typeof raw.originalValue === 'string' ? raw.originalValue.slice(0, 1000) : null,
      source: raw.source === 'extracted' ? 'extracted' : 'researcher',
    });
  });

  const notes = typeof params.notes === 'string' ? params.notes.trim().slice(0, 2000) : '';
  const ocrResult = await extractScreenshotOcr(db, { study, participantId, sessionId, filename, objectPath, source });
  const originalExtracted: Record<string, string> = {};
  for (const f of ocrResult.fields) {
    originalExtracted[f.key] = f.value;
  }

  const nowIso = new Date().toISOString();
  const id = docKey(study, participantId, sessionId, filename);
  await db.collection(EDIT_COLLECTION).doc(id).set(
    {
      study,
      participantId,
      sessionId,
      filename,
      source,
      originalExtracted,
      fields: cleanFields,
      notes,
      updatedAt: FieldValue.serverTimestamp(),
      updatedAtIso: nowIso,
      updatedByUid: who.uid,
      updatedByName: who.name || who.email,
    },
    { merge: true },
  );

  return {
    ok: true,
    updatedAtIso: nowIso,
    fields: cleanFields,
    notes,
  };
}

/** Returns merged OCR-extracted + researcher-corrected rows for study-wide, custom-subset, or single-participant export. */
export async function exportResearchDataset(
  db: Firestore,
  params: { study: unknown; participantId?: unknown; participantIds?: unknown },
) {
  const study = parseStudy(params.study);

  let selectedSet: Set<string> | null = null;
  if (Array.isArray(params.participantIds) && params.participantIds.length > 0) {
    if (params.participantIds.length > 1000) {
      throw new HttpsError('invalid-argument', 'Too many participants selected.');
    }
    selectedSet = new Set(params.participantIds.map((id) => validateParticipantId(id)));
  } else if (params.participantId) {
    selectedSet = new Set([validateParticipantId(params.participantId)]);
  }

  const [catalog, editSnap, ocrSnap] = await Promise.all([
    listResearchCatalog(db, study),
    db.collection(EDIT_COLLECTION).where('study', '==', study).get(),
    db.collection(OCR_CACHE_COLLECTION).where('study', '==', study).get(),
  ]);

  const editsByDocId = new Map(editSnap.docs.map((d) => [d.id, d.data()]));
  const ocrByDocId = new Map(ocrSnap.docs.map((d) => [d.id, d.data()]));

  const targetParticipants = selectedSet
    ? catalog.participants.filter((p) => selectedSet!.has(p.participantId))
    : catalog.participants;

  const records: {
    study: ResearchStudy;
    participant_id: string;
    session_id: string;
    screenshot_filename: string;
    run: string;
    has_researcher_edits: boolean;
    last_edited_at: string | null;
    notes: string;
    extracted_fields: Record<string, string>;
    corrected_fields: Record<string, string>;
    fields: ResearchFieldEntry[];
  }[] = [];

  for (const p of targetParticipants) {
    for (const s of p.sessions) {
      for (const shot of s.screenshots) {
        const id = docKey(study, p.participantId, s.sessionId, shot.filename);
        const ofThis = (d: DocumentData | undefined) => (d && (typeof d.source !== 'string' || !shot.version || versionOf(d.source) === shot.version) ? d : undefined);
        const saved = ofThis(editsByDocId.get(id));
        const cachedOcr = ofThis(ocrByDocId.get(id));
        const ocrFields: ResearchFieldEntry[] = Array.isArray(cachedOcr?.fields)
          ? (cachedOcr.fields as ResearchFieldEntry[])
          : [];

        const extractedMap: Record<string, string> = {};
        for (const f of ocrFields) {
          if (f.key) extractedMap[f.key] = f.value;
        }

        const fields: ResearchFieldEntry[] =
          saved && Array.isArray(saved.fields) ? (saved.fields as ResearchFieldEntry[]) : ocrFields;

        const correctedMap: Record<string, string> = {};
        for (const f of fields) {
          if (f.key) correctedMap[f.key] = f.value;
        }

        records.push({
          study,
          participant_id: p.participantId,
          session_id: s.sessionId,
          screenshot_filename: shot.filename,
          run: shot.run,
          has_researcher_edits: Boolean(saved),
          last_edited_at: typeof saved?.updatedAtIso === 'string' ? saved.updatedAtIso : null,
          notes: typeof saved?.notes === 'string' ? saved.notes : '',
          extracted_fields: extractedMap,
          corrected_fields: correctedMap,
          fields,
        });
      }
    }
  }

  return {
    exportedAt: new Date().toISOString(),
    study,
    scope: selectedSet ? (selectedSet.size === 1 ? 'participant' : 'custom') : 'all',
    participantIds: selectedSet ? Array.from(selectedSet) : null,
    records,
  };
}