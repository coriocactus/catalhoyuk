// The fixture's own end: however a test leaves its comrades, their Pis exit before its folders go.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { load } from "../../test/pi.ts";
import { fixture } from "./fixture.ts";
import { startRow, until } from "./interrupted.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
type Fixture = ReturnType<typeof fixture>;

/**
 * The process of comrade #1's Pi, once it has its task. From then on, stopped, it records in its
 * conversation what it was cut off in, which creates the conversation's folder again if it is gone.
 */
async function atWork(f: Fixture): Promise<number> {
  const conversation = join(f.cwd, "parent.comrades", "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked");
  const pid = runs.readRuns(conversation)[0]?.child;
  assert(pid);
  return pid;
}

/**
 * Checks, once the fixtures' end has run, that the comrade's Pi has exited and their folders are
 * gone. A test's hooks run in the order they were registered, so this one runs after that end.
 */
function leavesNothing(t: TestContext, pid: number, ...fixtures: Fixture[]) {
  t.after(() => {
    assert(!runs.alive(pid), "its comrade's Pi has exited");
    for (const f of fixtures) {
      assert(!existsSync(f.cwd), "its folder is gone");
    }
  });
}

test("a test's end waits for a comrade the test stops later, in a hook of its own", async (t) => {
  const f = fixture(t, "hang");
  await f.call({ task: "x" });
  const pid = await atWork(f);
  t.after(() => f.comrades({ stop: [1] }));
  leavesNothing(t, pid, f);
});

test("a test's end waits for a comrade that a reloaded session in another folder took over", async (t) => {
  const before = fixture(t, "hang", { sessionId: "ends-reloaded" });
  const started = await before.call({ task: "x" });
  const pid = await atWork(before);
  before.shutdown("reload");
  const after = fixture(t, "hang", {
    sessionId: "ends-reloaded",
    reason: "reload",
    entries: [startRow(started)],
  });
  leavesNothing(t, pid, before, after);
});

test("a test's end stops a comrade parked for a reload that nothing followed", async (t) => {
  const f = fixture(t, "hang", { sessionId: "ends-parked" });
  await f.call({ task: "x" });
  const pid = await atWork(f);
  f.shutdown("reload");
  leavesNothing(t, pid, f);
});

test("a test's end waits for the comrades of a session the test shut down without waiting", async (t) => {
  const f = fixture(t, "hang");
  await f.call({ task: "x" });
  const pid = await atWork(f);
  f.shutdown();
  leavesNothing(t, pid, f);
});

test("a test's end stops a comrade whose call still waits for it", async (t) => {
  // In the terminal the comrade goes on without its call, and the session's end stops it.
  const terminal = fixture(t, "hang");
  void terminal.call({ task: "x", wait: true });
  leavesNothing(t, await atWork(terminal), terminal);
  // In print mode it cannot, so the call's end is its own.
  const printed = fixture(t, "hang", { mode: "print" });
  void printed.call({ task: "x", wait: true });
  leavesNothing(t, await atWork(printed), printed);
});
