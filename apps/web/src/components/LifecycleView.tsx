import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { DemoTrace } from "../demo/trace";
import {
  buildLifecycleTranscript,
  lifecycleKeyboardTarget,
  reduceLifecyclePlayback,
} from "../demo/trace";
import { formatCountdown, useDrandCountdown } from "../hooks/useDrandCountdown";
import { phaseIcon, usdc } from "../lib/format";

// ---------------------------------------------------------------------------
// Static step definitions — labels and details never change with phase.
// ---------------------------------------------------------------------------

interface StepDef {
  key: LifecycleStep;
  label: string;
  detail: string;
}

const STEPS: StepDef[] = [
  {
    key: "commit",
    label: "Commit",
    detail: "Bidders lock escrow and submit a sealed (tlock-encrypted) bid.",
  },
  {
    key: "reveal",
    label: "Reveal",
    detail:
      "Drand publishes round R. The keeper submits the BLS signature; the contract verifies on-chain and decrypts all bids simultaneously.",
  },
  {
    key: "settle",
    label: "Settle",
    detail:
      "Contract clears the winner, pays the operator, and refunds all other bidders. Balance returns to zero.",
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stepStatus(
  key: LifecycleStep,
  activeStep: LifecycleStep | null,
): "done" | "active" | "pending" {
  if (activeStep === null) return "pending";
  const activeIndex = STEPS.findIndex((s) => s.key === activeStep);
  const thisIndex = STEPS.findIndex((s) => s.key === key);
  if (thisIndex < activeIndex) return "done";
  if (thisIndex === activeIndex) return "active";
  return "pending";
}

export function LifecycleView({ trace }: { trace: DemoTrace }) {
  const transcript = useMemo(
    () => buildLifecycleTranscript(trace.lifecycle),
    [trace.lifecycle],
  );
  const [playback, dispatch] = useReducer(
    (state: { activeIndex: number; playing: boolean }, action: Parameters<typeof reduceLifecyclePlayback>[1]) =>
      reduceLifecyclePlayback(state, action, transcript.length),
    { activeIndex: 0, playing: false },
  );
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const rowButtons = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!playback.playing || prefersReducedMotion) return;
    const timer = window.setInterval(() => dispatch({ type: "tick" }), 1400);
    return () => window.clearInterval(timer);
  }, [playback.playing, prefersReducedMotion]);

  useEffect(() => {
    if (prefersReducedMotion && playback.playing) dispatch({ type: "pause" });
  }, [prefersReducedMotion, playback.playing]);

  const moveByKeyboard = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target = lifecycleKeyboardTarget(event.key, index, transcript.length);
    if (target === undefined) return;
    event.preventDefault();
    dispatch({ type: "seek", index: target });
    rowButtons.current[target]?.focus();
  };

  return (
    <section className="panel lifecycle-panel">
      <header className="panel-head cinematic-head">
        <p className="eyebrow">Cinematic lifecycle</p>
        <h2>One sealed round, opened for everyone at once.</h2>
      </header>

      <DrandRevealBanner revealRound={trace.meta.revealRound} />

      <div className="lifecycle-controls">
        <button
          type="button"
          onClick={() => dispatch({ type: "toggle" })}
          disabled={prefersReducedMotion}
          aria-label={playback.playing ? "Pause lifecycle playback" : "Play lifecycle playback"}
        >
          {playback.playing ? "Pause" : "Play"}
        </button>
        <span aria-live="polite">
          {transcript[playback.activeIndex]?.eventLabel ?? "No events"} ·{" "}
          {transcript[playback.activeIndex]?.label ?? ""}
        </span>
        {prefersReducedMotion && <span>Playback disabled by reduced-motion preference</span>}
      </div>
      <ol className="lifecycle" aria-label="Lifecycle transcript">
        {transcript.map((step, index) => (
          <li
            key={`${step.phase}-${step.phaseIndex}`}
            className={`lifecycle-step ${step.status} ${playback.activeIndex === index ? "transcript-active" : ""}`}
            aria-current={playback.activeIndex === index ? "step" : undefined}
          >
            <button
              ref={(element) => { rowButtons.current[index] = element; }}
              type="button"
              className="lifecycle-event"
              onClick={() => dispatch({ type: "seek", index })}
              onKeyDown={(event) => moveByKeyboard(event, index)}
              aria-label={`${step.eventLabel}: ${step.label}`}
            >
              <span className="lifecycle-index">{String(index + 1).padStart(2, "0")}</span>
              <span className="lifecycle-icon">{phaseIcon(step.status)}</span>
              <span>
                <strong>{step.label}</strong>
                <small>{step.eventLabel}</small>
                <span className="lifecycle-detail">{step.detail}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
