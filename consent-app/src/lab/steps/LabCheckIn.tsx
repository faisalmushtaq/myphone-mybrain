import { useEffect, useState } from "react";
import { getApi } from "../../api";
import { Button } from "../../components/ui/Button";
import { Callout } from "../../components/ui/Callout";
import { ChoiceField, FieldWrapper } from "../../components/ui/Field";
import { announce } from "../../lib/announce";
import { describeError, labClientInfo, labSession } from "../api";
import { labCheckInDays, labStoryCheckIn } from "../booking";
import { labStudy } from "../config";
import { LabShell } from "../LabShell";
import { ShotPicker } from "../ShotPicker";
import { useLab, useLabGroup } from "../store";
import { useLabSender } from "../useLabSender";
import type { FieldError } from "../validation";

/**
 * The weekly check-in (26 October 2026), on days 8, 15, 22 and 29 of the
 * break: a few quick questions and a screenshot of this week's screen time
 * (required). The halfway one, on day 15, is followed by MyStory (required);
 * the others end there. Which week it is comes from the server, from the day
 * of the break. The answers are filed under the participant ID; the
 * screenshots go with them, linked to the check-in.
 */
export function LabCheckIn() {
  const { state, dispatch } = useLab();
  const { forms, words, group } = useLabGroup();
  const labCheckInForm = forms.checkIn;
  const { send, busy: sending } = useLabSender();
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);
  const errs = Object.fromEntries(errors.map((e) => [e.field, e.message]));
  const ready = state.codeConfirmed && state.submission.consentStage === "sent";
  const answers = state.checkIn.answers;
  const pending = state.screenshots.filter((s) => s.status !== "sent");
  const answered = Boolean(state.checkIn.checkInId);
  // Which weekly check-in is open (1 to 4), from the server; the halfway one has MyStory.
  const number = state.progress?.checkInNumber ?? 1;
  const withStory = number === labStoryCheckIn;
  // Screenshots already in for this check-in: sent from this device, or (on another device) counted by the server.
  const shotsIn = Math.max(
    state.screenshots.filter((s) => s.status === "sent").length,
    state.progress?.checkInShots ?? 0,
  );
  // One check-in a week: this week's, already sent (on any device), carries on, with its screenshot (and story) still to come.
  const earlierId = state.progress?.storyRepeatAllowed
    ? null
    : (state.progress?.checkInId ?? null);
  useEffect(() => {
    if (!state.checkIn.checkInId && earlierId)
      dispatch({
        type: "checkin-sent",
        checkInId: earlierId,
        receivedAt: state.progress?.lastCheckInAt ?? new Date().toISOString(),
        count: number,
      });
  }, [
    number,
    earlierId,
    state.checkIn.checkInId,
    state.progress?.lastCheckInAt,
    dispatch,
  ]);
  const answersHere = Object.values(answers).some((v) => (v ?? "").trim());
  // The week is filled in from the check-in (the participant can change it).
  useEffect(() => {
    if (!state.checkIn.checkInId && !answers.week && labCheckInForm.questions.some((q) => q.id === "week"))
      dispatch({ type: "checkin-answer", questionId: "week", value: String(number) });
  }, [number, answers.week, state.checkIn.checkInId, labCheckInForm, dispatch]);

  /** An answer, or a screenshot, takes away its own message at once; the others stay until they are dealt with. */
  const settled = (field: string) =>
    setErrors((prev) => prev.filter((e) => e.field !== field));

  const validate = (): FieldError[] => {
    const found: FieldError[] = [];
    for (const q of labCheckInForm.questions) {
      const value = (answers[q.id] ?? "").trim();
      if (q.required && !value)
        found.push({
          field:
            q.type === "choice"
              ? `lab-q-${q.id}-${q.options[0].value}`
              : `lab-q-${q.id}`,
          message: `Please answer: ${q.text}`,
        });
      if (q.type === "text" && value.length > q.maxLength)
        found.push({
          field: `lab-q-${q.id}`,
          message: `Please keep this under ${q.maxLength} characters.`,
        });
    }
    return found;
  };

  const submit = async () => {
    setErrors([]);
    const found = answered ? [] : validate();
    // The screenshot is required (20 October 2026).
    if (!pending.length && !shotsIn)
      found.push({
        field: "lab-files",
        message:
          "Add a screenshot of your screen time for the past week: the check-in needs one.",
      });
    if (found.length) {
      setErrors(found);
      return;
    }
    setBusy(true);
    try {
      let checkInId = state.checkIn.checkInId;
      if (!checkInId) {
        const session = await labSession(state.session, (s) =>
          dispatch({ type: "session", session: s }),
        );
        const tidy = Object.fromEntries(
          labCheckInForm.questions
            .filter((q) => (answers[q.id] ?? "").trim())
            .map((q) => [q.id, (answers[q.id] ?? "").trim()]),
        );
        const result = await getApi().submitLabCheckIn(session, {
          participantCode: state.code,
          formId: labCheckInForm.id,
          formVersion: labCheckInForm.version,
          answers: tidy,
          client: labClientInfo(),
        });
        dispatch({
          type: "checkin-sent",
          checkInId: result.checkInId,
          receivedAt: result.receivedAt,
          count: result.count,
        });
        checkInId = result.checkInId;
        announce("Check-in sent.");
      }
      if (pending.length) {
        const sent = await send(["screenshot"], { checkInId });
        if (!sent.ok) {
          setErrors([
            {
              field: "lab-files",
              message: `Your answers are in, but the screenshots did not go: ${sent.message ?? "please try again."}`,
            },
          ]);
          return;
        }
      }
      // MyStory follows the halfway check-in only (required, 20 October 2026; weekly check-ins, 26 October 2026), then the summary;
      // once the break's story is in, straight to the summary (one story a phase, 19 October 2026, apart from the team's test accounts).
      const told =
        (state.progress?.stories?.mid ?? 0) > 0 &&
        state.progress?.storyRepeatAllowed !== true;
      dispatch({ type: "go-to", stepId: !withStory || told ? "done" : "mystory" });
    } catch (error) {
      setErrors([
        { field: "lab-files", message: describeError(error, "your check-in") },
      ]);
    } finally {
      setBusy(false);
    }
  };

  // The control group has no check-in (22 October 2026).
  if (ready && group === "control") {
    return (
      <LabShell kicker="Check-in" title="There is no check-in for you." hideContinue hideBack>
        <p>
          In your part of the study there is nothing to do between your visits. About a week before your second visit, we
          remind you to send your screen-time screenshots and app data again.
        </p>
      </LabShell>
    );
  }

  if (!ready) {
    return (
      <LabShell
        kicker={words.midName}
        title="First, tell us who you are."
        intro={
          <p>
            Your details find your record, so your answers join up with the rest
            of your data.
          </p>
        }
        hideContinue
        hideBack
      >
        <div className="mpmb-actions">
          <Button
            variant="primary"
            arrow
            onClick={() =>
              dispatch({ type: "go-to", stepId: "participant-id" })
            }
          >
            Enter my details
          </Button>
        </div>
      </LabShell>
    );
  }

  return (
    <LabShell
      kicker={`${words.midName} ${number} of ${labCheckInDays.length}`}
      title={words.checkInTitle}
      intro={
        <p>
          A few quick questions about the past week{withStory ? ", then your story for MyStory" : ""}. There are no right
          answers, and nothing here changes your payment or your place in the study.
        </p>
      }
      errors={errors}
      onContinue={() => void submit()}
      continueLabel={
        answered
          ? pending.length
            ? "Send my screenshots"
            : "Continue"
          : "Send my check-in"
      }
      continueLoading={busy || sending}
      width="wide"
    >
      {answered && (
        <Callout tone="success" role="status">
          <p>
            Your answers are in.{" "}
            {pending.length
              ? "Your screenshots still need to go."
              : shotsIn
                ? ""
                : "Add a screenshot of your screen time below to finish."}
          </p>
        </Callout>
      )}
      {(!answered || answersHere) && (
        <section aria-labelledby="checkin-questions" className="mpmb-checkin">
          <h2 className="mpmb-h2" id="checkin-questions">
            1. A few questions
          </h2>
          {labCheckInForm.questions.map((q) =>
            q.type === "choice" ? (
              <ChoiceField
                key={q.id}
                id={`lab-q-${q.id}`}
                name={`lab-q-${q.id}`}
                legend={q.text}
                hint={q.hint}
                value={answers[q.id] ?? null}
                onChange={(v) => {
                  if (answered) return;
                  settled(`lab-q-${q.id}-${q.options[0].value}`);
                  dispatch({
                    type: "checkin-answer",
                    questionId: q.id,
                    value: v,
                  });
                }}
                options={q.options}
                error={errs[`lab-q-${q.id}-${q.options[0].value}`]}
              />
            ) : (
              <FieldWrapper
                key={q.id}
                id={`lab-q-${q.id}`}
                label={q.text}
                hint={q.hint}
                error={errs[`lab-q-${q.id}`]}
              >
                <textarea
                  id={`lab-q-${q.id}`}
                  className="mpmb-input mpmb-input--area"
                  rows={4}
                  maxLength={q.maxLength}
                  value={answers[q.id] ?? ""}
                  readOnly={answered}
                  onChange={(e) =>
                    dispatch({
                      type: "checkin-answer",
                      questionId: q.id,
                      value: e.target.value,
                    })
                  }
                  aria-describedby={q.hint ? `lab-q-${q.id}-hint` : undefined}
                />
              </FieldWrapper>
            ),
          )}
        </section>
      )}

      <section aria-labelledby="checkin-shots" id="lab-files" tabIndex={-1}>
        <h2 className="mpmb-h2" id="checkin-shots">
          2. This week’s screen time
        </h2>
        <p>
          A screenshot of your Screen Time (iPhone: Settings, Screen Time, See
          All App &amp; Website Activity) or Digital Wellbeing (Android:
          Settings, Digital Wellbeing) for the past week. The weekly chart and
          the list of apps are the most useful.
        </p>
        <ShotPicker busy={busy || sending} onAdded={() => settled("lab-files")} />
      </section>
      <p className="mpmb-hint">
        Sent to the study’s secure storage at the University of Leeds, labelled
        with your participant ID{" "}
        <strong className="mpmb-mono">{state.code}</strong>. {words.problems}{" "}
        Contact {labStudy.contact.name} at{" "}
        <a href={`mailto:${labStudy.contact.email}`}>
          {labStudy.contact.email}
        </a>
        .
      </p>
    </LabShell>
  );
}
