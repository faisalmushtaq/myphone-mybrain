import { useEffect, useRef, type ComponentType } from 'react';
import { HandoverScreen } from './components/HandoverScreen';
import { ProgressNav } from './components/ProgressNav';
import { PrototypePanel } from './components/PrototypePanel';
import { buildJourney } from './model/journey';
import { firstIncomplete } from './state/useSync';
import { usage } from './lib/usage';
import type { StepId } from './model/types';
import { StoreProvider, useStore } from './state/context';
import { useSync } from './state/useSync';
import { AssentDeclined } from './steps/AssentDeclined';
import { ChildAssent } from './steps/ChildAssent';
import { ChildDetails } from './steps/ChildDetails';
import { Done } from './steps/Done';
import { ParentConsent } from './steps/ParentConsent';
import { ParentDetails } from './steps/ParentDetails';
import { OptOut } from './steps/OptOut';
import { ParentMore, ParentQuestions } from './steps/ParentQuestions';
import { PhoneSource } from './steps/PhoneSource';
import { PhoneUse } from './steps/PhoneUse';
import { Resume } from './steps/Resume';
import { Check } from './steps/Check';
import { Welcome } from './steps/Welcome';

const steps: Record<StepId, ComponentType> = {
  welcome: Welcome,
  'opt-out': OptOut,
  resume: Resume,
  'child-details': ChildDetails,
  'parent-details': ParentDetails,
  'parent-consent': ParentConsent,
  'parent-questions': ParentQuestions,
  'phone-source': PhoneSource,
  'child-assent': ChildAssent,
  'assent-declined': AssentDeclined,
  'phone-use': PhoneUse,
  'parent-more': ParentMore,
  check: Check,
  done: Done,
};

/**
 * Keeps the browser's Back button in step with the journey: each step (and
 * each handover) is a history entry, going back returns to the previous
 * step, and going forward is ignored so validation is never skipped.
 */
function useHistorySync() {
  const { state, dispatch } = useStore();
  const depth = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const key = state.handover ? `${state.stepId}>handover` : state.stepId;

  useEffect(() => {
    const current = window.history.state as { mpmb?: string; depth?: number } | null;
    if (current?.mpmb === key) {
      depth.current = current.depth ?? 0;
      return;
    }
    if (current?.mpmb === undefined) {
      window.history.replaceState({ mpmb: key, depth: 0 }, '');
      depth.current = 0;
      return;
    }
    depth.current += 1;
    window.history.pushState({ mpmb: key, depth: depth.current }, '');
  }, [key]);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const target = e.state as { mpmb?: string; depth?: number } | null;
      const s = stateRef.current;
      if (target && typeof target.depth === 'number' && target.depth < depth.current) {
        depth.current = target.depth;
        if (s.handover) {
          dispatch({ type: 'cancel-handover' });
          return;
        }
        const stepId = (target.mpmb ?? '').split('>')[0] as StepId;
        if (buildJourney(s).includes(stepId) && stepId !== s.stepId) dispatch({ type: 'go-to', stepId });
        else dispatch({ type: 'back' });
        return;
      }
      window.history.pushState({ mpmb: key, depth: depth.current }, '');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [dispatch, key]);
}

/**
 * Saves the record in the background: first the moment the parent signs (or
 * a young person of 16 or over on their own agrees), then again shortly after each
 * answer or change, on whichever step it is made (decided 7 October 2026:
 * everything a family gives after signing is kept and used, even if they
 * stop part-way). Leaving the page or switching apps saves straight away.
 * A failed save is tried again when something else changes, and the status
 * line offers a retry; nothing loops.
 */
function SyncManager() {
  const { state } = useStore();
  const { sendConsent, dirty, snapshot } = useSync();
  const { stepId } = state;
  const { consentStage } = state.submission;
  const failedOn = useRef<string | null>(null);
  if (consentStage === 'failed' && failedOn.current === null) failedOn.current = snapshot ?? '';
  if (consentStage !== 'failed') failedOn.current = null;
  const ready = firstIncomplete(state) === null;
  const due = state.resume
    ? // Carrying on later: a yes goes on the way to the screenshots; a no goes when they press Finish (src/steps/AssentDeclined.tsx), so it can still be changed until then.
      state.resume.canAgree && stepId === 'phone-use' && ready && consentStage === 'idle'
    : ready && (consentStage === 'idle' || (consentStage === 'sent' && dirty) || (consentStage === 'failed' && snapshot !== failedOn.current));
  const dueRef = useRef(due);
  // Leaving the page also tries a failed save again.
  dueRef.current = due || (consentStage === 'failed' && ready && !state.resume);

  useEffect(() => {
    if (consentStage === 'failed') usage.saveFailed();
  }, [consentStage]);

  // A save that failed is tried again on its own, sooner then less often, for as long as the page is open (found by the
  // failure test, 17 October 2026: before, it was tried again only when something changed, so a parent who signed and moved
  // on, or closed the page, could leave nothing saved). "Try again" still shows, for anyone who'd rather tap.
  const retries = useRef(0);
  useEffect(() => {
    if (consentStage === 'sent') retries.current = 0;
    if (consentStage !== 'failed' || !ready || state.resume) return;
    const wait = [2000, 5000, 10000, 20000, 40000][retries.current] ?? 60000;
    const timer = window.setTimeout(() => {
      retries.current += 1;
      void sendConsent();
    }, wait);
    return () => window.clearTimeout(timer);
  }, [consentStage, ready, state.resume, sendConsent]);

  useEffect(() => {
    if (!due) return;
    const timer = window.setTimeout(() => void sendConsent(), consentStage === 'idle' ? 300 : 1200);
    return () => window.clearTimeout(timer);
  }, [due, snapshot, consentStage, sendConsent]);

  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === 'hidden' && dueRef.current) void sendConsent();
    };
    document.addEventListener('visibilitychange', flush);
    return () => document.removeEventListener('visibilitychange', flush);
  }, [sendConsent]);
  return null;
}

/** Tells the anonymous usage counter which step is on screen and which way through the form this is (src/lib/usage.ts). */
function useUsage() {
  const { state } = useStore();
  const key = state.handover ? `${state.stepId}>handover` : state.stepId;
  useEffect(() => usage.app('family'), []);
  useEffect(() => usage.part(key), [key]);
  useEffect(() => {
    if (state.route) usage.variant(state.route);
  }, [state.route]);
}

function Shell() {
  const { state } = useStore();
  useHistorySync();
  useUsage();
  const Step = steps[state.stepId];
  const showProgress = state.stepId !== 'welcome' && state.stepId !== 'done' && state.stepId !== 'opt-out' && state.stepId !== 'resume' && !state.resume;
  const showHandover = state.handover !== null;

  return (
    <div className="mpmb-frame">
      <div className={`mpmb-band${showProgress ? '' : ' mpmb-band--slim'}`}>
        <div className="mpmb-band__inner">
          <p className="mpmb-band__kicker">
            Phone use and screen time
          </p>
          {showProgress && <ProgressNav />}
        </div>
      </div>
      {/* The page around the form is already the main landmark. */}
      <div className="mpmb-main" id="mpmb-main">
        {showHandover ? <HandoverScreen /> : <Step />}
      </div>
      <SyncManager />
      {/* One permanent live region for upload and sending announcements (see lib/announce.ts). */}
      <div id="mpmb-live" className="mpmb-sr-only" aria-live="polite" aria-atomic="true" />
      {__PROTOTYPE__ && <PrototypePanel />}
    </div>
  );
}

export function App() {
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}
