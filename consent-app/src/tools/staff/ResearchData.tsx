import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Callout } from '../../components/ui/Callout';
import { messageOf, when } from '../api';
import type { Staff } from '../StaffApp';

export type ResearchStudy = 'schools' | 'break';

export interface ResearchFieldEntry {
  id: string;
  key: string;
  value: string;
  originalValue: string | null;
  source: 'extracted' | 'researcher';
}

interface ScreenshotMeta {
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

interface SessionGroup {
  sessionId: string;
  screenshots: ScreenshotMeta[];
}

interface ParticipantGroup {
  participantId: string;
  sessions: SessionGroup[];
  screenshotCount: number;
  editedScreenshots: number;
}

interface CatalogResponse {
  study: ResearchStudy;
  participants: ParticipantGroup[];
}

interface ScreenshotDetail extends ScreenshotMeta {
  signedUrl: string;
  signedUrlExpiresAt: string;
  hasExtractedData: boolean;
  extractedSummary: Record<string, string>;
  fields: ResearchFieldEntry[];
  notes: string;
  lastEditedBy: string | null;
}

interface ExportResponse {
  exportedAt: string;
  study: ResearchStudy;
  scope: 'participant' | 'all';
  participantId: string | null;
  records: {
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
  }[];
}

const SUGGESTED_TEMPLATES = [
  'Total Screen Time',
  'Most Used App',
  'App Name',
  'Usage Duration',
  'Category',
];

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function ResearchData({ staff, study }: { staff: Staff; study: ResearchStudy }) {
  const [catalog, setCatalog] = useState<ParticipantGroup[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  const [selectedParticipantId, setSelectedParticipantId] = useState<string>('');
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [selectedFilename, setSelectedFilename] = useState<string>('');

  const [detail, setDetail] = useState<ScreenshotDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Thumbnail signed URL cache (filename -> { url, expiresAt })
  const [thumbUrls, setThumbUrls] = useState<Record<string, { url: string; expiresAt: number }>>({});

  // Editable form state
  const [fields, setFields] = useState<ResearchFieldEntry[]>([]);
  const [notes, setNotes] = useState<string>('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveBanner, setSaveBanner] = useState<string | null>(null);

  // Image inspection zoom state
  const [zoom, setZoom] = useState<'fit' | 1 | 1.5 | 2>('fit');

  // Export state
  const [exportScope, setExportScope] = useState<'participant' | 'all'>('participant');
  const [exporting, setExporting] = useState(false);

  const idCounter = useRef(1);
  const nextFieldId = () => {
    idCounter.current += 1;
    return `custom_${Date.now()}_${idCounter.current}`;
  };

  const loadCatalog = useCallback(async () => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const res = await staff.ask<CatalogResponse>('research-catalog', { study });
      setCatalog(res.participants);
      if (res.participants.length > 0) {
        const firstP = res.participants[0]!;
        const firstS = firstP.sessions[0];
        const firstShot = firstS?.screenshots[0];
        setSelectedParticipantId((prev) =>
          res.participants.some((p) => p.participantId === prev) ? prev : firstP.participantId,
        );
        if (firstS) {
          setSelectedSessionId((prev) => prev || firstS.sessionId);
        }
        if (firstShot) {
          setSelectedFilename((prev) => prev || firstShot.filename);
        }
      } else {
        setSelectedParticipantId('');
        setSelectedSessionId('');
        setSelectedFilename('');
        setDetail(null);
      }
    } catch (e) {
      setCatalogError(messageOf(e));
    } finally {
      setLoadingCatalog(false);
    }
  }, [staff, study]);

  useEffect(() => {
    setCatalog(null);
    setSelectedParticipantId('');
    setSelectedSessionId('');
    setSelectedFilename('');
    setDetail(null);
    setThumbUrls({});
    setDirty(false);
    setSaveBanner(null);
    void loadCatalog();
  }, [study, loadCatalog]);

  const currentParticipant = useMemo(
    () => (catalog ?? []).find((p) => p.participantId === selectedParticipantId) ?? null,
    [catalog, selectedParticipantId],
  );

  const currentSession = useMemo(
    () => currentParticipant?.sessions.find((s) => s.sessionId === selectedSessionId) ?? null,
    [currentParticipant, selectedSessionId],
  );

  const sessionScreenshots = useMemo(
    () => currentSession?.screenshots ?? [],
    [currentSession],
  );

  const currentShotIndex = useMemo(
    () => sessionScreenshots.findIndex((s) => s.filename === selectedFilename),
    [sessionScreenshots, selectedFilename],
  );

  // Load selected screenshot detail & 5-minute signed URL
  const loadScreenshot = useCallback(
    async (participantId: string, sessionId: string, filename: string) => {
      if (!participantId || !sessionId || !filename) return;
      setLoadingDetail(true);
      setDetailError(null);
      setSaveBanner(null);
      try {
        const res = await staff.ask<ScreenshotDetail>('research-screenshot', {
          study,
          participantId,
          sessionId,
          filename,
        });
        setDetail(res);
        setFields(res.fields.map((f) => ({ ...f })));
        setNotes(res.notes ?? '');
        setDirty(false);
        setZoom('fit');
        setThumbUrls((prev) => ({
          ...prev,
          [res.filename]: {
            url: res.signedUrl,
            expiresAt: Date.parse(res.signedUrlExpiresAt) || Date.now() + 4 * 60_000,
          },
        }));
      } catch (e) {
        setDetailError(messageOf(e));
      } finally {
        setLoadingDetail(false);
      }
    },
    [staff, study],
  );

  useEffect(() => {
    if (selectedParticipantId && selectedSessionId && selectedFilename) {
      void loadScreenshot(selectedParticipantId, selectedSessionId, selectedFilename);
    }
  }, [selectedParticipantId, selectedSessionId, selectedFilename, loadScreenshot]);

  // Fetch 5-minute signed URLs for session thumbnails so researchers can visually browse
  useEffect(() => {
    let cancelled = false;
    const fetchMissingThumbs = async () => {
      for (const shot of sessionScreenshots) {
        if (cancelled) return;
        const cached = thumbUrls[shot.filename];
        if (cached && cached.expiresAt > Date.now() + 30_000) continue;
        try {
          const res = await staff.ask<ScreenshotDetail>('research-screenshot', {
            study,
            participantId: shot.participantId,
            sessionId: shot.sessionId,
            filename: shot.filename,
          });
          if (!cancelled) {
            setThumbUrls((prev) => ({
              ...prev,
              [shot.filename]: {
                url: res.signedUrl,
                expiresAt: Date.parse(res.signedUrlExpiresAt) || Date.now() + 4 * 60_000,
              },
            }));
          }
        } catch {
          // Ignore individual thumbnail failures; active preview shows explicit errors.
        }
      }
    };
    if (sessionScreenshots.length > 0) {
      void fetchMissingThumbs();
    }
    return () => {
      cancelled = true;
    };
  }, [sessionScreenshots, staff, study, thumbUrls]);

  const confirmNavigationIfDirty = (): boolean => {
    if (!dirty) return true;
    return window.confirm('You have unsaved edits on this screenshot. Discard changes and continue?');
  };

  const handleSelectParticipant = (nextParticipantId: string) => {
    if (nextParticipantId === selectedParticipantId) return;
    if (!confirmNavigationIfDirty()) return;
    const p = (catalog ?? []).find((x) => x.participantId === nextParticipantId);
    const firstSession = p?.sessions[0];
    const firstShot = firstSession?.screenshots[0];
    setSelectedParticipantId(nextParticipantId);
    setSelectedSessionId(firstSession?.sessionId ?? '');
    setSelectedFilename(firstShot?.filename ?? '');
  };

  const handleSelectSession = (nextSessionId: string) => {
    if (nextSessionId === selectedSessionId) return;
    if (!confirmNavigationIfDirty()) return;
    const s = currentParticipant?.sessions.find((x) => x.sessionId === nextSessionId);
    const firstShot = s?.screenshots[0];
    setSelectedSessionId(nextSessionId);
    setSelectedFilename(firstShot?.filename ?? '');
  };

  const handleSelectScreenshot = (nextFilename: string) => {
    if (nextFilename === selectedFilename) return;
    if (!confirmNavigationIfDirty()) return;
    setSelectedFilename(nextFilename);
  };

  const handleFieldChange = (id: string, prop: 'key' | 'value', nextVal: string) => {
    setFields((prev) =>
      prev.map((f) => (f.id === id ? { ...f, [prop]: nextVal } : f)),
    );
    setDirty(true);
    setSaveBanner(null);
  };

  const handleAddField = (presetKey = '') => {
    setFields((prev) => [
      ...prev,
      {
        id: nextFieldId(),
        key: presetKey,
        value: '',
        originalValue: null,
        source: 'researcher',
      },
    ]);
    setDirty(true);
    setSaveBanner(null);
  };

  const handleDeleteField = (id: string) => {
    setFields((prev) => prev.filter((f) => f.id !== id));
    setDirty(true);
    setSaveBanner(null);
  };

  const handleSave = async () => {
    if (!detail) return;
    setSaving(true);
    setDetailError(null);
    setSaveBanner(null);
    try {
      const res = await staff.ask<{ ok: boolean; updatedAtIso: string; fields: ResearchFieldEntry[]; notes: string }>(
        'research-save',
        {
          study,
          participantId: detail.participantId,
          sessionId: detail.sessionId,
          filename: detail.filename,
          fields,
          notes,
        },
      );
      setFields(res.fields);
      setNotes(res.notes);
      setDirty(false);
      setSaveBanner(`Saved edits at ${when(res.updatedAtIso)}.`);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              hasEdits: true,
              lastEditedAt: res.updatedAtIso,
              fields: res.fields,
              notes: res.notes,
            }
          : prev,
      );
      // Update catalog badge counts locally without resetting selection
      setCatalog((prev) =>
        prev
          ? prev.map((p) => {
              if (p.participantId !== detail.participantId) return p;
              const updatedSessions = p.sessions.map((s) => {
                if (s.sessionId !== detail.sessionId) return s;
                return {
                  ...s,
                  screenshots: s.screenshots.map((shot) =>
                    shot.filename === detail.filename
                      ? {
                          ...shot,
                          hasEdits: true,
                          editedCount: res.fields.filter((f) => f.source === 'researcher' || f.value !== f.originalValue).length,
                          lastEditedAt: res.updatedAtIso,
                        }
                      : shot,
                  ),
                };
              });
              const editedScreenshots = updatedSessions.reduce(
                (acc, s) => acc + s.screenshots.filter((x) => x.hasEdits).length,
                0,
              );
              return { ...p, sessions: updatedSessions, editedScreenshots };
            })
          : prev,
      );
    } catch (e) {
      setDetailError(messageOf(e));
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    setExporting(true);
    setDetailError(null);
    try {
      const res = await staff.ask<ExportResponse>('research-export', {
        study,
        participantId: exportScope === 'participant' ? selectedParticipantId : undefined,
      });
      const stamp = new Date().toISOString().slice(0, 10);
      const scopeSlug = exportScope === 'participant' && selectedParticipantId ? selectedParticipantId : 'all';
      const baseName = `${study}_research-data_${scopeSlug}_${stamp}`;

      if (format === 'json') {
        triggerDownload(`${baseName}.json`, JSON.stringify(res, null, 2), 'application/json;charset=utf-8');
        return;
      }

      // Build unified CSV columns across all exported records
      const dynamicKeys = new Set<string>();
      for (const r of res.records) {
        Object.keys(r.extracted_fields).forEach((k) => dynamicKeys.add(k));
        Object.keys(r.corrected_fields).forEach((k) => dynamicKeys.add(k));
      }
      const sortedKeys = Array.from(dynamicKeys).sort();

      const headers = [
        'study',
        'participant_id',
        'session_id',
        'screenshot_filename',
        'run',
        'has_researcher_edits',
        'last_edited_at',
        'notes',
        ...sortedKeys.flatMap((k) => [`extracted_${k}`, `corrected_${k}`]),
      ];

      const csvLines = [headers.map(escapeCsvCell).join(',')];
      for (const r of res.records) {
        const row: unknown[] = [
          r.study,
          r.participant_id,
          r.session_id,
          r.screenshot_filename,
          r.run,
          r.has_researcher_edits,
          r.last_edited_at ?? '',
          r.notes,
          ...sortedKeys.flatMap((k) => [r.extracted_fields[k] ?? '', r.corrected_fields[k] ?? '']),
        ];
        csvLines.push(row.map(escapeCsvCell).join(','));
      }

      triggerDownload(`${baseName}.csv`, csvLines.join('\n') + '\n', 'text/csv;charset=utf-8');
    } catch (e) {
      setDetailError(messageOf(e));
    } finally {
      setExporting(false);
    }
  };

  if (loadingCatalog && !catalog) {
    return <p className="mpmb-hint">Loading {study === 'schools' ? 'Schools study' : 'Social media break study'} screenshots…</p>;
  }

  if (catalogError) {
    return (
      <Callout tone="important" role="alert">
        <p>{catalogError}</p>
      </Callout>
    );
  }

  if (!catalog || catalog.length === 0) {
    return (
      <Callout tone="info">
        <p>No exported screenshots found yet for the {study === 'schools' ? 'Schools study' : 'Social media break study'}.</p>
      </Callout>
    );
  }

  const prevShot = currentShotIndex > 0 ? sessionScreenshots[currentShotIndex - 1] : null;
  const nextShot =
    currentShotIndex >= 0 && currentShotIndex < sessionScreenshots.length - 1
      ? sessionScreenshots[currentShotIndex + 1]
      : null;

  return (
    <div className="mpmb-tools__section mpmb-rdata">
      {/* Top Study / Participant / Session Selector Bar */}
      <div className="mpmb-card mpmb-rdata__toolbar">
        <div className="mpmb-rdata__selectors">
          <label className="mpmb-rdata__select">
            <span>Participant ({catalog.length})</span>
            <select
              className="mpmb-input"
              value={selectedParticipantId}
              onChange={(e) => handleSelectParticipant(e.target.value)}
            >
              {catalog.map((p) => (
                <option key={p.participantId} value={p.participantId}>
                  {p.participantId} ({p.screenshotCount} shots{p.editedScreenshots ? `, ${p.editedScreenshots} edited` : ''})
                </option>
              ))}
            </select>
          </label>

          <label className="mpmb-rdata__select">
            <span>Session ({currentParticipant?.sessions.length ?? 0})</span>
            <select
              className="mpmb-input"
              value={selectedSessionId}
              onChange={(e) => handleSelectSession(e.target.value)}
            >
              {(currentParticipant?.sessions ?? []).map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.sessionId} ({s.screenshots.length} screenshots)
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="mpmb-rdata__export-bar">
          <label className="mpmb-rdata__select">
            <span>Export scope</span>
            <select
              className="mpmb-input"
              value={exportScope}
              onChange={(e) => setExportScope(e.target.value as 'participant' | 'all')}
            >
              <option value="participant">Selected participant ({selectedParticipantId})</option>
              <option value="all">All participants in study ({catalog.length})</option>
            </select>
          </label>
          <div className="mpmb-actions">
            <Button variant="secondary" loading={exporting} onClick={() => void handleExport('csv')}>
              Export CSV
            </Button>
            <Button variant="secondary" loading={exporting} onClick={() => void handleExport('json')}>
              Export JSON
            </Button>
          </div>
        </div>
      </div>

      {detailError && (
        <Callout tone="important" role="alert">
          <p>{detailError}</p>
        </Callout>
      )}

      {/* 50/50 Split-Screen Workspace */}
      <div className="mpmb-rdata__split">
        {/* LEFT PANE: Screenshot Viewer */}
        <section className="mpmb-card mpmb-rdata__pane" aria-label="Screenshot preview">
          <div className="mpmb-tools__bar">
            <h2 className="mpmb-h3">Screenshot Preview</h2>
            <div className="mpmb-rdata__zoom" role="group" aria-label="Image zoom">
              {(['fit', 1, 1.5, 2] as const).map((level) => (
                <button
                  key={String(level)}
                  type="button"
                  className={`mpmb-rdata__zoom-btn${zoom === level ? ' is-active' : ''}`}
                  onClick={() => setZoom(level)}
                >
                  {level === 'fit' ? 'Fit' : `${level * 100}%`}
                </button>
              ))}
            </div>
          </div>

          {detail && (
            <p className="mpmb-hint mpmb-rdata__meta">
              <strong className="mpmb-mono">{detail.participantId}</strong> ·{' '}
              <strong className="mpmb-mono">{detail.sessionId}</strong> ·{' '}
              <span className="mpmb-mono">{detail.filename}</span> ({formatBytes(detail.sizeBytes)})
            </p>
          )}

          <div className={`mpmb-rdata__viewport${zoom !== 'fit' ? ' is-zoomed' : ''}`}>
            {loadingDetail && !detail ? (
              <p className="mpmb-hint">Loading screenshot…</p>
            ) : detail ? (
              <img
                src={detail.signedUrl}
                alt={`Screenshot ${detail.filename} for ${detail.participantId} ${detail.sessionId}`}
                className="mpmb-rdata__img"
                style={zoom === 'fit' ? undefined : { width: `${zoom * 100}%`, maxWidth: 'none' }}
              />
            ) : (
              <p className="mpmb-hint">Select a screenshot to inspect.</p>
            )}
          </div>

          {/* Thumbnail Strip */}
          {sessionScreenshots.length > 0 && (
            <div className="mpmb-rdata__thumbs" role="list" aria-label="Session screenshots">
              {sessionScreenshots.map((shot, idx) => {
                const thumb = thumbUrls[shot.filename];
                const isSelected = shot.filename === selectedFilename;
                return (
                  <button
                    key={shot.filename}
                    type="button"
                    role="listitem"
                    className={`mpmb-rdata__thumb${isSelected ? ' is-selected' : ''}`}
                    onClick={() => handleSelectScreenshot(shot.filename)}
                    title={shot.filename}
                  >
                    {thumb ? (
                      <img src={thumb.url} alt={`Run ${shot.run}`} />
                    ) : (
                      <span className="mpmb-rdata__thumb-placeholder">#{idx + 1}</span>
                    )}
                    <span className="mpmb-rdata__thumb-label">
                      Run {shot.run}
                      {shot.hasEdits ? ' • Edited' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="mpmb-tools__bar mpmb-rdata__nav">
            <Button
              variant="secondary"
              disabled={!prevShot}
              onClick={() => prevShot && handleSelectScreenshot(prevShot.filename)}
            >
              Previous Screenshot
            </Button>
            <span className="mpmb-hint">
              {currentShotIndex >= 0 ? `${currentShotIndex + 1} of ${sessionScreenshots.length}` : ''}
            </span>
            <Button
              variant="secondary"
              disabled={!nextShot}
              onClick={() => nextShot && handleSelectScreenshot(nextShot.filename)}
            >
              Next Screenshot
            </Button>
          </div>
        </section>

        {/* RIGHT PANE: Extracted Information & Editable Form */}
        <section className="mpmb-card mpmb-rdata__pane" aria-label="Extracted information">
          <div className="mpmb-tools__bar">
            <h2 className="mpmb-h3">Extracted Information</h2>
            {dirty && <span className="mpmb-tag">Unsaved changes</span>}
          </div>

          {detail && !detail.hasExtractedData && (
            <Callout tone="info">
              <p>
                No structured app-usage OCR extraction is stored for this screenshot yet. You can record or correct values manually below and save them to the study dataset.
              </p>
            </Callout>
          )}

          {saveBanner && (
            <Callout tone="info" role="status">
              <p>{saveBanner}</p>
            </Callout>
          )}

          <div className="mpmb-rdata__presets">
            <span className="mpmb-hint">Quick add:</span>
            {SUGGESTED_TEMPLATES.map((label) => (
              <button
                key={label}
                type="button"
                className="mpmb-rdata__preset-btn"
                onClick={() => handleAddField(label)}
              >
                + {label}
              </button>
            ))}
          </div>

          <div className="mpmb-dash__scroll">
            <table className="mpmb-table mpmb-rdata__table">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Value</th>
                  <th scope="col">Status</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {fields.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="mpmb-hint">
                      No fields recorded yet. Click "+ Add Field" or a quick-add button above to enter extracted values.
                    </td>
                  </tr>
                ) : (
                  fields.map((field) => {
                    const isModified =
                      field.source === 'extracted' &&
                      field.originalValue !== null &&
                      field.value !== field.originalValue;
                    const isAdded = field.source === 'researcher';
                    return (
                      <tr
                        key={field.id}
                        className={isModified || isAdded ? 'mpmb-rdata__row--edited' : undefined}
                      >
                        <td>
                          <input
                            type="text"
                            className="mpmb-input mpmb-rdata__cell-input"
                            aria-label="Field name"
                            value={field.key}
                            placeholder="e.g. App Name"
                            onChange={(e) => handleFieldChange(field.id, 'key', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            className="mpmb-input mpmb-rdata__cell-input"
                            aria-label={`Value for ${field.key || 'field'}`}
                            value={field.value}
                            placeholder="Enter value"
                            onChange={(e) => handleFieldChange(field.id, 'value', e.target.value)}
                          />
                          {isModified && field.originalValue !== null && (
                            <span className="mpmb-rdata__orig">Original: {field.originalValue}</span>
                          )}
                        </td>
                        <td>
                          {isAdded ? (
                            <span className="mpmb-tag">Added</span>
                          ) : isModified ? (
                            <span className="mpmb-tag">Edited</span>
                          ) : (
                            <span className="mpmb-hint">Extracted</span>
                          )}
                        </td>
                        <td>
                          <Button
                            variant="link"
                            onClick={() => handleDeleteField(field.id)}
                            aria-label={`Delete ${field.key || 'field'}`}
                          >
                            Delete
                          </Button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="mpmb-actions">
            <Button variant="secondary" onClick={() => handleAddField('')}>
              + Add Field
            </Button>
          </div>

          <label className="mpmb-rdata__notes">
            <span>Researcher notes</span>
            <textarea
              className="mpmb-input"
              rows={2}
              value={notes}
              placeholder="Optional coding or quality notes for this screenshot…"
              onChange={(e) => {
                setNotes(e.target.value);
                setDirty(true);
                setSaveBanner(null);
              }}
            />
          </label>

          <div className="mpmb-tools__bar">
            <Button variant="primary" loading={saving} disabled={!detail} onClick={() => void handleSave()}>
              Save Changes
            </Button>
            {detail?.lastEditedAt && (
              <span className="mpmb-hint">Last saved {when(detail.lastEditedAt)}</span>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}