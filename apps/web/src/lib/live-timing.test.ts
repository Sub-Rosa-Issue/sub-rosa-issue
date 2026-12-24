import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDeadlineViews, observeTime, createTimingReference, classifyDeadline,
  isClockJump, markStale, orderDeadlines, CLOCK_SKEW_THRESHOLD_MS,
} from "./live-timing";

const commit = { id: "commit", timeMs: 100_000 };
const reveal = { id: "reveal", timeMs: 200_000 };

test("upcoming and elapsed", () => {
  const r = createTimingReference(50_000);
  const views = buildDeadlineViews([commit, reveal], r);
  assert.deepEqual(views.map((v) => [v.deadline.id, v.phase, v.secondsRemaining]),
    [["commit", "upcoming", 50], ["reveal", "upcoming", 150]]);
  const past = buildDeadlineViews([commit], createTimingReference(150_000));
  assert.equal(past[0].phase, "elapsed");
  assert.equal(past[0].secondsRemaining, 0);
});

test("clock jump flagged", () => {
  const { jump } = observeTime(createTimingReference(1_000), 1_000 + CLOCK_SKEW_THRESHOLD_MS + 1);
  assert.equal(jump?.significant, true);
  assert.equal(jump?.deltaMs, CLOCK_SKEW_THRESHOLD_MS + 1);
  const small = observeTime(createTimingReference(1_000), 1_000 + 100);
  assert.equal(small.jump, null);
});

test("backwards clock is flagged too", () => {
  const { jump } = observeTime(createTimingReference(50_000), 40_000);
  assert.equal(jump?.significant, true);
  assert.equal(jump?.deltaMs, -10_000);
});

test("stale after 60s past deadline", () => {
  const past = classifyDeadline(commit, 100_001);
  assert.equal(past.phase, "elapsed");
  const stale = markStale(past, 100_001 + 60_001);
  assert.equal(stale.phase, "stale");
  const fresh = markStale(past, 100_001 + 1_000);
  assert.equal(fresh.phase, "elapsed");
});

test("order is deterministic by time", () => {
  const views = orderDeadlines([reveal, commit].map((d) => classifyDeadline(d, 0)));
  assert.deepEqual(views.map((v) => v.deadline.id), ["commit", "reveal"]);
});

test("clock unreliable is propagated", () => {
  const views = buildDeadlineViews([commit], createTimingReference(0), { clockUnreliable: true });
  assert.equal(views[0].clockUnreliable, true);
});

test("jump does not mutate inputs", () => {
  const inputs = [commit, reveal];
  buildDeadlineViews(inputs, createTimingReference(0));
  assert.deepEqual(inputs, [commit, reveal]);
});
