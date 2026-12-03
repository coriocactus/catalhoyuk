// Reconciling a background run that never answered, when its session next starts: which run
// records hold it back, what an answer found in its conversation needs, and how a run resumes
// while the Pi of the run it resumes still runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fake, type Tool } from "../../test/fake-pi.ts";
import { load, themes } from "../../test/pi.ts";
import { fixture, holdOpen, render } from "./fixture.ts";
import { conversationOf, cutMidCall, savedMessage, startRow, until } from "./interrupted.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
const { steering } = await load<typeof import("../run.ts")>("../run.ts", import.meta.url);
const { hostedUsage } = await load<typeof import("../background.ts")>(
  "../background.ts",
  import.meta.url,
);
type Delivery = import("../index.ts").Delivery;
type Sent = Parameters<ExtensionAPI["sendMessage"]>;
type Result = Awaited<ReturnType<Tool["execute"]>>;
type RenderContext = Parameters<NonNullable<Tool["renderResult"]>>[3];

const delivery = (sent: Sent) => sent[0].details as Delivery;
const body = (sent: Sent) => {
  const [message] = sent;
  assert(typeof message.content === "string");
  return message.content;
};
const text = (result: Result) => {
  const [first] = result.content;
  assert(first?.type === "text");
  return first.text;
};
/** What reached a comrade's Pi, as the echo scenario answers. */
const echoed = (answer: string) =>
  JSON.parse(/\{"args".*\}/u.exec(answer)?.[0] ?? "{}") as {
    args: string[];
    task: string;
    cwd: string;
  };
/** A process id no process has: past the largest any system gives. */
const GONE = 2 ** 22 + 12_345;
/** The note a comrade resumed mid-call reads, naming the call its conversation shows. */
const noted = (call: string) =>
  `[Your previous run was interrupted before it finished: the Pi that started you exited. These calls had not finished cleanly when it stopped, so each may or may not have taken effect: \`${call}\`. Check what they did before repeating any that change files or run commands.]\n\nResume your task from where you stopped, and end with your final answer as before.`;

/** A comrade's Pi that has not yet noticed its host is gone. */
function outliving(t: TestContext) {
  const comrade = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => comrade.kill());
  return comrade;
}

/**
 * A background comrade as its host's crash leaves it. Its run record names a host that is gone
 * and the comrade's Pi, which still runs, and its conversation ends in the call that Pi makes.
 */
async function crashed(t: TestContext) {
  const { started, session } = await cutMidCall(t);
  const old = outliving(t);
  runs.saveRun(session, { ...runs.readRuns(session)[0], owner: GONE, child: old.pid });
  // A Pi records the call it interrupts, and the reply it would have requested, only as it stops.
  const lines = readFileSync(session, "utf8").trimEnd().split("\n");
  writeFileSync(session, `${lines.slice(0, -2).join("\n")}\n`);
  return { started, session, old };
}

/** A command for a fixture's comrades, which counts the Pis the fixture starts. */
function counted() {
  const pis = { started: 0 };
  const command = () => {
    pis.started++;
    return process.execPath;
  };
  return { pis, command };
}

/** Saves messages in a conversation as its comrade's Pi does, each after the last. */
function append(session: string, ...messages: object[]) {
  const last = readFileSync(session, "utf8").trimEnd().split("\n").at(-1) ?? "{}";
  let parent = (JSON.parse(last) as { id?: string }).id ?? null;
  for (const message of messages) {
    const id = randomUUID();
    const entry = {
      type: "message",
      id,
      parentId: parent,
      timestamp: new Date().toISOString(),
      message: { ...message, timestamp: Date.now() },
    };
    appendFileSync(session, `${JSON.stringify(entry)}\n`);
    parent = id;
  }
}
/** A call's result. `error`: what its Pi records for a call it interrupts. */
const resultOf = (toolCallId: string, error?: string) => ({
  role: "toolResult",
  toolCallId,
  isError: error !== undefined,
  content: error === undefined ? [] : [{ type: "text", text: error }],
});
/** A reply that asks for one call. */
const asks = (id: string, name: string, args: object) => ({
  role: "assistant",
  stopReason: "toolUse",
  content: [{ type: "toolCall", id, name, arguments: args }],
});
/** What a comrade was told, in order, as its conversation holds it. */
const told = (session: string) =>
  readFileSync(session, "utf8")
    .trimEnd()
    .split("\n")
    .flatMap((line) => {
      const { message } = JSON.parse(line) as {
        message?: { role: string; content: { text?: string }[] };
      };
      return message?.role === "user" ? [message.content.map((part) => part.text).join("")] : [];
    });

test("a comrade another Pi resumed under a run of its own is left to that Pi", async (t) => {
  const { started, session } = await cutMidCall(t);
  // A fork's Pi resumed it, and replaced the start row's run record with its own.
  const [record] = runs.readRuns(session);
  runs.dropRuns(session, new Set([record.run]));
  runs.saveRun(session, { ...record, run: "resumed", owner: process.ppid, child: undefined });
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.equal(again.sent.length, 0, "not resumed here as well");
  assert.match(
    again.notices.at(-1) ?? "",
    /^Comrade #1 is still running in another Pi \(process \d+\)\.$/u,
  );
});

test("a comrade whose Pi outlived its host resumes at once, and runs once that Pi has exited", async (t) => {
  const { started, session, old } = await crashed(t);
  holdOpen(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pis, command } = counted();
  const again = fixture(t, "echo", { entries: [startRow(started)], mode: "rpc", command });
  // The session's start resumes it: the idle session holds its message ahead of any prompt, and
  // it counts, so a client that holds Pi open does not take Pi for done.
  assert.deepEqual(again.notices, []);
  assert.equal(again.sent.length, 1);
  const [resumed] = again.sent;
  assert.equal(delivery(resumed).status, "resumed");
  assert.deepEqual(resumed[1], { deliverAs: "steer", triggerTurn: false });
  const status = again.statuses.at(-1);
  assert.equal(status?.running, 1);
  assert.deepEqual(
    status?.comrades.map(({ number, doing, state, pid }) => ({ number, doing, state, pid })),
    [{ number: 1, doing: "starting", state: "running", pid: undefined }],
  );
  assert.match(
    text(await again.comrades({})),
    /^#1 · Survey the parser · [^·]+ · turn 1 · starting · /u,
  );
  // Its run record says that this Pi runs it. The interrupted run's stays while its Pi runs.
  assert.deepEqual(
    runs.readRuns(session).map(({ run, owner, child, phase }) => ({ run, owner, child, phase })),
    [
      { run: "call", owner: GONE, child: old.pid, phase: "asked" },
      { run: delivery(resumed).run, owner: process.pid, child: undefined, phase: "asked" },
    ],
  );
  // Its own Pi does not start while that Pi runs.
  for (let second = 0; second < 5; second++) {
    t.mock.timers.tick(1000);
  }
  await new Promise(setImmediate);
  assert.equal(pis.started, 0);

  // That Pi ends the call it was making and starts another, which it records as interrupted as
  // it stops. The note names what the conversation shows once that Pi has exited.
  append(
    session,
    resultOf("h1"),
    asks("h2", "bash", { command: "npm test" }),
    resultOf("h2", "Operation aborted"),
    { role: "assistant", content: [], stopReason: "aborted" },
  );
  old.kill();
  await once(old, "exit");
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  const [, answer] = await again.delivered(2);
  assert.equal(pis.started, 1);
  assert.equal(delivery(answer).status, "finished");
  assert.equal(delivery(answer).run, delivery(resumed).run);
  assert.equal(echoed(body(answer)).task, noted("$ npm test"));
  assert.deepEqual(
    runs.readRuns(session).map(({ run, phase }) => ({ run, phase })),
    [{ run: delivery(resumed).run, phase: "done" }],
    "the interrupted run's record went once its Pi had exited",
  );
});

test("a message to a comrade that waits for its old Pi is held, and steers its run once it starts", async (t) => {
  const { started, session, old } = await crashed(t);
  const { pis, command } = counted();
  // The session opens again, in its own directory.
  const home = dirname(dirname(session));
  const again = fixture(t, "steer", { entries: [startRow(started)], command, home });
  // It reaches the job, which holds it: no second Pi starts in the comrade's conversation.
  let taken = false;
  const sent = again.call({ task: "Only the lexer", to: 1 }).then((result) => {
    taken = true;
    return result;
  });
  await new Promise(setImmediate);
  assert.equal(taken, false);
  assert.equal(pis.started, 0);
  // Its start row shows the run from the session's start.
  const row = again.tool.renderResult?.(
    started,
    { expanded: false, isPartial: false },
    themes.theme,
    fake<RenderContext>({
      args: { title: "Survey the parser", task: "Survey the parser" },
      state: {},
      toolCallId: "call",
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 0,
      invalidate() {},
    }),
  );
  assert.match(
    render(row),
    /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Comrade #1 {2}Survey the parser {2}background · \d+s ▸$/u,
  );
  old.kill();
  await once(old, "exit");
  assert.match(
    text(await sent),
    /^Sent to comrade #1\. .* as a \[comrade #1 …\] message, as before\.$/u,
  );
  const [, answer] = await again.delivered(2);
  assert.equal(pis.started, 1, "one Pi, which read the note and then the message");
  assert.deepEqual(told(session), [
    "Survey the parser",
    noted("Read /tmp/forever.md"),
    steering("Only the lexer"),
  ]);
  assert.equal(
    body(answer).startsWith(
      `[comrade #1 finished] Survey the parser\n\nHeard: ${steering("Only the lexer")}\n\n`,
    ),
    true,
  );
});

test("a comrade whose old Pi never exits is delivered as failed, and takes no message meanwhile", async (t) => {
  const { started, session, old } = await crashed(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pis, command } = counted();
  const again = fixture(t, "echo", { entries: [startRow(started)], command });
  // A message held for its Pi is refused once the job ends without one.
  const refused = assert.rejects(
    again.call({ task: "Only the lexer", to: 1 }),
    /^Error: Comrade #1 did not take your message: it finished before your message reached it\.$/u,
  );
  for (let second = 0; second < 200; second++) {
    t.mock.timers.tick(1000);
  }
  t.mock.timers.reset();
  // An ordinary delivery, which starts a turn: the agent reads why.
  const [, failed] = await again.delivered(2);
  await refused;
  assert.equal(delivery(failed).status, "failed");
  assert.deepEqual(failed[1], { deliverAs: "steer", triggerTurn: true });
  assert.match(
    body(failed),
    /^\[comrade #1 failed\] Survey the parser\n\nNot resumed: the Pi of its interrupted run \(process \d+\) was still running after 15 seconds\. Continue it with to: 1 once that process has exited\.\n\n\[comrade #1: /u,
  );
  assert.match(text(await again.comrades({})), /^#1 · Survey the parser · failed, its answer on /u);

  // The interrupted run's record stays while its Pi runs, so a message starts no second Pi.
  assert.equal(runs.readRuns(session).find((saved) => saved.run === "call")?.child, old.pid);
  await assert.rejects(
    again.call({ task: "Only the lexer", to: 1 }),
    /^Error: The Pi of comrade #1's interrupted run \(process \d+\) is still running\. Send your message again once that process has exited, or start a new comrade\.$/u,
  );
  assert.equal(pis.started, 0);
  // Once it has exited, the comrade is continued as any other.
  old.kill();
  await once(old, "exit");
  const { result } = await again.followUp({ task: "Only the lexer", to: 1 });
  assert.equal(pis.started, 1);
  assert.match(
    echoed(text(result)).task,
    /^\[Your previous run was interrupted before it finished\. .*`Read \/tmp\/forever\.md`.*\]\n\nOnly the lexer$/u,
  );
});

test("a session that ends while a comrade waits for its old Pi stops the wait, and its next start resumes it", async (t) => {
  const { started, session, old } = await crashed(t);
  const { pis, command } = counted();
  process.env.PI_COMRADE_MAX_BACKGROUND = "1";
  t.after(() => {
    delete process.env.PI_COMRADE_MAX_BACKGROUND;
  });
  const again = fixture(t, "echo", { entries: [startRow(started)], command });
  const [resumed] = again.sent;
  // It holds its slot from the session's start.
  await assert.rejects(
    again.call({ task: "Then the lexer" }),
    /^Error: 1 background comrade is already running\. /u,
  );
  // Leaving the session stops the job as it stops any job, and waits for it.
  await again.pi.event("session_shutdown", { reason: "new" }, again.ctx);
  assert.equal(text(await again.comrades({})), "No background comrades are running.");
  old.kill();
  await once(old, "exit");
  assert.equal(again.sent.length, 1, "nothing is delivered into a session that ended");
  assert.equal(pis.started, 0);

  // Its message and its run record are what the session's next start resumes it from.
  const third = fixture(t, "echo", { entries: [startRow(started), savedMessage(resumed)] });
  assert.equal(delivery(third.sent[0]).status, "resumed");
  assert.equal(delivery(third.sent[0]).row, "call", "it keeps its start row");
  const [, answer] = await third.delivered(2);
  assert.equal(echoed(body(answer)).task, noted("Read /tmp/forever.md"));
  assert.equal(pis.started, 0, "the session that ended started no Pi");
  assert.deepEqual(
    runs.readRuns(session).map((saved) => saved.run),
    [delivery(third.sent[0]).run],
  );
});

test("a second restart while a comrade waits for its old Pi waits for that Pi in turn", async (t) => {
  const { started, session, old } = await crashed(t);
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  const [resumed] = again.sent;
  // That Pi exits in turn, as on a crash: its run record names a host that is gone.
  await again.pi.event("session_shutdown", { reason: "quit" }, again.ctx);
  const waiting = runs.readRuns(session).find((saved) => saved.run === delivery(resumed).run);
  assert(waiting);
  runs.saveRun(session, { ...waiting, owner: GONE });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pis, command } = counted();
  const entries = [startRow(started), savedMessage(resumed)];
  const third = fixture(t, "echo", { entries, command });
  assert.equal(third.sent.length, 1);
  assert.equal(delivery(third.sent[0]).status, "resumed");
  assert.notEqual(delivery(third.sent[0]).run, delivery(resumed).run);
  assert.equal(delivery(third.sent[0]).row, "call", "it keeps its start row");
  assert.equal(delivery(third.sent[0]).from, delivery(resumed).from);
  // The first run's record still names its Pi, and this run takes over from the one that waited.
  assert.deepEqual(
    runs.readRuns(session).map(({ run, owner, child }) => ({ run, owner, child })),
    [
      { run: "call", owner: GONE, child: old.pid },
      { run: delivery(third.sent[0]).run, owner: process.pid, child: undefined },
    ],
  );
  for (let second = 0; second < 5; second++) {
    t.mock.timers.tick(1000);
  }
  await new Promise(setImmediate);
  assert.equal(pis.started, 0, "not while the first run's Pi runs");
  old.kill();
  await once(old, "exit");
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  const [, answer] = await third.delivered(2);
  assert.equal(pis.started, 1);
  assert.equal(echoed(body(answer)).task, noted("Read /tmp/forever.md"));
});

test("a comrade whose old Pi answered before it exited is delivered that answer, without running again", async (t) => {
  const { started, session, old } = await crashed(t);
  const { pis, command } = counted();
  const hosted = hostedUsage().cost.total;
  const again = fixture(t, "echo", { entries: [startRow(started)], command });
  append(session, resultOf("h1"), {
    role: "assistant",
    stopReason: "stop",
    provider: "anthropic",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "The parser is fine." }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
  });
  old.kill();
  await once(old, "exit");
  const [resumed, answer] = await again.delivered(2);
  assert.equal(pis.started, 0);
  assert.equal(delivery(answer).status, "finished");
  assert.equal(delivery(answer).run, delivery(resumed).run);
  assert.deepEqual(answer[1], { deliverAs: "steer", triggerTurn: true });
  assert.match(
    body(answer),
    /^\[comrade #1 finished\] Survey the parser\n\nThe parser is fine\.\n\n\[comrade #1: anthropic\/claude-opus-5-5:xhigh · 2 turns · 1 call · /u,
  );
  // Its delivery says what the run cost, which the Pi that hosted it spent, not this one.
  assert.equal(delivery(answer).usage.cost.total, 0.011);
  assert.equal(hostedUsage().cost.total, hosted);
  // The session counts it once, under the run that spent it, up to its last reply: the run that
  // resumed it spent nothing.
  assert.deepEqual(
    again.entries.flatMap((entry) =>
      entry.type === "usage"
        ? [[entry.note, entry.usage.input, entry.usage.output, entry.usage.cost.total]]
        : [],
    ),
    [["comrade #1 · run call", 110, 15, 0.011]],
  );
});

test("a message to a comrade whose old Pi still runs is refused where nothing resumes it", async (t) => {
  const { started, session, old } = await crashed(t);
  const { pis, command } = counted();
  // Print mode ends with its turn, so it resumes nothing: no job holds the message.
  const printed = fixture(t, "echo", { entries: [startRow(started)], mode: "print", command });
  assert.equal(printed.sent.length, 0);
  await assert.rejects(
    printed.call({ task: "Then the lexer", to: 1 }),
    /^Error: The Pi of comrade #1's interrupted run \(process \d+\) is still running\. Send your message again once that process has exited, or start a new comrade\.$/u,
  );
  assert.equal(pis.started, 0);
  assert.equal(runs.readRuns(session)[0]?.child, old.pid, "its run record stays");
  old.kill();
  await once(old, "exit");
  const answer = await printed.call({ task: "Then the lexer", to: 1 });
  assert.equal(pis.started, 1);
  assert.match(text(answer), /^\(Ran in the foreground: /u);
});

test("a foreground run's record stays while its comrade's Pi runs, so a message starts no second Pi", async (t) => {
  const first = fixture(t, "echo", { mode: "print" });
  const answer = await first.call({ task: "Survey the parser", wait: true });
  const session = conversationOf(answer);
  // Its host crashed during a later call that waited for it, and its Pi runs on for a moment.
  const old = outliving(t);
  runs.saveRun(session, {
    run: "later",
    background: false,
    owner: GONE,
    child: old.pid,
    started: Date.now(),
    phase: "asked",
    task: "Then the lexer",
    files: [],
  });
  const { pis, command } = counted();
  const again = fixture(t, "echo", { entries: [startRow(answer)], mode: "print", command });
  assert.equal(runs.readRuns(session).length, 1, "the session's start keeps it");
  await assert.rejects(
    again.call({ task: "Then the lexer", to: 1 }),
    /^Error: The Pi of comrade #1's interrupted run \(process \d+\) is still running\. /u,
  );
  assert.equal(pis.started, 0);
  // Once that Pi has exited, the record is done with, as any foreground run's that no Pi runs.
  old.kill();
  await once(old, "exit");
  fixture(t, "echo", { entries: [startRow(answer)], mode: "print" });
  assert.deepEqual(runs.readRuns(session), []);
});

test("an answer in a comrade's conversation needs no attached file, and lasted until its last message", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "comrade-attached-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const attached = join(dir, "notes.md");
  writeFileSync(attached, "notes\n");
  const { started, session } = await cutMidCall(t, { files: [attached] });
  const [record] = runs.readRuns(session);
  // Its comrade answered, but Pi exited before the answer came back.
  const kept = readFileSync(session, "utf8")
    .trimEnd()
    .split("\n")
    .filter((line) => !line.includes('"aborted"') && !line.includes("Operation aborted"));
  const reply = {
    type: "message",
    id: "late",
    parentId: JSON.parse(kept.at(-1) ?? "{}").id ?? null,
    message: {
      role: "assistant",
      stopReason: "stop",
      provider: "anthropic",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "The parser is fine." }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      timestamp: record.started + 90_000,
    },
  };
  writeFileSync(session, `${[...kept, JSON.stringify(reply)].join("\n")}\n`);
  rmSync(attached);
  const again = fixture(t, "hang", { entries: [startRow(started)] });
  assert.equal(again.sent.length, 1);
  assert.equal(delivery(again.sent[0]).status, "finished");
  assert.equal(delivery(again.sent[0]).durationMs, 90_000);
});

test("a run record without a field it is read for is passed over, and its run still resumed", async (t) => {
  const { started, session } = await cutMidCall(t);
  const [record] = runs.readRuns(session);
  const { files: _files, ...fileless } = record;
  const damaged = [
    fileless,
    { ...record, files: [1] },
    { ...record, phase: "running" },
    { ...record, started: "yesterday" },
    { ...record, at: null },
    { ...record, background: "yes" },
    { ...record, child: "123" },
    { ...record, timeoutMs: "600" },
    { ...record, answer: { body: "The parser is fine." } },
  ];
  writeFileSync(runs.runsFile(session), JSON.stringify([...damaged, record]));
  assert.deepEqual(runs.readRuns(session), [record]);

  writeFileSync(runs.runsFile(session), JSON.stringify([{ ...fileless, phase: "starting" }]));
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.deepEqual(again.notices, []);
  assert.equal(delivery(again.sent[0]).status, "resumed");
  await again.delivered(2);
});

test("a resumed comrade runs where its conversation does, with the trust decided there", async (t) => {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "comrade-outside-")));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const { started, session } = await cutMidCall(t, { cwd: elsewhere });
  // A row saved before follow-ups kept their directory names none, or the caller's own.
  const details = { ...(started.details as Record<string, unknown>), cwd: undefined };
  const again = fixture(t, "echo", { entries: [startRow({ ...started, details })] });
  const [, answer] = await again.delivered(2);
  const body = answer[0].content;
  assert(typeof body === "string");
  const echoed = JSON.parse(/\{"args".*\}/u.exec(body)?.[0] ?? "{}") as {
    args: string[];
    cwd: string;
  };
  assert.equal(echoed.cwd, elsewhere);
  assert(echoed.args.includes("--no-approve"), "the caller's trust is not given elsewhere");
  assert.equal(readFileSync(session, "utf8").includes(elsewhere), true);
});

test("a session start resumes at most PI_COMRADE_MAX_BACKGROUND runs, and leaves the rest", async (t) => {
  t.after(() => {
    delete process.env.PI_COMRADE_MAX_BACKGROUND;
  });
  const first = fixture(t, "hang");
  const a = await first.call({ task: "First" }, undefined, undefined, "a");
  const b = await first.call({ task: "Second" }, undefined, undefined, "b");
  for (const started of [a, b]) {
    const session = conversationOf(started);
    await until(() => runs.readRuns(session)[0]?.phase === "asked");
  }
  await first.pi.event("session_shutdown", { reason: "quit" }, first.ctx);
  process.env.PI_COMRADE_MAX_BACKGROUND = "1";
  const again = fixture(t, "hang", { entries: [startRow(a, "a"), startRow(b, "b")] });
  assert.deepEqual(
    again.sent.map((sent) => [delivery(sent).id, delivery(sent).status]),
    [[1, "resumed"]],
  );
  assert.deepEqual(again.notices, ["Comrade #2 was not resumed: 1 background comrade is running."]);
});
