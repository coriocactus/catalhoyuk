// The comrade status, as a client that holds Pi open reads it: a new count at once, progress,
// usage, and the list of comrades at most every five seconds, and a last status as the session ends.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fake } from "../../test/fake-pi.ts";
import { load } from "../../test/pi.ts";

const { createStatus } = await load<typeof import("../status.ts")>("../status.ts", import.meta.url);
const { addUsage, emptyUsage } = await load<typeof import("../run.ts")>(
  "../run.ts",
  import.meta.url,
);
type Status = import("../status.ts").Status;
type StatusComrade = import("../status.ts").StatusComrade;

test("a new count goes at once, progress and usage at most every five seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let running = 0;
  const usage = emptyUsage();
  const sent: Status[] = [];
  const ui = fake<ExtensionUIContext>({
    setStatus: (key, text) => {
      assert.equal(key, "comrade");
      sent.push(JSON.parse(text ?? "null"));
    },
  });
  const status = createStatus(
    () => running,
    () => usage,
    () => [],
  );
  // Nothing is sent before a session opens, nor while nothing has run.
  status.heard();
  status.open(ui);
  status.update();
  assert.equal(sent.length, 0);

  running = 1;
  status.update();
  assert.deepEqual(sent, [
    {
      running: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      comrades: [],
    },
  ]);
  // Progress within five seconds of the last status waits for them to pass, once.
  t.mock.timers.tick(1000);
  status.heard();
  status.heard();
  addUsage(usage, {
    input: 100,
    output: 10,
    cacheRead: 50,
    cacheWrite: 5,
    cost: { input: 0.01, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.011 },
  });
  status.update();
  t.mock.timers.tick(3999);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(sent.at(-1), {
    running: 1,
    usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, cost: 0.011 },
    comrades: [],
  });
  // After a quiet spell, progress goes at once.
  t.mock.timers.tick(6000);
  status.heard();
  assert.equal(sent.length, 3);
  // An unchanged count and usage send nothing of themselves.
  status.update();
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 3);
  // A count that changes goes at once, however soon.
  running = 2;
  status.update();
  running = 0;
  status.update();
  assert.deepEqual(
    sent.slice(3).map((item) => item.running),
    [2, 0],
  );
  // As the session ends, what changed goes at once, and nothing after it.
  addUsage(usage, {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
  });
  status.close(true);
  assert.equal(sent.length, 6);
  assert.equal(sent.at(-1)?.usage.cost, 0.012);
  running = 1;
  status.update();
  status.heard();
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 6);
});

test("a session left for a /reload sends no last status", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const sent: string[] = [];
  const status = createStatus(
    () => 1,
    () => emptyUsage(),
    () => [],
  );
  status.open(fake<ExtensionUIContext>({ setStatus: (_key, text) => void sent.push(text ?? "") }));
  status.heard();
  status.close(false);
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 1, "only the count, as the session opened");
});

test("the list of comrades goes as progress does, and with every new count", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let running = 0;
  let comrades: StatusComrade[] = [];
  const sent: Status[] = [];
  const status = createStatus(
    () => running,
    () => emptyUsage(),
    () => comrades,
  );
  status.open(
    fake<ExtensionUIContext>({ setStatus: (_key, text) => sent.push(JSON.parse(text ?? "null")) }),
  );
  const comrade = (number: number, more: Partial<StatusComrade> = {}): StatusComrade => ({
    number,
    title: `Task ${number}`,
    doing: "thinking",
    model: "anthropic/claude-opus-5-5:high",
    seconds: 0,
    cost: 0,
    state: "running",
    background: true,
    ...more,
  });

  // A foreground comrade alone is listed, though nothing is counted.
  comrades = [comrade(1, { background: false })];
  status.update();
  assert.deepEqual(sent, [
    {
      running: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      comrades: [comrade(1, { background: false })],
    },
  ]);
  // A change to the list alone waits for five seconds to pass since the last status, once.
  t.mock.timers.tick(1000);
  comrades = [comrade(1, { background: false, doing: "calling read", seconds: 1 })];
  status.update();
  status.update();
  t.mock.timers.tick(3999);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].comrades[0].doing, "calling read");
  // An unchanged list sends nothing.
  status.update();
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 2);
  // A new count goes at once, with the list as it is, each comrade's process ID with it.
  running = 1;
  comrades = [comrade(1, { background: false }), comrade(2, { pid: 4321 })];
  status.update();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { ...sent[2], running: 1, comrades });
  // A run that has ended, its answer on its way, stays counted: its new state goes as progress.
  comrades = [comrade(2, { state: "answered", doing: "finished" })];
  status.update();
  assert.equal(sent.length, 3);
  t.mock.timers.tick(5000);
  assert.deepEqual(sent.at(-1), { ...sent[2], running: 1, comrades });
  // Its answer held, it leaves the count and the list together, at once.
  running = 0;
  comrades = [];
  status.update();
  assert.deepEqual(sent.at(-1), { ...sent[2], running: 0, comrades: [] });
  assert.equal(sent.length, 5);
});
