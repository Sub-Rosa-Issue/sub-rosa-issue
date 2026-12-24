import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildLifecycleTranscript,
  lifecycleKeyboardTarget,
  reduceLifecyclePlayback,
  type DemoTrace,
} from "./trace.js";

const steps: DemoTrace["lifecycle"] = [
  { phase: "create_round", label: "Create", detail: "Round created", status: "done", timestampMs: 100 },
  { phase: "commit", label: "Commit", detail: "Bids committed", status: "done", timestampMs: 100 },
  { phase: "settle", label: "Settle", detail: "Round settled", status: "done", timestampMs: 200 },
];

test("transcript groups repeated timestamps under one deterministic event label", () => {
  const transcript = buildLifecycleTranscript(steps);
  assert.deepEqual(
    transcript.map(({ phaseIndex, eventLabel }) => [phaseIndex, eventLabel]),
    [[0, "Event 01"], [1, "Event 01"], [2, "Event 02"]],
  );
});

test("playback seeking pauses and ticks advance without changing focus state", () => {
  const playing = reduceLifecyclePlayback(
    { activeIndex: 0, playing: true },
    { type: "seek", index: 2 },
    steps.length,
  );
  assert.deepEqual(playing, { activeIndex: 2, playing: false });
  assert.deepEqual(
    reduceLifecyclePlayback({ activeIndex: 0, playing: true }, { type: "tick" }, steps.length),
    { activeIndex: 1, playing: true },
  );
  assert.deepEqual(
    reduceLifecyclePlayback({ activeIndex: 1, playing: true }, { type: "pause" }, steps.length),
    { activeIndex: 1, playing: false },
  );
});

test("keyboard controls seek rows with arrow keys and Home/End", () => {
  assert.equal(lifecycleKeyboardTarget("ArrowDown", 0, 3), 1);
  assert.equal(lifecycleKeyboardTarget("ArrowUp", 1, 3), 0);
  assert.equal(lifecycleKeyboardTarget("End", 1, 3), 2);
  assert.equal(lifecycleKeyboardTarget("Home", 2, 3), 0);
  assert.equal(lifecycleKeyboardTarget("Tab", 0, 3), undefined);
});
