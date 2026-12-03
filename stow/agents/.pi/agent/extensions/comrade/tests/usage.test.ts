// What comrade runs cost the caller's session: each background run counted once as a usage entry,
// however it ends, and whatever sends its answer again or resumes it. A foreground run is counted
// by the usage its call's result carries, which Pi adds to the session's totals itself.
import assert from "node:assert/strict";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { fake, type Tool } from "../../test/fake-pi.ts";
import { load } from "../../test/pi.ts";
import { fixture } from "./fixture.ts";
import { conversationOf, cutMidCall, savedMessage, startRow, until } from "./interrupted.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
const { hostedUsage } = await load<typeof import("../background.ts")>(
  "../background.ts",
  import.meta.url,
);
const { billedIn, cleanUsage, createLedger, noteOf } = await load<typeof import("../usage.ts")>(
  "../usage.ts",
  import.meta.url,
);
type Delivery = import("../index.ts").Delivery;
type Details = import("../index.ts").Details;
type Sent = Parameters<ExtensionAPI["sendMessage"]>;
type Result = Awaited<ReturnType<Tool["execute"]>>;
type UsageEntry = SessionEntry & { type: "usage" };

const delivery = (sent: Sent) => sent[0].details as Delivery;
const text = (result: Result) => {
  const [first] = result.content;
  assert(first?.type === "text");
  return first.text;
};
/** Dollars to the tenth of a cent, as the stand-in's replies cost them: $0.011 each. */
const dollars = (cost: number) => Math.round(cost * 1000) / 1000;
/** The usage entries a session holds. */
const usages = (entries: SessionEntry[]) =>
  entries.filter((entry): entry is UsageEntry => entry.type === "usage");
/** Each usage entry's note and cost. */
const counted = (entries: SessionEntry[]) =>
  usages(entries).map((entry) => [entry.note, dollars(entry.usage.cost.total)]);
/** Resolves once this Pi's background runs have used more than `cost` since `before`. */
const used = (before: number, cost: number) =>
  until(() => hostedUsage().cost.total - before > cost);

test("a background run is counted once as its answer goes, and not again when it is sent again", async (t) => {
  const { call, delivered, sent, pi, ctx, entries } = fixture(t, "echo");
  const started = await call({ task: "✓" });
  const [message] = await delivered(1);
  // Counted before its answer was sent, under the model it asked for, with the cost its row shows.
  assert.deepEqual(
    usages(entries).map(({ kind, provider, model, note, usage }) => ({
      kind,
      provider,
      model,
      note,
      usage,
    })),
    [
      {
        kind: "comrade",
        provider: "anthropic",
        model: "claude-opus-5-5",
        note: "comrade #1 · run call",
        usage: delivery(message).usage,
      },
    ],
  );
  assert.equal(dollars(delivery(message).usage.cost.total), 0.022);

  // Sent again once the agent is idle, as an answer the session lacks is: not counted again.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await pi.event("agent_settled", { aborted: false }, ctx);
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  assert.equal(sent.length, 2);
  assert.deepEqual(counted(entries), [["comrade #1 · run call", 0.022]]);

  // Pi exited before the session held the answer: its next start sends it from its run record,
  // and counts nothing the session's file already holds.
  const again = fixture(t, "echo", { entries: [startRow(started), ...usages(entries)] });
  assert.equal(again.sent.length, 1);
  assert.deepEqual(counted(again.entries), [["comrade #1 · run call", 0.022]]);
  // Nor anything another branch holds: Pi counts every branch.
  const branch = fixture(t, "echo", {
    entries: [startRow(started), ...usages(entries)],
    branch: [startRow(started)],
  });
  assert.equal(branch.sent.length, 1);
  assert.equal(usages(branch.entries).length, 1);
  // A session whose file never got it, as when Pi exited before counting it, counts it then.
  const third = fixture(t, "echo", { entries: [startRow(started)] });
  assert.equal(third.sent.length, 1);
  assert.deepEqual(counted(third.entries), [["comrade #1 · run call", 0.022]]);
});

test("a foreground run's usage is on its call's result, and adds no usage entry", async (t) => {
  const { call, entries } = fixture(t, "echo");
  const result = await call({ task: "✓", wait: true });
  assert.equal(dollars(result.usage?.cost.total ?? 0), 0.022);
  assert.deepEqual(usages(entries), []);
});

test("a call that stops waiting carries no usage, and its comrade is counted whole once it ends", async (t) => {
  const { call, entries, updates, delivered } = fixture(t, "steer");
  const controller = new AbortController();
  const waiting = call({ task: "Read the long file", wait: true }, controller.signal);
  // Its first reply has reached the host while the call waits.
  await until(() => updates.some((update) => (update.details as Details).turns === 1));
  controller.abort();
  const result = await waiting;
  assert.match(text(result), /^The call was interrupted, so comrade #1 goes on in the background/u);
  assert.equal(result.usage, undefined);
  assert.deepEqual(usages(entries), [], "not while it runs");
  // A message lets it finish, with a second reply.
  await call({ task: "Finish now", to: 1 });
  await delivered(1);
  assert.deepEqual(counted(entries), [["comrade #1 · run call", 0.022]]);
});

test("a stopped run is counted once: stopped by the agent, with no message, or by the user", async (t) => {
  const { call, comrades, slash, entries, delivered, sent } = fixture(t, "hang");
  const before = hostedUsage().cost.total;
  await call({ task: "First" }, undefined, undefined, "a");
  await call({ task: "Second" }, undefined, undefined, "b");
  // Each has asked for the call it hangs in.
  await used(before, 0.02);
  await comrades({ stop: [1] });
  assert.equal(sent.length, 0);
  assert.deepEqual(counted(entries), [["comrade #1 · run a", 0.011]]);
  await slash("stop 2");
  const [stopped] = await delivered(1);
  assert.equal(delivery(stopped).status, "stopped");
  assert.deepEqual(counted(entries), [
    ["comrade #1 · run a", 0.011],
    ["comrade #2 · run b", 0.011],
  ]);
});

test("a run that failed before it reached a model adds nothing", async (t) => {
  const { call, entries, delivered } = fixture(t, "crash");
  await call({ task: "Survey the parser" });
  const [failed] = await delivered(1);
  assert.equal(delivery(failed).status, "failed");
  assert.deepEqual(usages(entries), []);
});

test("a run interrupted as its session is left is counted as it stops, and its resume counts its own", async (t) => {
  const first = fixture(t, "hang");
  const before = hostedUsage().cost.total;
  const started = await first.call({ task: "Survey the parser" });
  await used(before, 0.01);
  await first.pi.event("session_shutdown", { reason: "quit" }, first.ctx);
  assert.deepEqual(counted(first.entries), [["comrade #1 · run call", 0.011]]);

  // The session opens again from its file, which holds that entry.
  const again = fixture(t, "echo", {
    entries: [startRow(started), ...usages(first.entries)],
    home: first.cwd,
  });
  const [resumed, answer] = await again.delivered(2);
  assert.equal(delivery(answer).status, "finished");
  assert.deepEqual(counted(again.entries), [
    ["comrade #1 · run call", 0.011],
    [noteOf(1, delivery(resumed).run ?? ""), 0.022],
  ]);
});

test("a run its host never counted, as when Pi crashed, is counted from its conversation at the next start", async (t) => {
  const { started, session } = await cutMidCall(t);
  // This session's file holds no usage entry: the Pi that ran it exited before it could add one.
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  const [resumed] = await again.delivered(2);
  assert.deepEqual(counted(again.entries), [
    ["comrade #1 · run call", 0.011],
    [noteOf(1, delivery(resumed).run ?? ""), 0.022],
  ]);
  // Its record has gone, and a later start counts nothing more.
  assert.deepEqual(
    runs.readRuns(session).map((saved) => saved.run),
    [delivery(resumed).run],
  );
  const third = fixture(t, "echo", {
    entries: [startRow(started), savedMessage(resumed), ...usages(again.entries)],
  });
  await third.delivered(1);
  assert.equal(usages(third.entries).length, 2);
});

test("an interrupted run that is reported lost, or continued with to: N, is counted first", async (t) => {
  const lost = await cutMidCall(t);
  const old = Date.now() - 25 * 3_600_000;
  const file = runs.runsFile(lost.session);
  const record = JSON.parse(readFileSync(file, "utf8"));
  record[0].at = old;
  writeFileSync(file, JSON.stringify(record));
  utimesSync(lost.session, old / 1000, old / 1000);
  const reported = fixture(t, "echo", { entries: [startRow(lost.started)] });
  assert.equal(delivery(reported.sent[0]).status, "lost");
  assert.deepEqual(counted(reported.entries), [["comrade #1 · run call", 0.011]]);

  // Print mode resumes nothing, so the run is counted as a message continues its comrade.
  const cut = await cutMidCall(t);
  const printed = fixture(t, "echo", { entries: [startRow(cut.started)], mode: "print" });
  assert.equal(printed.sent.length, 0);
  assert.deepEqual(usages(printed.entries), []);
  const answer = await printed.call({ task: "Then the lexer", to: 1 });
  assert.equal(dollars(answer.usage?.cost.total ?? 0), 0.022, "the follow-up's own, on its result");
  assert.deepEqual(counted(printed.entries), [["comrade #1 · run call", 0.011]]);
  assert.deepEqual(runs.readRuns(conversationOf(cut.started)), []);
});

test("/comrades adds no second listing when only a usage entry follows the last one", async (t) => {
  const { call, slash, entries } = fixture(t, "hang");
  await call({ task: "first" });
  await slash("");
  const listing = entries.at(-1);
  assert.equal(listing?.type === "custom" && listing.customType, "comrades");
  entries.push(fake<SessionEntry>({ type: "usage", kind: "comrade", note: "comrade #9 · run x" }));
  await slash("");
  assert.equal(entries.at(-2), listing, "no listing added after it");
});

test("the ledger counts usage as numbers, once per run, and only while its session is open", () => {
  const appended: unknown[] = [];
  const entries: SessionEntry[] = [];
  const pi = fake<ExtensionAPI>({
    appendUsage: (record) => {
      appended.push(record);
      entries.push(fake<SessionEntry>({ type: "usage", ...record }));
    },
  });
  const ledger = createLedger(pi);
  const billed = { provider: "anthropic", model: "claude-opus-5-5" };
  const usage = {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
  };
  // Before a session starts, and once it has ended, nothing is counted.
  ledger.record(1, "a", usage, billed);
  ledger.open(() => entries);
  ledger.record(1, "a", usage, billed);
  ledger.record(1, "a", usage, billed);
  // A run that used nothing adds nothing.
  ledger.record(2, "b", cleanUsage(undefined), billed);
  ledger.close();
  ledger.record(3, "c", usage, billed);
  assert.deepEqual(appended, [{ kind: "comrade", ...billed, usage, note: "comrade #1 · run a" }]);
  // Saved usage out of shape counts what is a number, so Pi's totals stay numbers.
  assert.deepEqual(cleanUsage({ input: "12", output: 3, cost: { total: Number.NaN, input: 1 } }), {
    input: 0,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  // The model a saved delivery names, when it predates keeping the one asked for.
  assert.deepEqual(billedIn({ requested: billed, model: "x/y" }), billed);
  assert.deepEqual(billedIn({ model: "openrouter/google/gemini-4-argon" }), {
    provider: "openrouter",
    model: "google/gemini-4-argon",
  });
  assert.deepEqual(billedIn({}), { provider: "comrade", model: "unknown" });
});
