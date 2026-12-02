import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError } from 'firebase-functions/v2/https';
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
  hasEdits: boolean;
  editedCount: number;
  lastEditedAt: string | null;
}

export interface ScreenshotDetail extends ScreenshotMeta {
  signedUrl: string;
  signedUrlExpiresAt: string;
  hasExtractedData: boolean;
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
const SCREENSHOT_FILE_RE = /^sub-[A-Za-z0-9]{1,32}_ses-[A-Za-z0-9]{1,20}_(?:task-[a-z0-9]+_)?run-\d{2}_screenshot\.(?:png|jpe?g)$/i;

const EDIT_COLLECTION = 'researchDataEdits';
const SIGNED_URL_TTL_MS = 5 * 60 * 1000; // 5 minutes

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

function editDocId(study: ResearchStudy, participantId: string, sessionId: string, filename: string): string {
  return `${study}__${participantId}__${sessionId}__${filename}`;
}

function safeObjectPath(study: ResearchStudy, participantId: string, sessionId: string, filename: string): string {
  const root = STUDY_ROOT[study];
  const fullPath = `${root}/sourcedata/${participantId}/${sessionId}/${filename}`;
  if (fullPath.includes('/identifying/') || fullPath.includes('/signatures/') || !fullPath.startsWith(`${root}/sourcedata/`)) {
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

/** Reads the BIDS beh TSV for a session and extracts metadata/OCR rows keyed by screenshot filename. */
async function readSessionBehRows(study: ResearchStudy, participantId: string, sessionId: string): Promise<ReturnType<typeof parseTsv> extends Array<infer R> ? Map<string, R> : never> {
  const bucket = getStorage().bucket(exportBucketName());
  const root = STUDY_ROOT[study];
  const taskName = study === 'schools' ? 'screentime' : 'donation';
  const behPath = `${root}/${participantId}/${sessionId}/beh/${participantId}_${sessionId}_task-${taskName}_beh.tsv`;
  const byFile = new Map<string, Record<string, string>>();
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
    // Missing or unreadable beh.tsv is handled gracefully as unavailable extracted data.
  }
  return byFile;
}

/** Converts BIDS beh row columns into initial extracted key/value fields (excluding internal hashes/paths). */
function extractedFieldsFromBehRow(row: Record<string, string> | undefined): {
  hasExtractedData: boolean;
  summary: Record<string, string>;
  fields: ResearchFieldEntry[];
} {
  if (!row) {
    return { hasExtractedData: false, summary: {}, fields: [] };
  }
  const summary: Record<string, string> = {};
  const fields: ResearchFieldEntry[] = [];

  const interestingKeys: [string, string][] = [
    ['verdict', 'Quality Verdict'],
    ['apps_visible', 'Apps Visible'],
    ['looks_like_screen', 'Looks Like Screen'],
    ['checked_with_vision', 'Vision OCR Checked'],
    ['terms_found', 'OCR Terms Found'],
    ['platforms', 'Detected Platforms'],
    ['categories', 'Detected Categories'],
    ['reasons', 'Quality Notes'],
  ];

  for (const [col, label] of interestingKeys) {
    const val = row[col];
    if (val && val !== 'n/a') {
      summary[label] = val;
      fields.push({
        id: `ext_${col}`,
        key: label,
        value: val,
        originalValue: val,
        source: 'extracted',
      });
    }
  }

  return {
    hasExtractedData: fields.length > 0,
    summary,
    fields,
  };
}

/** Lists all participants and their sessions that have screenshot files in donations/sourcedata/. */
export async function listResearchCatalog(db: Firestore, studyInput: unknown) {
  const study = parseStudy(studyInput);
  const bucket = getStorage().bucket(exportBucketName());
  const prefix = `${STUDY_ROOT[study]}/sourcedata/`;

  const [files] = await bucket.getFiles({ prefix });
  const editSnap = await db.collection(EDIT_COLLECTION).where('study', '==', study).get();
  const editsByDocId = new Map(editSnap.docs.map((d) => [d.id, d.data()]));

  const participantMap = new Map<string, Map<string, ScreenshotMeta[]>>();

  for (const file of files) {
    const rel = file.name.slice(prefix.length);
    const parts = rel.split('/');
    // Expected: sub-XXXXX / ses-YY / filename.png
    if (parts.length !== 3) continue;
    const [participantId, sessionId, filename] = parts;
    if (!participantId || !sessionId || !filename) continue;
    if (!PARTICIPANT_RE.test(participantId) || !SESSION_RE.test(sessionId)) continue;
    if (!SCREENSHOT_FILE_RE.test(filename)) continue; // Excludes .zip, .json, .tsv, and non-screenshot files

    const runMatch = filename.match(/_run-(\d{2})_screenshot\./i);
    const docId = editDocId(study, participantId, sessionId, filename);
    const savedEdit = editsByDocId.get(docId);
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

/** Fetches a single screenshot's 5-minute signed URL, original BIDS extracted fields, and persisted researcher edits. */
export async function getScreenshotDetail(
  db: Firestore,
  params: { study: unknown; participantId: unknown; sessionId: unknown; filename: unknown },
): Promise<ScreenshotDetail> {
  const study = parseStudy(params.study);
  const participantId = validateParticipantId(params.participantId);
  const sessionId = validateSessionId(params.sessionId);
  const filename = validateScreenshotFilename(params.filename, participantId, sessionId);

  const objectPath = safeObjectPath(study, participantId, sessionId, filename);
  const bucket = getStorage().bucket(exportBucketName());
  const file = bucket.file(objectPath);

  const [exists] = await file.exists();
  if (!exists) {
    throw new HttpsError('not-found', 'Screenshot file was not found in the export bucket.');
  }

  const expiresAtMs = Date.now() + SIGNED_URL_TTL_MS;
  const emulatorHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  const [[metadata], [signedUrl], behRows, editSnap] = await Promise.all([
    file.getMetadata(),
    emulatorHost
      ? Promise.resolve([`http://${emulatorHost}/v0/b/${bucket.name}/o/${encodeURIComponent(objectPath)}?alt=media`])
      : file.getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: expiresAtMs,
        }),
    readSessionBehRows(study, participantId, sessionId),
    db.collection(EDIT_COLLECTION).doc(editDocId(study, participantId, sessionId, filename)).get(),
  ]);

  const extracted = extractedFieldsFromBehRow(behRows.get(filename));
  const saved = editSnap.exists ? editSnap.data() : undefined;

  let fields: ResearchFieldEntry[] = extracted.fields;
  if (saved && Array.isArray(saved.fields)) {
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
    hasExtractedData: extracted.hasExtractedData,
    extractedSummary: extracted.summary,
    fields,
    notes: typeof saved?.notes === 'string' ? saved.notes : '',
    hasEdits: Boolean(saved),
    editedCount,
    lastEditedAt: typeof saved?.updatedAtIso === 'string' ? saved.updatedAtIso : null,
    lastEditedBy: typeof saved?.updatedByUid === 'string' ? saved.updatedByUid : null,
  };
}

/** Saves researcher-edited fields and notes separately from original BIDS/OCR records. */
export async function saveResearchEdits(
  db: Firestore,
  uid: string,
  params: {
    study: unknown;
    participantId: unknown;
    sessionId: unknown;
    filename: unknown;
    fields: unknown;
    notes?: unknown;
  },
) {
  const study = parseStudy(params.study);
  const participantId = validateParticipantId(params.participantId);
  const sessionId = validateSessionId(params.sessionId);
  const filename = validateScreenshotFilename(params.filename, participantId, sessionId);

  // Verify target exists in safe donations/sourcedata path before saving edits.
  const objectPath = safeObjectPath(study, participantId, sessionId, filename);
  const [exists] = await getStorage().bucket(exportBucketName()).file(objectPath).exists();
  if (!exists) {
    throw new HttpsError('not-found', 'Cannot save edits for a screenshot that does not exist.');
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
  const behRows = await readSessionBehRows(study, participantId, sessionId);
  const originalExtracted = extractedFieldsFromBehRow(behRows.get(filename)).summary;

  const nowIso = new Date().toISOString();
  const docId = editDocId(study, participantId, sessionId, filename);
  await db.collection(EDIT_COLLECTION).doc(docId).set(
    {
      study,
      participantId,
      sessionId,
      filename,
      originalExtracted,
      fields: cleanFields,
      notes,
      updatedAt: FieldValue.serverTimestamp(),
      updatedAtIso: nowIso,
      updatedByUid: uid,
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

/** Returns merged extracted + researcher-corrected rows for study-wide or participant-scoped CSV/JSON export. */
export async function exportResearchDataset(
  db: Firestore,
  params: { study: unknown; participantId?: unknown },
) {
  const study = parseStudy(params.study);
  const filterParticipant = params.participantId ? validateParticipantId(params.participantId) : null;

  const catalog = await listResearchCatalog(db, study);
  const editSnap = await db.collection(EDIT_COLLECTION).where('study', '==', study).get();
  const editsByDocId = new Map(editSnap.docs.map((d) => [d.id, d.data()]));

  const targetParticipants = filterParticipant
    ? catalog.participants.filter((p) => p.participantId === filterParticipant)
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
      const behRows = await readSessionBehRows(study, p.participantId, s.sessionId);
      for (const shot of s.screenshots) {
        const extracted = extractedFieldsFromBehRow(behRows.get(shot.filename));
        const saved = editsByDocId.get(editDocId(study, p.participantId, s.sessionId, shot.filename));

        const fields: ResearchFieldEntry[] =
          saved && Array.isArray(saved.fields)
            ? (saved.fields as ResearchFieldEntry[])
            : extracted.fields;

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
          extracted_fields: extracted.summary,
          corrected_fields: correctedMap,
          fields,
        });
      }
    }
  }

  return {
    exportedAt: new Date().toISOString(),
    study,
    scope: filterParticipant ? 'participant' : 'all',
    participantId: filterParticipant,
    records,
  };
}