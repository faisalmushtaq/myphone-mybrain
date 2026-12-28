import { useState } from 'react';
import { ResearchData, type ResearchStudy } from '../tools/staff/ResearchData';
import { ask, PortalError } from './api';

const STUDIES: [ResearchStudy, string][] = [
  ['schools', 'Schools study'],
  ['break', 'Social media break study'],
];

/** The portal's own call, with the message the tool shows when one fails. */
const call = async <T,>(action: string, data?: Record<string, unknown>): Promise<T> => {
  try {
    return await ask<T>(action, data);
  } catch (e) {
    throw e instanceof PortalError ? new Error(e.message) : e;
  }
};

/**
 * Participants' screenshots and what is read from them, for the people the
 * project manager has named (28 December 2026; it was on the dashboard, behind
 * the shared staff key).
 */
export function ResearchDataView() {
  const [study, setStudy] = useState<ResearchStudy>('schools');
  return (
    <>
      <p className="mpmb-hint">Only people named by the project manager can see this. Every screenshot you open, change or download is recorded with your name.</p>
      <div className="mpmb-issue__chips" role="group" aria-label="Study">
        {STUDIES.map(([k, l]) => (
          <button key={k} type="button" className={`mpmb-issue__chip${study === k ? ' is-on' : ''}`} aria-pressed={study === k} onClick={() => setStudy(k)}>
            {l}
          </button>
        ))}
      </div>
      <ResearchData key={study} ask={call} study={study} />
    </>
  );
}
