// Comrade in a real Pi session: Pi's own extension loader, tool pipeline, codemode, and message
// delivery, with an offline model as the caller and the stand-in as each comrade's Pi.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { load } from "../../test/pi.ts";
import { ai, script, scriptReturns, startSession, until, userTexts } from "../../test/session.ts";
import { standIn } from "./fixture.ts";

const { register } = await load<typeof import("../index.ts")>("../index.ts", import.meta.url);
const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
const { hostedUsage } = await load<typeof import("../background.ts")>(
  "../background.ts",
  import.meta.url,
);

/** Comrade, whose comrades the stand-in runs, each playing the scenario named when it starts. */
const comrade = (scenario: { name: string }) => (pi: ExtensionAPI) =>
  register(pi, () => ({ command: process.execPath, args: [standIn, scenario.name] }));

test("a codemode script reads a comrade's run as fields, and its failure too", async (t) => {
  const scenario = { name: "echo" };
  let api: ExtensionAPI | undefined;
  const { session, model } = await startSession(t, {
    codemode: true,
    factories: [
      comrade(scenario),
      (pi) => {
        api = pi;
      },
    ],
  });
  model.setResponses([
    script(
      `return await tools.comrade({ title: "Echo", task: "Say what reached you", wait: true });`,
    ),
    () => {
      scenario.name = "error";
      return script(
        `return await tools.comrade({ title: "Fail", task: "Fail at once", wait: true });`,
      );
    },
    script(
      `try { await tools.comrade({ title: "Bad", task: "x", model: "nowhere/none" }); return {}; }
       catch (error) { return { rejected: error.message }; }`,
    ),
    script("return await tools.comrades({ stop: [9] });"),
    script(`return { declaration: await api("comrade") };`),
    ai.fauxAssistantMessage("Done."),
  ]);
  await session.prompt("Run the comrades");
  const [finished, failed, refused, stop, described] = scriptReturns(session) as Record<
    string,
    unknown
  >[];

  assert.equal(finished.number, 1);
  assert.equal(finished.ending, "finished");
  assert.equal(JSON.parse(String(finished.answer)).task, "Say what reached you");
  assert.equal(finished.error, undefined);
  assert.equal(typeof finished.cost, "number");
  assert.equal(typeof finished.seconds, "number");
  // A failed run resolves, as Pi's codemode resolves any tool that returns its fields.
  assert.deepEqual(
    { ...failed, seconds: undefined },
    {
      number: 2,
      ending: "failed",
      answer: "",
      error: "529 overloaded",
      cost: 0.011,
      seconds: undefined,
    },
  );
  // A call Comrade refuses before any run rejects, with the refusal.
  assert.match(String(refused.rejected), /nowhere\/none/u);
  assert.deepEqual(stop, { stopped: [], missing: [9] });
  // What a script's author reads of what the call resolves to, through the lookup Pi points to.
  const declaration = String(described.declaration);
  assert.match(
    declaration,
    /\bending: "finished" \| "partial" \| "timed out" \| "failed" \| "stopped"(?:;| [/}])/u,
  );
  assert.match(declaration, /\bbackground: true(?:;| [/}])/u);
  assert.match(declaration, /\bsteered: true(?:;| [/}])/u);
  // The hints Pi reports to an extension that confirms calls before they run.
  const hints = (name: string) =>
    api?.getAllTools().find((tool) => tool.name === name)?.annotations;
  assert.deepEqual(hints("comrade"), {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(hints("comrades"), {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test("a comrade a codemode script started is continued with to: N from another script", async (t) => {
  const { session, model } = await startSession(t, {
    codemode: true,
    factories: [comrade({ name: "echo" })],
  });
  model.setResponses([
    script(
      `return await tools.comrade({ title: "Echo", task: "Say what reached you", wait: true });`,
    ),
    script(`return await tools.comrade({ title: "Echo", task: "And now this", to: 1 });`),
    ai.fauxAssistantMessage("Sent."),
    ai.fauxAssistantMessage("It answered."),
  ]);
  await session.prompt("Run a comrade, then continue it");
  const [first, second] = scriptReturns(session) as Record<string, unknown>[];
  assert.equal(first.number, 1);
  // The message hands the comrade over: its answer arrives as a message.
  assert.deepEqual(second, { number: 1, background: true });
  const answers = () =>
    session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "comrade" ? [entry.content] : [],
      );
  await until(() => answers().length === 1, "the answer");
  await session.waitForIdle();
  const [head, json] = String(answers()[0]).split("\n\n");
  assert.equal(head, "[comrade #1 finished] Echo");
  assert.deepEqual(JSON.parse(json).history, ["Say what reached you"]);
  // Pi saved the scripts' results, and no row of either call.
  const rows = session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.deepEqual(
    rows.map(
      (entry) => entry.type === "message" && "toolName" in entry.message && entry.message.toolName,
    ),
    ["codemode", "codemode"],
  );
});

test("a background comrade a codemode script started is resumed when its session opens again", async (t) => {
  const scenario = { name: "hang" };
  const first = await startSession(t, { codemode: true, factories: [comrade(scenario)] });
  first.model.setResponses([
    script(`return await tools.comrade({ title: "Survey", task: "Survey the parser" });`),
    ai.fauxAssistantMessage("It runs."),
  ]);
  await first.session.prompt("Start a comrade from a script");
  // Without wait, the script's call resolves at once, and the answer arrives as a message.
  assert.deepEqual(scriptReturns(first.session), [{ number: 1, background: true }]);
  const file = first.session.sessionManager.getSessionFile() ?? "";
  const conversation = join(file.replace(/\.jsonl$/u, ".comrades"), "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked", "the comrade starting");
  // Pi exits, and stops its comrade.
  await first.quit();

  scenario.name = "echo";
  const again = await startSession(t, {
    codemode: true,
    factories: [comrade(scenario)],
    reopen: first,
  });
  again.model.setResponses([ai.fauxAssistantMessage("It answered.")]);
  const ended = () =>
    again.session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "comrade"
          ? [(entry.details as { id: number; status: string }) ?? {}]
          : [],
      );
  await until(() => ended().length === 2, "the resume, then the answer");
  assert.deepEqual(
    ended().map(({ id, status }) => [id, status]),
    [
      [1, "resumed"],
      [1, "finished"],
    ],
  );
});

test("a background answer arrives after the caller settles, starts a turn, and arrives once", async (t) => {
  const { session, model, cwd } = await startSession(t, {
    factories: [comrade({ name: "gated" })],
  });
  const gate = join(cwd, "gate");
  const requests: Message[][] = [];
  const reply = (text: string) => (context: { messages: Message[] }) => {
    requests.push(context.messages);
    return ai.fauxAssistantMessage(text);
  };
  model.setResponses([
    ai.fauxAssistantMessage(ai.fauxToolCall("comrade", { title: "Wait for the gate", task: gate })),
    reply("It runs in the background."),
    reply("It answered."),
  ]);
  await session.prompt("Start a comrade");
  assert.equal(session.isStreaming, false);
  assert.equal(requests.length, 1);
  writeFileSync(gate, "");
  await until(() => requests.length === 2, "the answer starts a turn");
  await session.waitForIdle();
  const delivery = userTexts(requests[1]).at(-1) ?? "";
  assert.match(delivery, /^\[comrade #1 finished\] /u);
  assert.match(delivery, /Opened\./u);
  // Past the second the terminal waits before sending again an answer the session lacks.
  await sleep(1500);
  const deliveries = session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "comrade");
  assert.equal(deliveries.length, 1);
  // The session holds the answer, so its run record has gone.
  const file = session.sessionManager.getSessionFile() ?? "";
  assert.deepEqual(readdirSync(file.replace(/\.jsonl$/u, ".comrades")), ["comrade-1.jsonl"]);
});

test("a message the user sends while a comrade call waits reaches the agent at once", async (t) => {
  const { session, model, cwd } = await startSession(t, {
    factories: [comrade({ name: "gated" })],
  });
  const gate = join(cwd, "gate");
  const requests: Message[][] = [];
  const reply = (text: string) => (context: { messages: Message[] }) => {
    requests.push(context.messages);
    return ai.fauxAssistantMessage(text);
  };
  model.setResponses([
    ai.fauxAssistantMessage(
      ai.fauxToolCall("comrade", { title: "Wait for the gate", task: gate, wait: true }),
    ),
    reply("Looking at it."),
    reply("It answered."),
  ]);
  const turn = session.prompt("Run a comrade");
  const file = session.sessionManager.getSessionFile() ?? "";
  const conversation = join(file.replace(/\.jsonl$/u, ".comrades"), "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked", "the comrade starting");
  await session.steer("Stop and look at this");
  await turn;
  // The request after the call has the user's message, behind a result saying the comrade goes on.
  assert.equal(requests.length, 1);
  const [after] = requests;
  const result = after.findLast((message) => message.role === "toolResult");
  assert(result?.role === "toolResult");
  assert.match(
    result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    /^A message for you arrived, so comrade #1 goes on in the background\./u,
  );
  assert.equal(userTexts(after).at(-1), "Stop and look at this");
  // The comrade went on, and its answer starts a turn.
  writeFileSync(gate, "");
  await until(() => requests.length === 2, "the answer starts a turn");
  await session.waitForIdle();
  assert.match(userTexts(requests[1]).at(-1) ?? "", /^\[comrade #1 finished\] Wait for the gate/u);
});

test("aborting the caller's turn while a comrade call waits leaves the comrade running", async (t) => {
  const { session, model, cwd } = await startSession(t, {
    factories: [comrade({ name: "gated" })],
  });
  const gate = join(cwd, "gate");
  const requests: Message[][] = [];
  model.setResponses([
    ai.fauxAssistantMessage(
      ai.fauxToolCall("comrade", { title: "Wait for the gate", task: gate, wait: true }),
    ),
    (context) => {
      requests.push(context.messages);
      return ai.fauxAssistantMessage("It answered.");
    },
  ]);
  const turn = session.prompt("Run a comrade");
  const file = session.sessionManager.getSessionFile() ?? "";
  const conversation = join(file.replace(/\.jsonl$/u, ".comrades"), "comrade-1.jsonl");
  await until(() => runs.readRuns(conversation)[0]?.phase === "asked", "the comrade starting");
  const began = Date.now();
  await session.abort();
  await turn;
  assert(Date.now() - began < 2000, "the abort does not wait for the comrade");
  // Pi keeps what the call returned: the comrade goes on in the background.
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert(result?.role === "toolResult");
  assert.equal(result.isError, false);
  assert.match(
    result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    /^The call was interrupted, so comrade #1 goes on in the background\./u,
  );
  assert.equal((result.details as { background?: boolean }).background, true);
  assert.equal(runs.readRuns(conversation)[0]?.background, true);
  // The comrade went on, and its answer starts a turn.
  writeFileSync(gate, "");
  await until(() => requests.length === 1, "the answer starts a turn");
  await session.waitForIdle();
  assert.match(userTexts(requests[0]).at(-1) ?? "", /^\[comrade #1 finished\] Wait for the gate/u);
});

test("a background answer reaches a caller still at work, before its next model request", async (t) => {
  let gate = "";
  // A call that runs on until the comrade's answer has been sent, as a caller's work outlasts a
  // quick comrade: it opens the gate the comrade waits on, then waits for its saved answer.
  const work = (pi: ExtensionAPI) =>
    pi.registerTool({
      name: "work",
      label: "Work",
      description: "Some work that takes a while",
      parameters: { type: "object", properties: {} } as unknown as ToolDefinition["parameters"],
      async execute(_id, _params, _signal, _update, ctx) {
        writeFileSync(gate, "");
        const conversation = (ctx.sessionManager.getSessionFile() ?? "").replace(/\.jsonl$/u, "");
        const record = join(`${conversation}.comrades`, "comrade-1.runs.json");
        // Saved, then sent at once.
        await until(
          () => existsSync(record) && readFileSync(record, "utf8").includes('"answer"'),
          "the comrade's answer is sent",
        );
        return { content: [{ type: "text", text: "Worked." }], details: undefined };
      },
    });
  const { session, model, cwd } = await startSession(t, {
    factories: [comrade({ name: "gated" }), work],
  });
  gate = join(cwd, "gate");
  const requests: Message[][] = [];
  model.setResponses([
    ai.fauxAssistantMessage(ai.fauxToolCall("comrade", { title: "Wait for the gate", task: gate })),
    ai.fauxAssistantMessage(ai.fauxToolCall("work", {})),
    (context) => {
      requests.push(context.messages);
      return ai.fauxAssistantMessage("Done, with its answer.");
    },
  ]);
  await session.prompt("Start a comrade, then work");
  // The request after the work carries the answer, in the same run: no turn of its own later.
  assert.equal(requests.length, 1);
  const [after] = requests;
  assert.equal(after.at(-2)?.role, "toolResult");
  const delivery = userTexts(after).at(-1) ?? "";
  assert.match(delivery, /^\[comrade #1 finished\] /u);
  assert.match(delivery, /Opened\./u);
  assert.equal(model.state.callCount, 3);
});

/** Dollars to the tenth of a cent, as the stand-in's replies cost them: $0.011 each. */
const dollars = (cost: number) => Math.round(cost * 1000) / 1000;
/** What the session's stats count, as the footer and /session show it. */
const counted = (session: AgentSession) => dollars(session.getSessionStats().cost);
/** The usage entries of comrade runs in the session: each one's note and cost. */
const comradeUsage = (session: AgentSession) =>
  session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "usage" && entry.kind === "comrade"
        ? [[entry.note, dollars(entry.usage.cost.total)]]
        : [],
    );
/** The comrade messages the session holds: each one's comrade and status. */
const messages = (session: AgentSession) =>
  session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === "comrade"
        ? [(entry.details as { id: number; status: string; run?: string }) ?? {}]
        : [],
    );
/** What comrade #1's replies cost, as its conversation saved them. */
function spentIn(session: AgentSession): number {
  const file = (session.sessionManager.getSessionFile() ?? "").replace(/\.jsonl$/u, "");
  const lines = readFileSync(join(`${file}.comrades`, "comrade-1.jsonl"), "utf8").split("\n");
  let cost = 0;
  for (const line of lines.filter(Boolean)) {
    const { message } = JSON.parse(line) as {
      message?: { role?: string; usage?: { cost?: { total?: number } } };
    };
    if (message?.role === "assistant") {
      cost += message.usage?.cost?.total ?? 0;
    }
  }
  return dollars(cost);
}

test("a background run's cost joins the session's stats once, across /reload and a reopen", async (t) => {
  const first = await startSession(t, { factories: [comrade({ name: "gated" })] });
  const { session, model, cwd } = first;
  const gate = join(cwd, "gate");
  model.setResponses([
    ai.fauxAssistantMessage(
      ai.fauxToolCall("comrade", { title: "Wait for the gate", task: gate }, { id: "start" }),
    ),
    ai.fauxAssistantMessage("It runs in the background."),
    ai.fauxAssistantMessage("It answered."),
  ]);
  await session.prompt("Start a comrade");
  assert.equal(counted(session), 0, "the caller's own model costs nothing, and the run goes on");
  // Reloaded while it runs: the reloaded extension takes it over, and counts it as it ends.
  await session.reload();
  writeFileSync(gate, "");
  await until(() => messages(session).length === 1, "the answer");
  await session.waitForIdle();
  assert.deepEqual(comradeUsage(session), [["comrade #1 · run start", 0.011]]);
  assert.equal(counted(session), 0.011);
  assert.equal(counted(session), spentIn(session));
  await session.reload();
  assert.equal(counted(session), 0.011);

  // Opened again from its file: the same, once.
  await first.quit();
  const again = await startSession(t, { factories: [comrade({ name: "gated" })], reopen: first });
  assert.deepEqual(comradeUsage(again.session), [["comrade #1 · run start", 0.011]]);
  assert.equal(counted(again.session), 0.011);
});

test("a background run Pi exits during, and the run that resumes it, are each counted once", async (t) => {
  const scenario = { name: "hang" };
  const first = await startSession(t, { factories: [comrade(scenario)] });
  first.model.setResponses([
    ai.fauxAssistantMessage(
      ai.fauxToolCall("comrade", { title: "Survey", task: "Survey the parser" }, { id: "start" }),
    ),
    ai.fauxAssistantMessage("It runs."),
  ]);
  const before = hostedUsage().cost.total;
  await first.session.prompt("Start a comrade");
  await until(() => hostedUsage().cost.total - before > 0.01, "the comrade asking for its call");
  // Pi exits, and stops its comrade: what it used so far is counted as it stops.
  await first.quit();

  scenario.name = "echo";
  const again = await startSession(t, { factories: [comrade(scenario)], reopen: first });
  again.model.setResponses([ai.fauxAssistantMessage("It answered.")]);
  await until(() => messages(again.session).length === 2, "the resume, then the answer");
  await again.session.waitForIdle();
  const [resumed, answer] = messages(again.session);
  assert.deepEqual([resumed.status, answer.status], ["resumed", "finished"]);
  assert.deepEqual(comradeUsage(again.session), [
    ["comrade #1 · run start", 0.011],
    [`comrade #1 · run ${answer.run}`, 0.022],
  ]);
  // Every reply its conversation saved, both runs', and nothing twice.
  assert.equal(counted(again.session), spentIn(again.session));
  assert.equal(counted(again.session), 0.033);

  // Opened again, nothing is left to resume or to count.
  await again.quit();
  const third = await startSession(t, { factories: [comrade(scenario)], reopen: again });
  assert.equal(messages(third.session).length, 2);
  assert.equal(counted(third.session), 0.033);
});

test("a stopped background run is counted once, whether the agent or the user stops it", async (t) => {
  const { session, model } = await startSession(t, { factories: [comrade({ name: "hang" })] });
  model.setResponses([
    ai.fauxAssistantMessage([
      ai.fauxToolCall("comrade", { title: "First", task: "First" }, { id: "first" }),
      ai.fauxToolCall("comrade", { title: "Second", task: "Second" }, { id: "second" }),
    ]),
    ai.fauxAssistantMessage("They run."),
    ai.fauxAssistantMessage(ai.fauxToolCall("comrades", { stop: [1] })),
    ai.fauxAssistantMessage("Stopped."),
  ]);
  const before = hostedUsage().cost.total;
  await session.prompt("Start two comrades");
  await until(() => hostedUsage().cost.total - before > 0.02, "both asking for their calls");
  // The agent stops one: no message arrives for it, and what it used is counted.
  await session.prompt("Stop the first");
  assert.deepEqual(messages(session), []);
  assert.deepEqual(comradeUsage(session), [["comrade #1 · run first", 0.011]]);
  // The user stops the other: the agent is told, and it is counted too.
  await session.prompt("/comrades stop 2");
  await until(() => messages(session).length === 1, "the stop's message");
  assert.equal(messages(session)[0].status, "stopped");
  assert.deepEqual(comradeUsage(session), [
    ["comrade #1 · run first", 0.011],
    ["comrade #2 · run second", 0.011],
  ]);
  assert.equal(counted(session), 0.022);
});
