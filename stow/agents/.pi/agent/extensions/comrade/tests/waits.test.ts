// A comrade call never holds back a message for the agent, and an interrupted call never stops its
// comrade: a message that arrives while a call waits for a comrade's answer ends the wait, as does
// an abort, and the comrade goes on in the background.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Tool } from "../../test/fake-pi.ts";
import { load } from "../../test/pi.ts";
import { fixture } from "./fixture.ts";
import { conversationOf, until } from "./interrupted.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
type Result = Awaited<ReturnType<Tool["execute"]>>;
type Details = import("../index.ts").Details;
type Delivery = import("../index.ts").Delivery;

const text = (result: Result) => {
  const [first] = result.content;
  assert(first?.type === "text");
  return first.text;
};
const details = (result: Result) => result.details as Details;

/** A message the user sends, as Pi tells extensions of it: queued while the agent works. */
const typed = (streamingBehavior?: "steer" | "followUp") => ({
  type: "input",
  text: "Stop and look at this",
  source: "interactive",
  ...(streamingBehavior ? { streamingBehavior } : {}),
});

/** What the agent reads once a message, or an abort, has ended its wait for comrade #id. */
const handed = (id: number, why = "A message for you arrived") =>
  `${why}, so comrade #${id} goes on in the background. Its answer will arrive as a [comrade #${id} …] message, between your tool calls while you work or in a new turn if you have finished, so there is no need to check on it. Stop it with the comrades tool if you no longer need it.`;

/** Whether a call is still waiting after a moment. */
const stillWaiting = async (call: Promise<unknown>) => {
  let done = false;
  void call.then(() => {
    done = true;
  });
  await sleep(200);
  return !done;
};

test("a message for the agent ends a foreground wait, and the comrade goes on in the background", async (t) => {
  const { call, pi, ctx, comrades, delivered, cwd } = fixture(t, "gated");
  const gate = join(cwd, "gate");
  const controller = new AbortController();
  const waiting = call({ task: gate, wait: true }, controller.signal);
  const conversation = join(cwd, "parent.comrades", "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked");
  pi.emit("input", typed("steer"), ctx);
  const result = await waiting;
  assert.equal(text(result), handed(1));
  assert.equal(details(result).id, 1);
  assert.equal(details(result).background, true);
  assert.deepEqual(result.structuredContent, { number: 1, background: true });
  // A background run now: listed, and saved so that it resumes if Pi exits.
  assert.match(text(await comrades({})), /^#1 · /u);
  assert.equal(runs.readRuns(conversationOf(result))[0]?.background, true);
  // Esc in the turn it left no longer reaches it.
  controller.abort();
  await sleep(100);
  assert.match(text(await comrades({})), /^#1 · /u);
  // Its answer arrives as a message.
  writeFileSync(gate, "");
  const [message] = await delivered(1);
  assert.match(String(message[0].content), /^\[comrade #1 finished\] .*\n\nOpened\./u);
  assert.equal((message[0].details as Delivery).run, "call");
});

test("a follow-up message ends the wait too, and one already waiting ends it at once", async (t) => {
  const followUp = fixture(t, "hang");
  const waiting = followUp.call({ task: "x", wait: true });
  followUp.pi.emit("input", typed("followUp"), followUp.ctx);
  assert.equal(text(await waiting), handed(1));
  await followUp.comrades({ stop: [1] });

  // Pi says a message waits behind the agent's calls before the call starts.
  const queued = fixture(t, "hang", { queued: () => true });
  assert.equal(text(await queued.call({ task: "x", wait: true })), handed(1));
  await queued.comrades({ stop: [1] });
});

test("another comrade's answer ends a foreground wait", async (t) => {
  const { call, delivered, comrades, cwd } = fixture(t, "gated");
  const gate = join(cwd, "gate");
  await call({ task: gate }, undefined, undefined, "first");
  const waiting = call(
    { task: "#scenario hang\nWait", wait: true },
    undefined,
    undefined,
    "second",
  );
  writeFileSync(gate, "");
  const [message] = await delivered(1);
  assert.match(String(message[0].content), /^\[comrade #1 finished\] /u);
  assert.equal(text(await waiting), handed(2));
  await comrades({ stop: [2] });
});

test("the wait goes on where no message is queued, or where the comrade could not go on", async (t) => {
  // A message while the agent is idle is not queued behind its calls.
  const idle = fixture(t, "gated");
  const gate = join(idle.cwd, "gate");
  const waiting = idle.call({ task: gate, wait: true });
  idle.pi.emit("input", typed(), idle.ctx);
  assert(await stillWaiting(waiting));
  writeFileSync(gate, "");
  assert.match(text(await waiting), /^Opened\./u);

  // Print mode ends with the turn, before a later answer could arrive.
  const printed = fixture(t, "gated", { mode: "print", queued: () => true });
  const printGate = join(printed.cwd, "gate");
  const printing = printed.call({ task: printGate, wait: true });
  printed.pi.emit("input", typed("steer"), printed.ctx);
  assert(await stillWaiting(printing));
  writeFileSync(printGate, "");
  assert.match(text(await printing), /^Opened\./u);
});

test("an aborted call stops waiting at once, and its comrade goes on in the background", async (t) => {
  const { call, comrades, delivered, cwd } = fixture(t, "gated");
  const gate = join(cwd, "gate");
  const controller = new AbortController();
  const waiting = call({ task: gate, wait: true }, controller.signal);
  const conversation = join(cwd, "parent.comrades", "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked");
  const began = Date.now();
  controller.abort();
  const result = await waiting;
  assert(Date.now() - began < 1000, "without waiting for the comrade");
  assert.equal(text(result), handed(1, "The call was interrupted"));
  assert.equal(details(result).background, true);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { number: 1, background: true });
  assert.match(text(await comrades({})), /^#1 · /u);
  writeFileSync(gate, "");
  const [message] = await delivered(1);
  assert.match(String(message[0].content), /^\[comrade #1 finished\] .*\n\nOpened\./u);
  // A call aborted before it started starts nothing.
  assert.equal(
    text(await call({ task: "x", wait: true }, controller.signal)),
    "Comrade #2 stopped.",
  );
});
