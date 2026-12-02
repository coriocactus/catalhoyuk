// Comrades a codemode script starts and stops. Pi saves the script's result in place of each call's
// row, so the session knows these comrades only from the entries Comrade adds itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Tool } from "../../test/fake-pi.ts";
import { load } from "../../test/pi.ts";
import { fixture } from "./fixture.ts";
import { conversationOf, until } from "./interrupted.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
type Result = Awaited<ReturnType<Tool["execute"]>>;
type Delivery = import("../index.ts").Delivery;
type Sent = Parameters<ExtensionAPI["sendMessage"]>;

const delivery = (sent: Sent | undefined) => sent?.[0].details as Delivery | undefined;

/** What reached the stand-in's echo: the message, and the conversation before it. */
const echoed = (result: Result) => {
  const [first] = result.content;
  assert(first?.type === "text");
  const text = first.text.replace(/\n\n\[comrade #\d+: [^\n]*\]$/u, "");
  return JSON.parse(text) as { task: string; history: string[] };
};

/**
 * A script's result as Pi saves it: the script's own, under its tool call. It names the calls
 * the script made, under ids of their own, and keeps none of their details.
 */
const scriptResult = (script: string, calls: string[]) =>
  ({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "codemode",
      toolCallId: script,
      content: [{ type: "text", text: "Script completed" }],
      details: {
        calls: calls.map((name, i) => ({ id: `${script}/${i + 1}`, name, status: "ok" })),
      },
    },
  }) as unknown as SessionEntry;

test("a background comrade from a script is listed, resumed after Pi exits, and continued", async (t) => {
  const first = fixture(t, "hang");
  const started = await first.call(
    { task: "Survey the parser", background: true },
    undefined,
    undefined,
    "script/1",
  );
  first.entries.push(scriptResult("script", ["comrade"]));
  const { running } = (await first.comrades({})).structuredContent as {
    running: { number: number }[];
  };
  assert.deepEqual(
    running.map((run) => run.number),
    [1],
  );
  const session = conversationOf(started);
  await until(() => runs.readRuns(session)[0]?.phase === "asked");
  // Pi exits: it stops its comrade, whose Pi records the call it cut off.
  await first.pi.event("session_shutdown", { reason: "quit" }, first.ctx);

  // Pi opens the session again, with nothing in memory: what the session saved is all it has.
  const again = fixture(t, "echo", { entries: [...first.entries], home: first.cwd });
  assert.deepEqual(again.notices, []);
  assert.equal(delivery(again.sent[0])?.status, "resumed");
  assert.equal(delivery(again.sent[0])?.id, 1);
  const [, answered] = await again.delivered(2);
  assert.equal(delivery(answered)?.status, "finished");
  assert.equal(delivery(answered)?.run, delivery(again.sent[0])?.run);

  // Once it has answered, a later script continues its conversation.
  const followUp = await again.followUp({ task: "Now the lexer", to: 1 }, "s/1");
  assert.deepEqual(followUp.started.structuredContent, { number: 1, background: true });
  assert.equal(echoed(followUp.result).task, "Now the lexer");
  assert.equal(echoed(followUp.result).history[0], "Survey the parser");
});

test("a foreground comrade from a script is continued with to: N", async (t) => {
  const { call, followUp, entries } = fixture(t, "echo");
  await call({ task: "Read the parser" }, undefined, undefined, "script/1");
  entries.push(scriptResult("script", ["comrade"]));
  const next = await followUp({ task: "Now the lexer", to: 1 }, "next/1");
  assert.deepEqual(echoed(next.result).history, ["Read the parser"]);
});

test("a comrade a script stopped is not resumed after Pi exits", async (t) => {
  const first = fixture(t, "hang");
  const started = await first.call(
    { task: "Survey the parser", background: true },
    undefined,
    undefined,
    "script/1",
  );
  await until(() => runs.readRuns(conversationOf(started))[0]?.phase === "asked");
  await first.comrades({ stop: [1] });
  first.entries.push(scriptResult("script", ["comrade", "comrades"]));
  await first.pi.event("session_shutdown", { reason: "quit" }, first.ctx);

  const again = fixture(t, "echo", { entries: [...first.entries], home: first.cwd });
  assert.deepEqual(again.sent, []);
  assert.deepEqual(again.notices, []);
});
