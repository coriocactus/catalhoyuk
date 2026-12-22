// The spinner on rows with work in progress: when its timer asks Pi for a frame, and when it rests.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { REST_MS, SPINNER_MS, Spinner } from "../shared/spinner.ts";

/** A spinner with one row, and the frames asked for. Pi draws each frame asked for at once. */
function spinning(t: TestContext, resting: () => boolean, news?: () => boolean) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const spinner = new Spinner<string>(() => true, resting);
  const seen = { frames: 0, spins: true };
  spinner.add("row", {
    redraw: () => {
      seen.frames++;
      spinner.drew("row");
    },
    spinning: () => seen.spins,
    settle: true,
    ...(news ? { news } : {}),
  });
  spinner.drew("row");
  t.after(() => spinner.stop(true));
  // An interval at a time: mocked timers that fire within one tick all read the time at its end.
  const tick = (ms: number) => {
    for (let at = 0; at < ms; at += SPINNER_MS) {
      t.mock.timers.tick(SPINNER_MS);
    }
  };
  return { spinner, seen, tick };
}

test("rows turn with every interval that no other frame drew them in", (t) => {
  const { seen, tick } = spinning(t, () => false);
  tick(SPINNER_MS);
  assert.equal(seen.frames, 0, "the frame that drew the row was in this interval");
  tick(10 * SPINNER_MS);
  assert.equal(seen.frames, 10);
});

test("rows at rest turn once a second, and at full pace again once they do not rest", (t) => {
  let resting = true;
  const { seen, tick } = spinning(t, () => resting);
  tick(10 * REST_MS);
  assert(seen.frames >= 9 && seen.frames <= 10, `${seen.frames} frames in 10 s`);
  const rested = seen.frames;
  resting = false;
  tick(10 * SPINNER_MS);
  assert.equal(seen.frames, rested + 10);
});

test("a frame that anything else draws counts for rows at rest", (t) => {
  const { spinner, seen, tick } = spinning(t, () => true);
  for (let second = 0; second < 10; second++) {
    tick(REST_MS - SPINNER_MS);
    spinner.drew("row"); // As the widget's clock makes Pi draw one.
  }
  assert.equal(seen.frames, 0);
});

test("a row at rest is drawn at once when it has news, and when it stops", (t) => {
  let news = false;
  const { seen, tick } = spinning(
    t,
    () => true,
    () => news,
  );
  tick(3 * SPINNER_MS);
  assert.equal(seen.frames, 0);
  news = true;
  tick(SPINNER_MS);
  assert.equal(seen.frames, 1);
  news = false;
  tick(3 * SPINNER_MS);
  assert.equal(seen.frames, 1);
  seen.spins = false;
  tick(SPINNER_MS);
  assert.equal(seen.frames, 2, "drawn once more, still");
  tick(10 * REST_MS);
  assert.equal(seen.frames, 2, "then forgotten");
});
