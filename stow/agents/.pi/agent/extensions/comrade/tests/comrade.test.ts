// Comrade on a fake Pi, its comrades run by the stand-in: calls, runs, rows, and deliveries.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { paint } from "../../shared/colours.ts";
import { CONTENT_START } from "../../shared/selection.ts";
import { fake, fakePi, rethrow, type Tool } from "../../test/fake-pi.ts";
import { load, themes, tui } from "../../test/pi.ts";
import { fixture, holdOpen, models, render, standIn, toolNames } from "./fixture.ts";

const {
  default: install,
  currentPi,
  watchHost,
} = await load<typeof import("../index.ts")>("../index.ts", import.meta.url);
const resume = await load<typeof import("../resume.ts")>("../resume.ts", import.meta.url);
const { interruption, interruptionNote, finished } = resume;
const { isConversationMessage, lean, steering } = await load<typeof import("../run.ts")>(
  "../run.ts",
  import.meta.url,
);
const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
type Details = import("../index.ts").Details;
type ScriptValue = import("../answer.ts").ScriptValue;
type Delivery = import("../index.ts").Delivery;
type Sent = Parameters<ExtensionAPI["sendMessage"]>;
type Result = Awaited<ReturnType<Tool["execute"]>>;
type RenderContext = Parameters<NonNullable<Tool["renderResult"]>>[3];

/** A background comrade's start, as the session records it. */
const started = (id: number, task: string) => ({
  type: "message",
  message: { role: "toolResult", toolName: "comrade", details: { id, task } },
});

const body = (sent: Sent) => {
  const [message] = sent;
  assert(typeof message.content === "string");
  return message.content;
};
const delivery = (sent: Sent) => sent[0].details as Delivery;

const text = (result: Result) => {
  const [first] = result.content;
  assert(first?.type === "text");
  return first.text;
};
const details = (result: Result) => result.details as Details;
/** What a codemode script's call resolves to in place of the text. */
const fields = (result: Result) => result.structuredContent as ScriptValue;
/** The run line that ends the result of every comrade that ran. */
const RUN = /\n\n\[comrade #\d+: [^\n]*\]$/u;
/** A result's text without its run line. */
const answer = (result: Result) => text(result).replace(RUN, "");

test("comrade sends the task verbatim as its prompt and the run settings as Pi flags", async (t) => {
  const { call, cwd, updates } = fixture(t, "echo");
  const task = `@notes.md -- $(rm -rf ~) "double" 'single' ✓ é\n  second line`;
  const result = await call({ task, wait: true });
  assert.equal(result.isError, undefined);
  const echoed = JSON.parse(answer(result));
  assert.equal(echoed.task, task);
  assert.deepEqual(echoed.args, [
    "--mode",
    "rpc",
    "--session",
    join(cwd, "parent.comrades", "comrade-1.jsonl"),
    "--provider",
    "anthropic",
    "--model",
    "claude-opus-5-5",
    "--thinking",
    "xhigh",
    "--tools",
    "read,grep,find,ls",
    "--approve",
  ]);
  assert.equal(echoed.cwd, cwd);
  // The parent's pid, which the comrade watches.
  assert.equal(echoed.nested, String(process.pid));

  assert.deepEqual(details(result).work, {
    tallies: [{ kind: "read", calls: 1, failed: 0, files: 1, added: 0, removed: 0 }],
    rows: [],
    omitted: 0,
  });
  assert.equal(details(result).turns, 2);
  assert.deepEqual(result.usage, {
    input: 200,
    output: 20,
    cacheRead: 100,
    cacheWrite: 0,
    totalTokens: 320,
    cost: { input: 0.02, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.022 },
  });
  assert.deepEqual(
    updates.map((update) => [details(update).calls, details(update).turns]),
    // Shown before the comrade starts, once its Pi has started, when its run starts, once Pi
    // has saved its prompt, on each turn, and on each call's start, end and result.
    [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 2],
    ],
  );
});

test("explicit settings override the caller's; an empty tool list means no tools", async (t) => {
  const { call } = fixture(t, "echo", { trusted: false });
  const result = await call({
    task: "✓",
    model: "anthropic/claude-fable-5-1",
    thinking: "low",
    tools: [],
    wait: true,
  });
  const { args } = JSON.parse(answer(result));
  assert.deepEqual(args.slice(4), [
    "--provider",
    "anthropic",
    "--model",
    "claude-fable-5-1",
    "--thinking",
    "low",
    "--no-tools",
    "--no-approve",
  ]);
});

test("invalid requests are rejected before anything starts", async (t) => {
  // Starting anything would report this missing command instead of rejecting.
  const { call } = fixture(t, "echo", { command: "/nonexistent/pi" });
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ task: " \n ", title: "Blank" }, /needs a task/u],
    [{ task: "x", tools: ["read", "comrade"] }, /cannot start comrades/u],
    [{ task: "x", tools: ["comrades"] }, /cannot start comrades/u],
    [
      { task: "x", tools: ["rgrep"] },
      /Unknown tool "rgrep" for comrade\. Active: read, bash, edit, write, grep, find, ls, codemode\./u,
    ],
    [{ task: "x", tools: ["zz*"] }, /Unknown tool "zz\*"/u],
    [{ task: "x", tools: ["-bash"] }, /Unknown tool "-bash"/u],
    [{ task: "x", tools: ["read,bash"] }, /Unknown tool "read,bash"/u],
  ];
  for (const [params, error] of cases) {
    await assert.rejects(call(params), error);
  }
});

test("a long answer is truncated and saved in full beside the comrade's conversation", async (t) => {
  const { call, followUp, cwd, remember } = fixture(t, "long");
  const result = await call({ task: "x", wait: true });
  const file = details(result).answer;
  assert.equal(file, join(cwd, "parent.comrades", "comrade-1.answer.md"));
  assert.match(text(result), /^line 1\n/u);
  assert.match(
    answer(result),
    /\[Answer truncated: 2000 of 3000 lines .*Full answer: .*comrade-1\.answer\.md\]$/u,
  );
  assert.equal(readFileSync(file, "utf8").split("\n").length, 3000);
  // A script reads the whole answer, and where it is saved.
  const value = fields(result);
  assert("ending" in value);
  assert.equal(value.ending, "finished");
  assert.equal(value.answer, readFileSync(file, "utf8"));
  assert.equal(value.file, file);
  // A later run of the same comrade keeps the earlier answer.
  remember(result);
  const again = await followUp({ task: "x", to: 1 });
  assert.equal(details(again.result).answer, join(cwd, "parent.comrades", "comrade-1.answer.2.md"));
});

test("failures are errors that say why", async (t) => {
  const outcomes: [string, RegExp, { command?: string }?][] = [
    ["error", /^Comrade failed: 529 overloaded$/u],
    ["crash", /^pi exited with code 1\nError: Model .* not found$/u],
    ["silent", /^Comrade finished without an answer\.$/u],
    // Pi refuses the prompt before any run, as without credentials.
    ["rejected", /^Comrade failed: No API key found for anthropic$/u],
    // An extension command took the prompt: nothing ran.
    ["handled", /^Comrade finished without an answer\.$/u],
    ["echo", /^Could not start pi: .*ENOENT/u, { command: "/nonexistent/pi" }],
  ];
  for (const [scenario, message, options] of outcomes) {
    const result = await fixture(t, scenario, options).call({ task: "✓", wait: true });
    assert.equal(result.isError, true, scenario);
    assert.match(answer(result), message, scenario);
    // A script reads the same failure as fields, rather than a rejection.
    const value = fields(result);
    assert("ending" in value);
    assert.equal(value.ending, "failed", scenario);
    assert.equal(value.error, answer(result).replace(/^Comrade failed: /u, ""), scenario);
  }
});

test("aborting stops the comrade process where it could not go on without its call", async (t) => {
  const { call } = fixture(t, "hang", { mode: "print" });
  const controller = new AbortController();
  const started = Date.now();
  const result = await call({ task: "x", wait: true }, controller.signal, () => controller.abort());
  assert.equal(result.isError, true);
  assert.equal(text(result), "Comrade #1 stopped.");
  assert.deepEqual(
    { ...fields(result), seconds: 0 },
    {
      number: 1,
      ending: "stopped",
      answer: "",
      cost: 0,
      seconds: 0,
    },
  );
  assert(Date.now() - started < 4000, "stopped by SIGTERM, not the SIGKILL fallback");
  // An already-aborted signal starts nothing.
  const again = await call({ task: "x", wait: true }, controller.signal);
  assert.equal(text(again), "Comrade #2 stopped.");
});

test("comrades do not offer comrade", () => {
  process.env.PI_COMRADE = "1";
  try {
    const pi = fakePi();
    install(pi.api);
    assert.equal(pi.tools.size, 0);
  } finally {
    delete process.env.PI_COMRADE;
  }
});

test("a comrade's calls are summarised like mirage's groups, with the ones worth naming", async (t) => {
  const { call } = fixture(t, "busy");
  const work = details(await call({ task: "✓", wait: true })).work;
  assert.deepEqual(work?.tallies, [
    { kind: "read", calls: 4, failed: 1, files: 3, added: 0, removed: 0 },
    { kind: "search", calls: 1, failed: 0, files: 0, added: 0, removed: 0 },
    { kind: "edit", calls: 1, failed: 0, files: 1, added: 2, removed: 1 },
    { kind: "write", calls: 1, failed: 0, files: 1, added: 2, removed: 0 },
    { kind: "command", calls: 4, failed: 2, files: 0, added: 0, removed: 0 },
  ]);
  assert.deepEqual(
    work?.rows.map((row) => [row.status, row.label, row.error ?? row.times ?? row.added]),
    [
      ["error", "$ false", "exit code 1"],
      ["error", "Read /tmp/d.ts", "ENOENT: no such file or directory"],
      ["cancelled", "$ sleep 9", undefined],
      ["success", "Edited /tmp/a.ts", 2],
      ["success", "Wrote /tmp/c.md", 2],
      ["success", "$ npm test …", 2],
    ],
  );
  assert.equal(work?.current, undefined, "a finished comrade has no current call");
});

test("one line at rest, three while running, and its work behind Ctrl+O or a click", async (t) => {
  // A frozen clock holds the spinner on its first frame.
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { tool, call, updates, ctx } = fixture(t, "busy");
  // Pi works while the call streams in and runs.
  ctx.isIdle = () => false;
  const args = {
    title: "Review the diff",
    task: `Review the diff in ${homedir()}/notes\nwith care`,
    wait: true,
  };
  const state = {};
  let redraws = 0;
  const context = (isPartial: boolean, expanded = false, isError = false) =>
    fake<RenderContext>({
      args,
      state,
      toolCallId: "call",
      isPartial,
      expanded,
      isError,
      argsComplete: true,
      executionStarted: true,
      durationMs: isPartial ? undefined : 754_000,
      outputPad: 0,
      invalidate: () => redraws++,
    });
  const component = (value: Result, isPartial: boolean, expanded = false, isError = false) =>
    tool.renderResult?.(
      value,
      { expanded, isPartial },
      themes.theme,
      context(isPartial, expanded, isError),
    );
  const call_ = () => render(tool.renderCall?.(args, themes.theme, context(true)));
  const result_ = (value: Result, isPartial: boolean, expanded = false, isError = false) =>
    render(component(value, isPartial, expanded, isError));

  // Before any result, the call slot is the header, named by its title.
  assert.equal(call_(), "⠋ Comrade  Review the diff");
  // Drawn as Pi draws it while the comrade works: when the edit is under way.
  let running: string[] = [];
  const result = await call(args, undefined, () => {
    const update = updates.at(-1);
    if (update && details(update).work?.current === "Editing /tmp/a.ts" && !running.length) {
      running = [result_(lasted(update), true), result_(lasted(update), true, true)];
    }
  });
  // Running: the call it runs, and with nothing said in this turn, its tokens so far.
  assert.equal(
    running[0],
    ["⠋ Comrade #1  Review the diff  $0.01 · 0s ▸", "  ⠋ Editing /tmp/a.ts", "  ↑150 ↓10"].join(
      "\n",
    ),
  );
  // Expanded, its task and then its calls, which Pi started together, as they stand.
  assert.equal(
    running[1],
    [
      "⠋ Comrade #1  Review the diff  $0.01 · 0s ▾",
      "",
      `  │ Review the diff in ${homedir()}/notes`,
      "  │ with care",
      "",
      "  ✓ Read /tmp/a.ts",
      "  ✓ Read /tmp/b.ts",
      "  ✓ Read /tmp/a.ts",
      '  ✓ Searched "TODO" in /tmp',
      "  ⠋ Editing /tmp/a.ts",
      "  ⠋ Writing /tmp/c.md",
      "  ⠋ npm test …",
      "  ⠋ npm test …",
      "  ⠋ false",
      "  ⠋ Reading /tmp/d.ts",
      "  ⠋ sleep 9",
    ].join("\n"),
  );
  // From then on the result slot owns the header, and the call slot is redrawn empty.
  await Promise.resolve();
  assert.equal(redraws, 1);
  assert.equal(call_(), "");

  assert.equal(result_(result, false), "✓ Comrade #1  Review the diff  $0.02 · 12m 34s ▸");
  // Ended: its task, what it did in order, and its answer. The call Pi never finished is
  // cancelled.
  assert.equal(
    result_(result, false, true),
    [
      "✓ Comrade #1  Review the diff  $0.02 · 12m 34s ▾",
      "",
      `  │ Review the diff in ${homedir()}/notes`,
      "  │ with care",
      "",
      "  ✓ Read /tmp/a.ts",
      "  ✓ Read /tmp/b.ts",
      "  ✓ Read /tmp/a.ts",
      '  ✓ Searched "TODO" in /tmp',
      "  ✓ Edited /tmp/a.ts +2 −1",
      "  ✓ Wrote /tmp/c.md +2",
      "  $ npm test …",
      "  $ npm test …",
      "  $ false  exit code 1",
      "  ✗ Read /tmp/d.ts  ENOENT: no such file or directory",
      "  $ sleep 9",
      "",
      "  Done.",
    ].join("\n"),
  );

  // Its header is Pi's to open and close, as any tool row's: the row leaves the click to Pi.
  const row = component(result, false);
  assert(row?.handleMouse);
  // Pi draws a row before it can be clicked.
  row.render(120);
  assert.equal(row.handleMouse({ type: "click", button: "left", x: 3, y: 0 } as never), undefined);

  const stopped = {
    content: [{ type: "text" as const, text: "Comrade stopped." }],
    details: { ...details(result), stopped: true },
  };
  assert.equal(
    result_(stopped, false, false, true),
    "✗ Comrade #1  Review the diff  stopped · $0.02 · 12m 34s ▸",
  );

  const rejected = {
    content: [{ type: "text" as const, text: "comrade needs a task.\nPass one." }],
    details: {},
  };
  // Why, once opened: the header says it failed.
  assert.equal(result_(rejected, false), "✗ Comrade  Review the diff  failed ▸");
  assert.match(result_(rejected, false, true), /comrade needs a task\.\n {2}Pass one\.\n/u);
});

test("a call Pi never finished, in a session opened again, is still", (t) => {
  const { tool } = fixture(t, "echo");
  const args = { title: "Review the diff", task: "Review it" };
  const drawn = render(
    tool.renderCall?.(
      args,
      themes.theme,
      fake<RenderContext>({
        args,
        state: {},
        toolCallId: "orphan",
        // As Pi rebuilds it: as if its task still streamed in.
        argsComplete: false,
        executionStarted: false,
        invalidate() {},
      }),
    ),
  );
  assert.equal(drawn, "… Comrade  Review the diff");
});

test("a row without a title is named by its task's first line, dim", async (t) => {
  const { tool, call } = fixture(t, "echo");
  // A blank title, or a row saved before titles: nothing refuses it.
  const args = { task: "Two files are attached.\nRead them.", title: " ", wait: true };
  const result = await call(args);
  assert.equal(details(result).title, undefined);
  assert.match(
    render(
      tool.renderResult?.(
        result,
        { expanded: false, isPartial: false },
        themes.theme,
        fake<RenderContext>({
          args,
          state: {},
          isPartial: false,
          expanded: false,
          durationMs: 1000,
          invalidate() {},
        }),
      ),
    ),
    /^✓ Comrade #1 {2}Two files are attached\. {2}\$0\.02 · 1\.0s ▸$/u,
  );
});

test("the header keeps how it went in view by cutting the title, narrow by dropping the cost", async (t) => {
  const { tool, call } = fixture(t, "echo");
  const args = { task: "✓ ".repeat(80) };
  const result = await call({ ...args, model: "anthropic/claude-fable-5-1", wait: true });
  const line = tool.renderResult?.(
    result,
    { expanded: false, isPartial: false },
    themes.theme,
    fake<RenderContext>({
      args,
      state: {},
      isPartial: false,
      expanded: false,
      isError: false,
      durationMs: 1500,
      invalidate() {},
    }),
  );
  const header = (width: number) => {
    line?.invalidate();
    const [raw] = line?.render(width) ?? [];
    // A full reset would clear any colour behind the row from the cut onwards.
    assert(!raw.includes("\x1b[0m"), JSON.stringify(raw));
    const plain = tui.stripTerminalSequences(raw);
    assert(tui.visibleWidth(plain) <= width, plain);
    return plain;
  };
  // Wide, the model the caller did not use is named after the title, which a row keeps short.
  assert.match(
    header(120),
    /^✓ Comrade #1 {2}(?:✓ ){29}✓… {2}claude-fable-5-1 {2}\$0\.02 · 1\.5s ▸$/u,
  );
  // Narrower, the title gives way, then the model, then the cost.
  assert.match(header(70), /✓… {2}\$0\.02 · 1\.5s ▸$/u);
  assert.equal(tui.visibleWidth(header(70)), 70);
  assert.match(header(40), /✓… {2}1\.5s ▸$/u);
});

test("comrade takes wait, and no background parameter", (t) => {
  const { tool } = fixture(t, "echo");
  const { properties } = tool.parameters as { properties: Record<string, { type?: string }> };
  assert.equal(properties.wait?.type, "boolean");
  assert.equal(properties.background, undefined, "no background parameter, nor an alias");
});

test("a background comrade returns at once, then its answer arrives and wakes the agent", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { tool, call, delivered, renderers, entries } = fixture(t, "echo");
  // Without wait, a call hands its comrade off.
  const args = { task: "✓ survey the parser\nin detail" };
  const result = await call(args);
  assert.equal(
    text(result),
    "Comrade #1 started in the background. Its answer will arrive as a [comrade #1 …] message, between your tool calls while you work or in a new turn if you have finished, so there is no need to check on it. Stop it with the comrades tool if you no longer need it.",
  );
  assert.equal(details(result).id, 1);
  assert.deepEqual(fields(result), { number: 1, background: true });
  const startRow = () =>
    tool.renderResult?.(
      result,
      { expanded: false, isPartial: false },
      themes.theme,
      fake<RenderContext>({
        args,
        state: {},
        toolCallId: "call",
        isPartial: false,
        expanded: false,
        isError: false,
        durationMs: 3,
        invalidate() {},
      }),
    );
  // Its start row is one line, spinning while the comrade runs: the widget shows its progress.
  // Its clock ticks while its run goes on.
  assert.equal(render(startRow()), "⠋ Comrade #1  ✓ survey the parser  background · 0s ▸");

  const [message] = await delivered(1);
  // Then it is history, dim, and once the session holds the answer, says how it went.
  assert.equal(render(startRow()), "↗ Comrade #1  ✓ survey the parser  background ▸");
  entries.push(
    fake<SessionEntry>({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "comrade",
        toolCallId: "call",
        details: result.details,
      },
    } as never),
    saved(message),
  );
  assert.equal(render(startRow()), "↗ Comrade #1  ✓ survey the parser  background · finished ▸");
  assert.deepEqual(message[1], { deliverAs: "steer", triggerTurn: true });
  assert.equal(message[0].customType, "comrade");
  assert.match(body(message), /^\[comrade #1 finished\] ✓ survey the parser\n\n\{"args"/u);
  assert.equal(delivery(message).status, "finished");
  assert.equal(delivery(message).turns, 2);

  const renderer = renderers.get("comrade");
  assert(renderer);
  const shown = (expanded: boolean) =>
    render(
      renderer(
        { ...message[0], role: "custom", display: true, timestamp: 0, details: delivery(message) },
        { expanded, outputPad: 0, keyHint: () => "", keyText: () => "" },
        themes.theme,
      ),
    ).trim();
  assert.match(shown(false), /^✓ Comrade #1 {2}✓ survey the parser {2}\$0\.02 · \d+\.\ds ▸$/u);
  assert.match(
    shown(true),
    /^✓ Comrade #1 .* ▾\n\n {2}│ ✓ survey the parser\n\n {2}✓ Read \/tmp\/notes\.md\n\n {2}\{"args".*\}$/su,
  );
});

const SPIN = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const noHints = { keyHint: () => "", keyText: () => "" };
const click = (component: { handleMouse?: (event: never) => unknown } | undefined, y: number) =>
  component?.handleMouse?.({
    type: "click",
    button: "left",
    x: 3,
    y,
    width: 120,
    height: 99,
  } as never);

test("/comrades puts background comrades at the end of the thread, live, then as history", async (t) => {
  const { call, slash, delivered, notices, entries, entryRenderers, pi, ctx } = fixture(t, "hang");
  const first = await call({ task: "first" }, undefined, undefined, "call-1");
  await call({ task: "second" }, undefined, undefined, "call-2");
  const said = notices.length;
  await slash("");
  assert.equal(notices.length, said, "nothing is said: the rows show it");
  // An entry Pi draws and saves, which it never sends to the model.
  const entry = entries.at(-1);
  assert(entry?.type === "custom" && entry.customType === "comrades");
  const renderer = entryRenderers.get("comrades");
  assert(renderer);
  const listing = renderer(entry, { expanded: false, ...noHints }, themes.theme);
  assert.match(
    render(listing),
    new RegExp(
      `^ ${SPIN} Comrade #1  first  background · \\d+s ▸\n ${SPIN} Comrade #2  second  background · \\d+s ▸$`,
      "u",
    ),
  );
  // A click expands one row; a blank line keeps its work from the next header.
  click(listing, 0);
  const open = render(listing).split("\n");
  assert.match(open[0], /Comrade #1 .*▾$/u);
  assert(open.includes("   │ first"), "its task, behind a bar");
  assert.equal(open.at(-2), "");
  assert.match(open.at(-1) ?? "", /Comrade #2 .*▸$/u);
  click(listing, 0);

  // Stopped, its row says so once the session holds the stop, as its start row does.
  await slash("stop 1");
  const [stop] = await delivered(1);
  assert.match(render(listing), /^ ↗ Comrade #1 {2}first {2}background ▸\n/u);
  entries.push(startRow(first, "call-1"), saved(stop));
  pi.emit("message_end", { message: { role: "custom", customType: "comrade" } }, ctx);
  await new Promise((wake) => setTimeout(wake, 20));
  assert.match(render(listing), /^ ↗ Comrade #1 {2}first {2}background · stopped ▸\n/u);
  // Drawn again from the session, as after /reload: the same history, and the live row.
  assert.match(
    render(renderer(entry, { expanded: false, ...noHints }, themes.theme)),
    new RegExp(`^ ↗ Comrade #1  first  background · stopped ▸\n ${SPIN} Comrade #2  second`, "u"),
  );
  // An entry not in the shape a listing saves draws nothing.
  const broken = { ...entry, data: { listed: [{ details: { id: 1 } }] } };
  assert.equal(renderer(broken, { expanded: false, ...noHints }, themes.theme), undefined);

  await slash("stop all");
  await delivered(2);
  await slash("");
  assert.equal(notices.at(-1), "No background comrades running.");
  await slash("stop 9");
  assert.equal(notices.at(-1), "No background comrade #9 running.");
  await slash("stop #9");
  assert.equal(notices.at(-1), "No background comrade #9 running.");
  await slash("stop all");
  assert.equal(notices.at(-1), "No background comrades running.");
  await slash("pause");
  assert.equal(notices.at(-1), "Usage: /comrades [stop <n|all>]");
});

test("only the newest listing follows its runs; an older one is a line of how they stood", async (t) => {
  const { call, slash, entries, entryRenderers, comrades, delivered, pi } = fixture(t, "hang");
  const first = await call({ task: "first" }, undefined, undefined, "call-1");
  await call({ task: "second" }, undefined, undefined, "call-2");
  const renderer = entryRenderers.get("comrades");
  const list = pi.tools.get("comrades");
  assert(renderer && list?.renderResult);
  const draw = (entry: SessionEntry | undefined) => {
    assert(entry?.type === "custom");
    return renderer(entry, { expanded: false, ...noHints }, themes.theme);
  };
  await slash("");
  const older = entries.at(-1);
  // At once again: the listing is already the last thing in the thread, so nothing is added.
  await slash("");
  assert.equal(entries.at(-1), older);
  const shown = draw(older);
  assert.match(
    render(shown),
    new RegExp(`^ ${SPIN} Comrade #1  first  background · \\d+s ▸\n ${SPIN} Comrade #2`, "u"),
  );

  // The agent lists them: its listing is the newest, and follows them.
  const listed = await comrades({});
  const agentRow = () =>
    render(
      list.renderResult?.(
        listed,
        { expanded: false, isPartial: false },
        themes.theme,
        fake<RenderContext>({
          args: {},
          state: {},
          toolCallId: "list",
          isPartial: false,
          expanded: false,
          isError: false,
          outputPad: 0,
          invalidate() {},
        }),
      ),
    );
  assert.match(agentRow(), new RegExp(`^${SPIN} Comrade #1  first  background · \\d+s ▸\n`, "u"));
  // The older listing is one line now: each run's number and what it was doing, then their cost.
  assert.match(render(shown), /^ · Comrades #1, #2 {2}#1 .+ · #2 .+ · \$\S+ {2}▸$/u);
  // Expanded, its rows as they stood when it was made, with their clock then, still.
  click(shown, 0);
  const stood = render(shown).split("\n");
  assert.equal(stood.length, 3);
  assert.match(stood[1], /^ {3}· Comrade #1 {2}first {2}background(?: · \$\S+)? · \d+\.\ds ▸$/u);
  assert.match(stood[2], /^ {3}· Comrade #2 {2}second {2}background/u);
  // Drawn afresh, as after /reload, it is still the older one.
  assert.match(render(draw(older)), /^ · Comrades #1, #2 /u);

  // After anything else in the thread, /comrades adds a listing, which takes over from the agent's.
  entries.push(startRow(first, "call-1"));
  await slash("");
  assert.notEqual(entries.at(-1), older);
  assert.match(render(draw(entries.at(-1))), new RegExp(`^ ${SPIN} Comrade #1  first`, "u"));
  assert.match(agentRow(), /^· Comrades #1, #2 /u);

  await slash("stop all");
  await delivered(2);
});

test("/comrades lists background comrades as text outside the terminal", async (t) => {
  holdOpen(t);
  const { call, slash, notices, entries } = fixture(t, "hang", { mode: "rpc" });
  await call({ task: "first" });
  await call({ task: "second" });
  const before = entries.length;
  await slash("");
  assert.equal(entries.length, before, "no transcript to put rows in");
  assert.match(
    notices.at(-1) ?? "",
    /^#1 · first · .*\n#2 · second · .*\n2 running · \$0\.00 so far$/u,
  );
});

test("an agent's comrades call reads text; its row shows the runs as their start rows do", async (t) => {
  const { call, comrades, pi, entries } = fixture(t, "hang");
  const first = await call({ task: "first" });
  const list = pi.tools.get("comrades");
  assert(list?.renderCall && list.renderResult);
  assert.equal(list.renderShell, "self");
  const context = (toolCallId: string, args: object) =>
    fake<RenderContext>({
      args,
      state: {},
      toolCallId,
      isPartial: false,
      expanded: false,
      isError: false,
      outputPad: 0,
      invalidate() {},
    });
  const row = (result: Result, toolCallId: string, args: object = {}) =>
    render(
      list.renderResult?.(
        result,
        { expanded: false, isPartial: false },
        themes.theme,
        context(toolCallId, args),
      ),
    );
  // The model reads what it always read; the row is drawn from details, which it never reads.
  const listed = await comrades({});
  assert.match(text(listed), /^#1 · first · anthropic\/claude-opus-5-5:xhigh · turn \d+ · /u);
  assert.match(
    row(listed, "list"),
    new RegExp(`^${SPIN} Comrade #1  first  background · \\d+s ▸$`, "u"),
  );

  // Stopping: what it stops while it waits, then each as its start row says it ended.
  assert.equal(
    render(list.renderCall({ stop: [1, 5] }, themes.theme, context("stop", { stop: [1, 5] }))),
    "Stopping comrade #1, #5",
  );
  const stopped = await comrades({ stop: [1, 5] });
  assert.equal(text(stopped), "Stopped comrade #1. No background comrade #5 running.");
  assert.equal(
    row(stopped, "stop"),
    "↗ Comrade #1  first  background ▸\nNo background comrade #5 running.",
  );
  entries.push(
    startRow(first),
    fake<SessionEntry>({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "comrades",
        toolCallId: "stop",
        details: stopped.details,
      },
    } as never),
  );
  assert.equal(
    row(stopped, "stop-again"),
    "↗ Comrade #1  first  background · stopped ▸\nNo background comrade #5 running.",
  );
  // The listing made while it ran is history now too.
  assert.equal(row(listed, "list-again"), "↗ Comrade #1  first  background · stopped ▸");
  // With nothing running, the row is what the agent read.
  assert.equal(row(await comrades({}), "none"), "No background comrades are running.");
});

test("at most four background comrades run; shutdown stops them silently", async (t) => {
  const { call, sent, shutdown } = fixture(t, "hang");
  for (let i = 0; i < 4; i++) {
    await call({ task: `job ${i}` });
  }
  await assert.rejects(
    call({ task: "one more" }),
    /^Error: 4 background comrades are already running\. .* Or start this one with wait: true\.$/u,
  );
  // One that waits runs beside them.
  assert.match(answer(await call({ task: "#scenario echo\n✓", wait: true })), /^\{"args"/u);
  shutdown();
  await new Promise((wake) => setTimeout(wake, 300));
  assert.equal(sent.length, 0, "nothing is delivered into a closed session");
});

test("PI_COMRADE_MAX_BACKGROUND sets how many background comrades run at once", async (t) => {
  t.after(() => {
    delete process.env.PI_COMRADE_MAX_BACKGROUND;
  });
  process.env.PI_COMRADE_MAX_BACKGROUND = "1";
  const one = fixture(t, "hang");
  await one.call({ task: "job" });
  await assert.rejects(
    one.call({ task: "one more" }),
    /^Error: 1 background comrade is already running\./u,
  );
  assert.deepEqual(one.notices, []);
  one.shutdown();

  // Anything but a whole number of at least 1 is told once, and the limit stays four.
  for (const value of ["0", "-2", "2.5", "many"]) {
    process.env.PI_COMRADE_MAX_BACKGROUND = value;
    const invalid = fixture(t, "hang");
    invalid.pi.emit("session_start", { reason: "new" }, invalid.ctx);
    assert.deepEqual(invalid.notices, [
      `PI_COMRADE_MAX_BACKGROUND is "${value}", not a whole number of at least 1, so at most 4 background comrades run at once.`,
    ]);
    for (let i = 0; i < 4; i++) {
      await invalid.call({ task: `job ${i}` });
    }
    await assert.rejects(invalid.call({ task: "one more" }), /4 background comrades are/u);
    invalid.shutdown();
  }
});

test("comrades lost when Pi exited are reported, and numbering continues past them", async (t) => {
  const entries = [
    started(7, "Survey the parser"),
    started(8, "Read the docs"),
    { type: "custom_message", customType: "comrade", details: { id: 8 } },
  ] as unknown as SessionEntry[];
  const { call, sent } = fixture(t, "echo", { entries });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0][1], { deliverAs: "steer", triggerTurn: false });
  assert.equal(
    body(sent[0]),
    "[comrade #7 lost] Survey the parser\n\nPi exited or switched sessions while this comrade ran, so its answer will not arrive.",
  );
  const result = await call({ task: "✓" });
  assert.equal(details(result).id, 9);
});

test("a call waits where no later message could arrive, and says so unless asked to wait", async (t) => {
  const { call, sent } = fixture(t, "echo", { mode: "print" });
  const result = await call({ task: "✓" });
  assert.match(text(result), /^\(Ran in the foreground: .*\)\n\n\{"args"/u);
  assert.match(text(await call({ task: "✓", wait: true })), /^\{"args"/u);
  assert.equal(sent.length, 0);
});

test("in RPC mode, background runs only under a client that holds Pi open", async (t) => {
  const { call, sent, statuses } = fixture(t, "echo", { mode: "rpc" });
  const result = await call({ task: "✓" });
  assert.match(
    text(result),
    /^\(Ran in the foreground: this Pi's client does not set PI_COMRADE_HOLD to keep it open while background comrades run\.\)\n\n\{"args"/u,
  );
  assert.equal(sent.length, 0);
  assert.deepEqual(statuses, []);

  holdOpen(t);
  const held = fixture(t, "echo", { mode: "rpc" });
  const started = await held.call({ task: "✓" });
  assert.match(text(started), /^Comrade #1 started in the background\./u);
  const [answer] = await held.delivered(1);
  assert.match(body(answer), /^\[comrade #1 finished\] /u);
});

test("the model is always provider/id, and the comrade runs it under that provider", async (t) => {
  const { call } = fixture(t, "echo");
  const flags = async (model: string, thinking?: string) => {
    const result = await call({ task: "✓", model, thinking, wait: true });
    const { args } = JSON.parse(answer(result));
    return { args: args.slice(4, args.indexOf("--tools")), shown: details(result).model };
  };
  // Anthropic's model, even though OpenRouter's id for it is the same text.
  assert.deepEqual(await flags("anthropic/claude-fable-5-1"), {
    args: ["--provider", "anthropic", "--model", "claude-fable-5-1", "--thinking", "xhigh"],
    shown: "anthropic/claude-fable-5-1",
  });
  assert.deepEqual((await flags("openrouter/anthropic/claude-fable-5-1")).args.slice(0, 4), [
    "--provider",
    "openrouter",
    "--model",
    "anthropic/claude-fable-5-1",
  ]);
  // A :level suffix sets the thinking level, unless thinking is given.
  assert.deepEqual((await flags("openrouter/google/gemini-4-argon:high")).args, [
    "--provider",
    "openrouter",
    "--model",
    "google/gemini-4-argon",
    "--thinking",
    "high",
  ]);
  assert.equal(
    (await flags("openrouter/google/gemini-4-argon:high", "minimal")).args[5],
    "minimal",
  );
  // Colons that are not thinking levels belong to the id.
  assert.deepEqual((await flags("openrouter/google/gemini-4-argon:batch")).args.slice(2, 4), [
    "--model",
    "google/gemini-4-argon:batch",
  ]);
});

test("bare or unknown model names are refused, with the names to use", async (t) => {
  const { call } = fixture(t, "echo", { command: "/nonexistent/pi", scoped: models.slice(0, 2) });
  for (const model of [
    "haiku",
    "claude-fable-5-1",
    "gemini-4-argon",
    "anthropic/nope",
    "nope/claude-opus-5-5",
  ]) {
    await assert.rejects(
      call({ task: "x", model, wait: true }),
      new RegExp(
        `^Error: Unknown model "${model}"\\. Pass comrade's model as provider/id, such as anthropic/claude-opus-5-5, anthropic/claude-fable-5-1\\.$`,
        "u",
      ),
      model,
    );
  }
});

test("only the enabled models are allowed, or with no scope, those with credentials", async (t) => {
  const scopedRun = fixture(t, "echo", { scoped: [models[1], models[3]] });
  for (const model of ["anthropic/claude-opus-5-5", "openrouter/anthropic/claude-fable-5-1:high"]) {
    await assert.rejects(
      scopedRun.call({ task: "x", model, wait: true }),
      new RegExp(
        `^Error: Model "${model}" is not enabled here, so a comrade cannot use it\\. Enabled: anthropic/claude-fable-5-1, openrouter/google/gemini-4-argon\\.$`,
        "u",
      ),
      model,
    );
  }
  const run = async (call: typeof scopedRun.call, params: Record<string, unknown>) =>
    JSON.parse(answer(await call({ task: "✓", wait: true, ...params }))).args.slice(4, 8);
  assert.deepEqual(await run(scopedRun.call, { model: "anthropic/claude-fable-5-1:high" }), [
    "--provider",
    "anthropic",
    "--model",
    "claude-fable-5-1",
  ]);
  // The caller's own model is its choice, even outside the scope.
  assert.deepEqual(await run(scopedRun.call, {}), [
    "--provider",
    "anthropic",
    "--model",
    "claude-opus-5-5",
  ]);

  const unscoped = fixture(t, "echo", { available: models.slice(0, 2) });
  await assert.rejects(
    unscoped.call({ task: "x", model: "openrouter/google/gemini-4-argon", wait: true }),
    /^Error: Model "openrouter\/google\/gemini-4-argon" is not available here, so a comrade cannot use it\. Available: anthropic\/claude-opus-5-5, anthropic\/claude-fable-5-1\.$/u,
  );
  assert.deepEqual(
    (await run(unscoped.call, { model: "anthropic/claude-fable-5-1" }))[3],
    "claude-fable-5-1",
  );
});

test("the model parameter names the enabled models, and follows the scope as it changes", async (t) => {
  const { pi, ctx, tool } = fixture(t, "echo", { scoped: [models[1], models[3]] });
  const described = (registered = pi.tools.get("comrade")) => {
    assert(registered, "comrade registered");
    const schema = registered.parameters as { properties: { model: { description: string } } };
    return schema.properties.model.description;
  };
  // Before the session is known, it names none.
  assert.equal(
    described(tool),
    "provider/id of a model enabled in this Pi, exactly as Pi lists it, optionally with :thinking. Bare names are refused. Default: your model, or the comrade's with to.",
  );
  assert.equal(
    described(),
    "One of: anthropic/claude-fable-5-1, openrouter/google/gemini-4-argon. Optionally with :thinking. Default: your model, or the comrade's with to.",
  );
  const registered = pi.tools.get("comrade");
  await pi.event("before_agent_start", {}, ctx);
  assert.equal(pi.tools.get("comrade"), registered, "an unchanged scope registers nothing");
  // /scoped-models clears the scope: every model with credentials, the caller's as the example.
  Object.assign(ctx, { scopedModels: [] });
  await pi.event("before_agent_start", {}, ctx);
  assert.equal(
    described(),
    "provider/id of a model with credentials in this Pi, exactly as Pi lists it, such as anthropic/claude-opus-5-5, optionally with :thinking. Bare names are refused. Default: your model, or the comrade's with to.",
  );
});

test("the tools parameter names only the read-only tools active here", async (t) => {
  const inactive = ["grep", "find", "ls"];
  const { pi, ctx, tool } = fixture(t, "echo", { inactive });
  const described = (registered = pi.tools.get("comrade")) => {
    assert(registered, "comrade registered");
    const schema = registered.parameters as { properties: { tools: { description: string } } };
    return schema.properties.tools.description;
  };
  const rest =
    'Add "edit" and "write" to change files, "bash" to run commands. [] for none. Only tools active here.';
  // Before the session is known, it names none.
  assert.equal(
    described(tool),
    `Default: the read-only tools active here, or the comrade's with to. ${rest}`,
  );
  // Pi's default tool set has no grep, find or ls: naming them would invite a refused call.
  assert.equal(described(), `Default: read-only, ["read"], or the comrade's with to. ${rest}`);
  const registered = pi.tools.get("comrade");
  await pi.event("before_agent_start", {}, ctx);
  assert.equal(pi.tools.get("comrade"), registered, "unchanged tools register nothing");
  // /tools turns them on.
  inactive.splice(0);
  await pi.event("before_agent_start", {}, ctx);
  assert.equal(
    described(),
    `Default: read-only, ["read", "grep", "find", "ls"], or the comrade's with to. ${rest}`,
  );
  inactive.push("read", "grep", "find", "ls");
  await pi.event("before_agent_start", {}, ctx);
  assert.equal(
    described(),
    `Default: none, as no read-only tool is active here, or the comrade's with to. ${rest}`,
  );
});

test("tool patterns must match a tool this Pi has", async (t) => {
  const { call } = fixture(t, "echo");
  const { args } = JSON.parse(
    answer(await call({ task: "✓", tools: ["gr*", "bash"], wait: true })),
  );
  assert.deepEqual(args.slice(10, 12), ["--tools", "grep,bash"]);
});

test("the comrades tool lists and stops background comrades, and a stop sends no message", async (t) => {
  const { call, comrades, sent } = fixture(t, "hang");
  const none = await comrades({});
  assert.equal(text(none), "No background comrades are running.");
  assert.deepEqual(none.structuredContent, { running: [], ended: [] });
  await call({ task: "first" });
  await call({ task: "second" });
  const listing = await comrades({});
  assert.match(text(listing), /^#1 · first · .*\n#2 · second · .*\n2 running · \$0\.00 so far$/u);
  // A script reads each run as fields.
  const { running } = listing.structuredContent as {
    running: { number: number; title: string; doing: string; cost: number; seconds: number }[];
  };
  assert.deepEqual(
    running.map(({ number, title, doing, cost }) => ({ number, title, doing, cost })),
    [
      { number: 1, title: "first", doing: running[0].doing, cost: 0 },
      { number: 2, title: "second", doing: running[1].doing, cost: 0 },
    ],
  );
  assert(running.every((run) => run.doing && typeof run.seconds === "number"));

  const stopped = await comrades({ stop: [1, 9] });
  assert.equal(text(stopped), "Stopped comrade #1. No background comrade #9 running.");
  assert.equal(stopped.isError, false);
  const { listed, ...stop } = stopped.details;
  assert.deepEqual(stop, { stopped: [1], missing: [9] });
  assert.deepEqual(stopped.structuredContent, { stopped: [1], missing: [9] });
  // As its row shows it: the comrade it stopped, as it stood.
  assert.deepEqual(
    listed.map((item: { details: { id: number; task: string }; run: string }) => [
      item.details.id,
      item.details.task,
      item.run,
    ]),
    [[1, "first", "call"]],
  );
  assert.match(text(await comrades({})), /^#2 · second · /u);

  const missing = await comrades({ stop: [9] });
  assert.equal(missing.isError, true);
  // An error that a script still reads as fields.
  assert.deepEqual(missing.structuredContent, { stopped: [], missing: [9] });
  await comrades({ stop: [2] });
  assert.equal(sent.length, 0, "the agent already knows; nothing wakes it");
});

test("a comrade the agent stopped is not reported lost later", (t) => {
  const entries = [
    started(5, "Wrong brief"),
    {
      type: "message",
      message: { role: "toolResult", toolName: "comrades", details: { stopped: [5] } },
    },
  ] as unknown as SessionEntry[];
  assert.equal(fixture(t, "echo", { entries }).sent.length, 0);
});

test("background comrades keep running across /reload and report to the reloaded extension", async (t) => {
  const before = fixture(t, "hang", { sessionId: "reloaded" });
  await before.call({ task: "survives" });
  before.shutdown("reload");

  const after = fixture(t, "hang", {
    sessionId: "reloaded",
    reason: "reload",
    entries: [started(1, "survives")] as unknown as SessionEntry[],
  });
  assert.equal(after.sent.length, 0, "still running, so not lost");
  assert.match(text(await after.comrades({})), /^#1 · survives · /u);
  assert.equal(details(await after.call({ task: "next" })).id, 2);
  assert.equal(text(await after.comrades({ stop: [1, 2] })), "Stopped comrade #1, #2.");
  assert.equal(before.sent.length, 0);
});

test("a comrade that finishes during /reload is delivered once the extension is back", async (t) => {
  const before = fixture(t, "echo", { sessionId: "finished-while-parked" });
  await before.call({ task: "✓ quick" });
  before.shutdown("reload");
  const parked = (globalThis as Record<symbol, Map<string, { done: Promise<void> }[]>>)[
    Symbol.for("comrade.parked-jobs.v1")
  ];
  await Promise.all((parked.get("finished-while-parked") ?? []).map((job) => job.done));

  const after = fixture(t, "echo", {
    sessionId: "finished-while-parked",
    reason: "reload",
    entries: [started(1, "✓ quick")] as unknown as SessionEntry[],
  });
  assert.equal(after.sent.length, 1);
  assert.match(body(after.sent[0]), /^\[comrade #1 finished\] ✓ quick\n\n\{"args"/u);
  assert.deepEqual(after.sent[0][1], { deliverAs: "steer", triggerTurn: true });
  assert.equal(before.sent.length, 0, "the outgoing extension delivers nothing");
});

test("leaving the session, rather than reloading, stops background comrades", async (t) => {
  const before = fixture(t, "hang", { sessionId: "left" });
  await before.call({ task: "abandoned" });
  before.shutdown("new");
  const parked = (globalThis as Record<symbol, Map<string, unknown[]>>)[
    Symbol.for("comrade.parked-jobs.v1")
  ];
  assert.equal(parked.has("left"), false);
});

test("a file written and then edited keeps one row for each, as the summary counts them", async () => {
  const { Ledger } = await load<typeof import("../work.ts")>("../work.ts", import.meta.url);
  const ledger = new Ledger("/tmp");
  ledger.start("w", "write", { path: "notes.md", content: "a\nb\nc\n" });
  ledger.end("w", false, { content: [] });
  ledger.start("e", "edit", { path: "notes.md" });
  ledger.end("e", false, { content: [], details: { diff: "-2 b\n+2 B" } });
  assert.deepEqual(
    ledger.snapshot(false).rows.map((row) => [row.label, row.added, row.removed]),
    [
      ["Wrote /tmp/notes.md", 3, 0],
      ["Edited /tmp/notes.md", 1, 1],
    ],
  );
});

test("a running comrade spins with Pi's working spinner until its result arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { tool, call, ctx } = fixture(t, "echo");
  // Pi works while a call waits for its comrade.
  ctx.isIdle = () => false;
  const args = { task: "Spin", wait: true };
  const state = {};
  let redraws = 0;
  const context = (isPartial: boolean) =>
    fake<RenderContext>({
      args,
      state,
      toolCallId: "spin",
      isPartial,
      expanded: false,
      isError: false,
      durationMs: isPartial ? undefined : 1000,
      invalidate: () => redraws++,
    });
  const result = await call(args);
  const running = { ...result, content: [{ type: "text" as const, text: "" }] };
  const draw = (value: Result, isPartial: boolean) =>
    render(
      tool.renderResult?.(value, { expanded: false, isPartial }, themes.theme, context(isPartial)),
    );

  const row = tool.renderResult?.(
    running,
    { expanded: false, isPartial: true },
    themes.theme,
    context(true),
  );
  assert.match(render(row), /^⠋ Comrade #1 {2}Spin {2}/u);
  await Promise.resolve(); // the call slot's one-time redraw
  const before = redraws;
  // The row reads its frame from the clock each time Pi draws it. A frame drew it during the
  // interval, as Pi's own working indicator makes one do, so the timer asks for none.
  t.mock.timers.tick(80);
  assert.equal(redraws, before, "frames drawn for anything else turn the spinner");
  assert.match(render(row), /^⠙ Comrade #1 {2}Spin {2}/u, "the frame follows the clock");
  // In the terminal's cyan, as mirage's spinner, after the marker of where its content starts.
  const header = row?.render(120)[0] ?? "";
  assert(header.startsWith(`${CONTENT_START}${paint(themes.theme, "sky", "⠙")}`), "in cyan");
  // An interval in which no frame drew the row: the timer asks Pi to redraw it.
  t.mock.timers.tick(160);
  assert.equal(redraws, before + 1, "the timer asks Pi to redraw when nothing else does");
  // Pi then calls the renderer again, which keeps the row's one component.
  assert.equal(
    tool.renderResult?.(running, { expanded: false, isPartial: true }, themes.theme, {
      ...context(true),
      lastComponent: row,
    }),
    row,
  );

  assert.match(draw(result, false), /^✓ Comrade #1 {2}Spin {2}\$0\.02 · 1\.0s ▸$/u);
  const done = redraws;
  t.mock.timers.tick(800);
  assert.equal(redraws, done, "no redraws once it has finished");
});

test("a run's work is built as its messages arrive, never again from the start", async () => {
  const { createTranscripts } = await load<typeof import("../transcripts.ts")>(
    "../transcripts.ts",
    import.meta.url,
  );
  const pi = fakePi();
  const transcripts = createTranscripts(pi.api);
  const said = (text: string) =>
    ({ role: "assistant", content: [{ type: "text", text }], stopReason: "toolUse" }) as never;
  const asks = (id: string) =>
    ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "grep", arguments: { pattern: id } }],
      stopReason: "toolUse",
    }) as never;
  const answers = (id: string) =>
    ({ role: "toolResult", toolCallId: id, isError: false, content: [] }) as never;
  const messages = [{ role: "user", content: "task" } as never, said("First."), asks("a")];
  transcripts.track("run", messages, true);
  const blocks = () => transcripts.blocksFor("run", () => undefined, "/tmp", themes.theme, true);
  const first = blocks();
  assert.deepEqual(
    first.map((block) => block.kind),
    ["text", "call"],
  );
  assert.equal(blocks(), first, "the same blocks until the run has done more");
  const [text, call] = first;
  assert(call.kind === "call" && call.row.status === "running");
  // Its result, and more work: the blocks grow, and the ones drawn stay the ones they were.
  messages.push(answers("a"), said("Second."));
  const second = blocks();
  assert.notEqual(second, first, "a row can tell that there is more to draw");
  assert.equal(second[0], text);
  assert.equal(second[1], call);
  assert.equal(call.row.status, "success", "a call's row says how it went once its result came");
  assert.deepEqual(
    second.map((block) => block.kind),
    ["text", "call", "text"],
  );
  // Ended, the calls left without a result were cancelled: that changes them all, so it starts over.
  messages.push(asks("b"));
  transcripts.track("run", messages, false);
  const ended = transcripts.blocksFor("run", () => undefined, "/tmp", themes.theme, false);
  const cut = ended.at(-1);
  assert(cut?.kind === "call" && cut.row.status === "cancelled");
});

test("rows drawn after their session ended, as on a resume, never ask Pi's stale runtime", async () => {
  const { createTranscripts } = await load<typeof import("../transcripts.ts")>(
    "../transcripts.ts",
    import.meta.url,
  );
  // Pi marks the runtime stale right after session_shutdown: every call through it throws.
  let stale = false;
  const asked: string[] = [];
  const guard = (name: string) => {
    asked.push(name);
    if (stale) {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    }
  };
  const pi = fakePi();
  const api = {
    ...pi.api,
    events: {
      ...pi.events,
      emit: (channel: string, data: unknown) => {
        guard("emit");
        pi.events.emit(channel, data);
      },
    },
    getSettings: () => {
      guard("getSettings");
      return pi.api.getSettings();
    },
  } as typeof pi.api;
  const transcripts = createTranscripts(api);
  transcripts.started();
  transcripts.ended();
  stale = true;
  asked.length = 0;
  // The old session's rows are still on screen, and Pi draws them once more before the new
  // session's replace them.
  assert.deepEqual(
    transcripts.blocksFor("run", () => undefined, "/tmp", themes.theme, false),
    [],
  );
  assert.deepEqual(asked, [], "nothing is asked through a runtime that has ended");
  // A runtime gone stale without an end first is survived too.
  const unended = createTranscripts(api);
  assert.deepEqual(
    unended.blocksFor("run", () => undefined, "/tmp", themes.theme, false),
    [],
  );
});

test("a turn ends while background comrades run, and an answer after it starts a new one", async (t) => {
  const { call, pi, ctx, sent, working, comrades } = fixture(t, "hang");
  await call({ task: "slow" });
  // Nothing holds the turn open: Pi settles it as it would without comrades, so /reload works.
  const started = Date.now();
  await pi.event("agent_before_settle", {}, ctx);
  assert(Date.now() - started < 100);
  assert.deepEqual(working, [], "no working message: there is no wait to show");
  assert.equal(sent.length, 0);
  assert.match(text(await comrades({})), /^#1 · slow · /u, "it runs on");
});

test("jobs parked for a reload that nothing adopts are stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { call, shutdown } = fixture(t, "hang", { sessionId: "orphaned" });
  await call({ task: "orphan" });
  shutdown("reload");
  const parked = (globalThis as Record<symbol, Map<string, { done: Promise<void> }[]>>)[
    Symbol.for("comrade.parked-jobs.v1")
  ];
  const jobs = parked.get("orphaned") ?? [];
  assert.equal(jobs.length, 1);
  t.mock.timers.tick(10_000);
  assert.equal(parked.has("orphaned"), false);
  t.mock.timers.reset();
  await Promise.all(jobs.map((job) => job.done));
});

test("a provider id may contain a slash", async (t) => {
  const { call } = fixture(t, "echo");
  const { args } = JSON.parse(
    answer(await call({ task: "✓", model: "corp/proxy/big-model", wait: true })),
  );
  assert.deepEqual(args.slice(4, 8), ["--provider", "corp/proxy", "--model", "big-model"]);
});

/** A delivered answer's row, as Pi draws its message. */
const answerRow = (
  renderers: ReturnType<typeof fixture>["renderers"],
  message: Sent,
  expanded = false,
) => {
  const renderer = renderers.get("comrade");
  assert(renderer);
  return render(
    renderer(
      { ...message[0], role: "custom", display: true, timestamp: 0, details: delivery(message) },
      { expanded, outputPad: 0, keyHint: () => "", keyText: () => "" },
      themes.theme,
    ),
  ).trim();
};

/** A finished row, as Pi draws it after the call returns. */
const row = (tool: Tool, result: Result, task: string, expanded = false) =>
  render(
    tool.renderResult?.(
      result,
      { expanded, isPartial: false },
      themes.theme,
      fake<RenderContext>({
        args: { task },
        state: {},
        toolCallId: "call",
        isPartial: false,
        expanded,
        isError: Boolean(result.isError),
        durationMs: 1000,
        invalidate() {},
      }),
    ),
  );

test("files follow the task as <file> blocks, as Pi's @file arguments build them", async (t) => {
  const { call, cwd } = fixture(t, "echo");
  writeFileSync(join(cwd, "notes.md"), "\uFEFFnotes");
  writeFileSync(join(cwd, "empty.md"), "");
  // A PNG's signature and header: enough for Pi to tell an image.
  const png = "89504e470d0a1a0a0000000d494844520000000100000001080600000000000000";
  writeFileSync(join(cwd, "pixel.png"), Buffer.from(png, "hex"));
  // The same file twice, one named from the home directory, an empty one, and an image.
  const fromHome = standIn.startsWith(`${homedir()}/`)
    ? `~${standIn.slice(homedir().length)}`
    : standIn;
  const files = ["notes.md", fromHome, "./notes.md", "empty.md", "pixel.png"];
  const result = await call({ task: "✓", tools: [], files, wait: true });
  const { args, task, images } = JSON.parse(answer(result));
  assert.deepEqual(args.slice(-2), ["--no-tools", "--approve"], "RPC mode takes no @file");
  // Text inline without its byte-order mark, the empty file skipped, the image attached.
  assert(
    task.startsWith(`✓\n\n<file name="${join(cwd, "notes.md")}">\nnotes\n</file>\n`),
    task.slice(0, 200),
  );
  assert.deepEqual(
    [...task.matchAll(/<file name="(?<name>[^"]+)">/gu)].map((match) => match.groups?.name),
    [join(cwd, "notes.md"), standIn, join(cwd, "pixel.png")],
  );
  assert(task.endsWith(`<file name="${join(cwd, "pixel.png")}"></file>`));
  assert.deepEqual(images, ["image/png"]);
  assert.equal(details(result).files, 4);
  assert.match(row(tool(t), result, "✓", true), /\n\n {2}│ ✓\n {2}4 files attached\n\n/u);
});

/** A tool to render with: rendering does not depend on the scenario. */
const tool = (t: TestContext) => fixture(t, "echo").tool;

test("missing files, directories and bad output paths are rejected before anything starts", async (t) => {
  const { call, cwd } = fixture(t, "echo", { command: "/nonexistent/pi" });
  mkdirSync(join(cwd, "folder"));
  const cases: [Record<string, unknown>, RegExp][] = [
    [
      { task: "x", files: ["missing.md"] },
      /^Error: File "missing\.md" for comrade does not exist: .*\/missing\.md\.$/u,
    ],
    [
      { task: "x", files: ["folder"] },
      /^Error: "folder" is not a file\. Pass comrade files, not directories\.$/u,
    ],
    [
      { task: "x", output: "folder" },
      /^Error: comrade's output "folder" is a directory\. Pass a file path\.$/u,
    ],
    [{ task: "x", output: " " }, /^Error: comrade's output needs a file path\.$/u],
  ];
  for (const [params, error] of cases) {
    await assert.rejects(call(params), error);
  }
});

test("a run line ends the result for the calling model, and the row does not repeat it", async (t) => {
  const { tool, call } = fixture(t, "busy");
  const result = await call({ task: "✓", wait: true });
  assert.match(
    text(result),
    /\n\n\[comrade #1: anthropic\/claude-opus-5-5:xhigh · 2 turns · 11 calls · read 3 files, ran 1 search, edited 1 file \(\+2 −1\), wrote 1 file \(\+2\), ran 4 commands · ↑300 ↓20 · \$0\.02 · \d+\.\ds · stop\]$/u,
  );
  const shown = row(tool, result, "✓", true);
  assert.match(shown, /\n\n {2}Done\.$/u);
  assert.doesNotMatch(shown, /turn|calls|↑/u);
  // Failures that ran end with it too.
  const failed = await fixture(t, "error").call({ task: "✓", wait: true });
  assert.match(text(failed), /^Comrade failed: 529 overloaded\n\n\[comrade #1: .* · error\]$/u);
});

test("a partial answer at the output limit says so first, and is not an error", async (t) => {
  const { tool, call } = fixture(t, "length");
  const result = await call({ task: "✓", wait: true });
  assert.equal(result.isError, undefined);
  assert.match(
    text(result),
    /^\[Comrade's answer is partial: its last turn ended with stopReason "length", the model's output token limit\. It is not a final answer\.\]\n\nThe first half of an\n\n\[comrade #1: .* · length\]$/u,
  );
  assert.equal(details(result).stopReason, "length");
  assert.deepEqual(
    { ...fields(result), seconds: 0 },
    {
      number: 1,
      ending: "partial",
      answer: "The first half of an",
      cost: 0.011,
      seconds: 0,
    },
  );
  assert.equal(row(tool, result, "✓"), "! Comrade #1  ✓  partial · $0.01 · 1.0s ▸");
  assert.match(
    row(tool, result, "✓", true),
    /▾\n {2}Reached its output token limit\. The answer is partial\.\n\n {2}│ ✓\n\n {2}The first half of an$/u,
  );
});

test("output writes the whole answer to its file and returns the first lines and the path", async (t) => {
  const long = fixture(t, "long");
  const result = await long.call({ task: "x", output: "out/answer.md", wait: true });
  const file = join(long.cwd, "out", "answer.md");
  assert.equal(
    readFileSync(file, "utf8"),
    Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n"),
  );
  assert.match(
    answer(result),
    /^Answer written to .*\/out\/answer\.md \(3000 lines, [^)]+\)\. First 20 lines:\n\nline 1\n[\s\S]*\nline 20$/u,
  );
  assert.equal(details(result).answer, file, "the row names the file; nothing is saved elsewhere");
  const value = fields(result);
  assert("ending" in value);
  assert.equal(value.file, file);
  assert.equal(value.answer, readFileSync(file, "utf8"), "a script reads it whole");

  const short = fixture(t, "echo");
  const echoed = await short.call({ task: "✓", output: `${short.cwd}/a.md`, wait: true });
  const written = readFileSync(join(short.cwd, "a.md"), "utf8");
  assert.equal(JSON.parse(written).task, "✓");
  // A short answer is returned whole after the path.
  assert(answer(echoed).startsWith(`Answer written to ${join(short.cwd, "a.md")} (1 line, `));
  assert(answer(echoed).endsWith(`):\n\n${written}`));
});

test("a comrade past its timeout is stopped, and its last text is marked as not final", async (t) => {
  const slow = fixture(t, "slow");
  const started = Date.now();
  const result = await slow.call({ task: "x", timeout: 1, wait: true });
  assert(Date.now() - started < 4000, "stopped by SIGTERM, not the SIGKILL fallback");
  assert.equal(result.isError, true);
  assert.match(
    text(result),
    /^\[Comrade timed out after 1\.0s and was stopped\. Its last text follows\. It is not a final answer\.\]\n\nNotes so far\.\n\n\[comrade #1: .* · timed out\]$/u,
  );
  assert.equal(details(result).timedOut, true);
  assert.equal(details(result).stopped, undefined, "a timeout is not an Esc");
  assert.deepEqual(
    { ...fields(result), seconds: 0 },
    {
      number: 1,
      ending: "timed out",
      answer: "Notes so far.",
      error: "Stopped at its 1.0s limit. Its last text is kept.",
      cost: 0.011,
      seconds: 0,
    },
  );
  assert.equal(row(slow.tool, result, "x"), "✗ Comrade #1  x  timed out · $0.01 · 1.0s ▸");
  // Why, what it said, and the call it was stopped in.
  const opened = row(slow.tool, result, "x", true);
  assert.match(opened, /▾\n {2}Stopped at its 1\.0s limit\. Its last text is kept\.\n/u);
  assert.match(opened, /\n\n {2}Notes so far\.\n\n {2}✗ Read \/tmp\/forever\.md$/u);

  const silent = await fixture(t, "hang").call({ task: "x", timeout: 1, wait: true });
  assert.match(text(silent), /^Comrade timed out after 1\.0s and was stopped\.\n\n\[comrade #1: /u);
});

test("a background comrade past its timeout is delivered as failed", async (t) => {
  const { call, delivered } = fixture(t, "slow");
  await call({ task: "x", timeout: 1 });
  const [message] = await delivered(1);
  assert.deepEqual(message[1], { deliverAs: "steer", triggerTurn: true });
  assert.equal(delivery(message).status, "failed");
  assert.equal(delivery(message).timedOut, true);
  assert.match(body(message), /^\[comrade #1 failed\] x\n\n\[Comrade timed out after 1\.0s/u);
});

/** A running row's progress line, with its clocks as `Ns`. */
const progressOf = (tool: Tool, update: Result) =>
  render(
    tool.renderResult?.(
      update,
      { expanded: false, isPartial: true },
      themes.theme,
      fake<RenderContext>({
        args: { task: "x" },
        state: {},
        toolCallId: "call",
        isPartial: true,
        expanded: false,
        isError: false,
        invalidate() {},
      }),
    ),
  )
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .join(" | ")
    .replace(/\b\d+s\b/gu, "Ns");

/**
 * An update as drawn once what it shows the comrade doing has lasted long enough to be named: its
 * state began ten seconds before.
 */
const lasted = (update: Result): Result => {
  const { activity } = details(update);
  if (!activity) {
    return update;
  }
  const since = activity.since - 10_000;
  return { ...update, details: { ...details(update), activity: { ...activity, since } } };
};

test("the progress line says what the comrade is doing, from its event stream", async (t) => {
  const { tool, call, updates } = fixture(t, "stream");
  // Drawn as each update arrives, as Pi draws it.
  const lines: string[] = [];
  const result = await call({ task: "x", wait: true }, undefined, () => {
    const update = updates.at(-1);
    if (update) {
      lines.push(progressOf(tool, lasted(update)).replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu, "⠋"));
    }
  });
  assert.equal(answer(result), "Done.");
  const shown = lines.filter((line, index) => line !== lines[index - 1]);
  // Two lines under the header: once it has lasted, the call it runs or what it waits on, else
  // what its calls came to; then the last complete thing it said, or until it has said anything,
  // its tokens so far.
  assert.deepEqual(shown, [
    "starting | ",
    "waiting | ",
    "retrying · 1/3 · 529 overloaded | ",
    "waiting | ",
    "retrying | ",
    "waiting | ",
    "compacting its context | ",
    "waiting | ",
    // Like Anthropic, the provider counted the input at the start, and no output yet.
    "thinking | ↑1.0k",
    // Nothing is estimated: its output shows once the provider counts it, here as the message
    // ends. Its thinking has no complete sentence to show.
    "calling read | ↑1.0k",
    // The turn's message has ended, asking for the call: its usage is counted now.
    "calling read | ↑150 ↓10",
    "⠋ Reading /tmp/a.ts | ↑150 ↓10",
    // Between states, what its calls came to.
    "✓ Explored 1 file | ↑150 ↓10",
    // A wait after the first turn says how long it has lasted.
    "waiting Ns | ↑150 ↓10",
    "writing | ↑150 ↓10",
    // Like Google, the provider counts as it goes: once its count has moved, it is shown.
    "writing | ↑250 ↓10",
    "writing | ↑250 ↓14",
    // Its reply, once whole, is what it said last; above it, what its calls came to.
    "✓ Explored 1 file | Done.",
  ]);
  assert.equal(details(result).activity, undefined, "a finished row keeps no activity");
});

test("a running comrade's clock ticks in whole seconds beside its cost", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { tool, call } = fixture(t, "echo");
  const result = await call({ task: "x", wait: true });
  const running = {
    ...result,
    // Its wait began ten seconds before it is drawn.
    details: { ...details(result), started: 0, activity: { state: "waiting", since: -10_000 } },
  };
  const draw = () =>
    render(
      tool.renderResult?.(
        running,
        { expanded: false, isPartial: true },
        themes.theme,
        fake<RenderContext>({
          args: { task: "x" },
          state: {},
          toolCallId: "clock",
          isPartial: true,
          expanded: false,
          isError: false,
          invalidate() {},
        }),
      ),
    );
  assert.equal(draw(), "⠋ Comrade #1  x  $0.02 · 0s ▸\n  waiting 10s\n  ↑300 ↓20");
  t.mock.timers.tick(12_500);
  assert.match(draw(), / {2}\$0\.02 · 12s ▸\n {2}waiting 22s\n/u);
  t.mock.timers.tick(62_500);
  assert.match(draw(), / {2}\$0\.02 · 1m 15s ▸\n/u);
});

test("to: N continues a comrade's conversation, with its own model, thinking and tools", async (t) => {
  const { call, followUp, remember, renderers, cwd } = fixture(t, "echo");
  const first = await call({
    task: "Read the parser",
    model: "anthropic/claude-fable-5-1",
    thinking: "low",
    tools: [],
    wait: true,
  });
  remember(first);
  const conversation = join(cwd, "parent.comrades", "comrade-1.jsonl");
  assert.equal(details(first).session, conversation);

  const sent = await followUp({ task: "Now the lexer", to: 1 }, "second");
  remember(sent.started);
  const second = sent.result;
  const echoed = JSON.parse(answer(second));
  assert.equal(echoed.task, "Now the lexer", "only the new message is sent");
  assert.deepEqual(echoed.history, ["Read the parser"], "the comrade still has its brief");
  assert.deepEqual(echoed.args.slice(2, 11), [
    "--session",
    conversation,
    "--provider",
    "anthropic",
    "--model",
    "claude-fable-5-1",
    "--thinking",
    "low",
    "--no-tools",
  ]);
  assert.equal(details(second).id, 1);
  assert.equal(details(second).followUp, true);
  assert.match(text(second), /\n\n\[comrade #1: anthropic\/claude-fable-5-1:low · /u);
  // It keeps its title, and says what it ran with that is not the caller's.
  assert.equal(details(second).title, "Read the parser");
  assert.match(
    answerRow(renderers, sent.message),
    /^✓ Comrade #1 {2}Read the parser {2}claude-fable-5-1:low {2}\$/u,
  );
  // Opened, the follow-up's task and what it did then, not its earlier runs.
  assert.match(
    answerRow(renderers, sent.message, true),
    /▾\n\n {2}│ Now the lexer\n\n {2}✓ Read \/tmp\/notes\.md\n\n {2}\{"args"/u,
  );

  // Settings passed with the follow-up still win, and the conversation keeps growing.
  const thirdSent = await followUp({ task: "And the tests", to: 1, thinking: "high" }, "third");
  remember(thirdSent.started);
  const third = JSON.parse(answer(thirdSent.result));
  assert.deepEqual(third.history, ["Read the parser", "Now the lexer"]);
  assert.equal(third.args[third.args.indexOf("--thinking") + 1], "high");
  // They also apply to its later follow-ups.
  const fourth = JSON.parse(
    answer((await followUp({ task: "Summarise", to: 1 }, "fourth")).result),
  );
  assert.equal(fourth.args[fourth.args.indexOf("--thinking") + 1], "high");

  // A new comrade has the next number and a conversation of its own.
  const fresh = await call({ task: "Unrelated", wait: true });
  assert.equal(details(fresh).id, 2);
  assert.deepEqual(JSON.parse(answer(fresh)).history, []);
  assert.equal(details(fresh).session, join(cwd, "parent.comrades", "comrade-2.jsonl"));
});

test("a follow-up needs a comrade on this branch that kept its conversation", async (t) => {
  const missing = "/nonexistent/comrade-8.jsonl";
  const entries = [
    started(7, "Ran before conversations were kept"),
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "comrade",
        details: { id: 8, session: missing, requested: { provider: "anthropic", model: "x" } },
      },
    },
  ] as unknown as SessionEntry[];
  const { call, comrades } = fixture(t, "hang", { entries });
  await assert.rejects(call({ task: "x", to: 5 }), /^Error: No comrade #5 on this branch/u);
  await assert.rejects(
    call({ task: "x", to: 7 }),
    /^Error: Comrade #7 cannot continue: it ran before comrades kept their conversations\./u,
  );
  await assert.rejects(
    call({ task: "x", to: 8 }),
    /^Error: Comrade #8 cannot continue: its conversation was never saved, or was deleted \(\/nonexistent\/comrade-8\.jsonl\)\./u,
  );
  const running = await call({ task: "slow" });
  assert.equal(details(running).id, 9, "numbered past every comrade the session has seen");
  await comrades({ stop: [9] });
});

test("a comrade continued in the background delivers each answer as #N", async (t) => {
  const { call, remember, delivered } = fixture(t, "echo");
  remember(await call({ task: "first" }));
  await delivered(1);
  const again = await call({ task: "second", to: 1 });
  assert.equal(details(again).id, 1);
  assert.equal(details(again).background, true);
  const [, message] = await delivered(2);
  assert.equal(delivery(message).status, "finished");
  assert.equal(delivery(message).followUp, true);
  const [head, json] = body(message).split("\n\n");
  // Named by the comrade's title, which its follow-up kept.
  assert.equal(head, "[comrade #1 finished] first");
  assert.deepEqual(JSON.parse(json).history, ["first"]);
});

test("a message to a comrade that has ended returns at once, and the comrade goes on in the background", async (t) => {
  const { call, remember, comrades, sent } = fixture(t, "echo");
  remember(await call({ task: "Survey the parser", wait: true }));
  // Its run never ends, and the call returns all the same, whatever background says.
  const handed = await call({ task: "#scenario hang\nThen the lexer", to: 1, wait: true });
  assert.equal(
    text(handed),
    "Comrade #1 continues with your message in the background. Its answer will arrive as a [comrade #1 …] message, between your tool calls while you work or in a new turn if you have finished, so there is no need to check on it. Stop it with the comrades tool if you no longer need it.",
  );
  assert.equal(details(handed).id, 1);
  assert.equal(details(handed).background, true);
  assert.equal(details(handed).followUp, true);
  assert.deepEqual(fields(handed), { number: 1, background: true });
  assert.match(text(await comrades({})), /^#1 · Survey the parser · /u);
  await comrades({ stop: [1] });
  assert.equal(sent.length, 0);

  // Where no later message could arrive, it waits, and says so, as a call without wait does there.
  const printed = fixture(t, "echo", { mode: "print" });
  printed.remember(await printed.call({ task: "Survey the parser", wait: true }));
  const waited = await printed.call({ task: "Then the lexer", to: 1 });
  assert.match(
    text(waited),
    /^\(Ran in the foreground: background comrades need an interactive session\.\)\n\n\{"args"/u,
  );
  assert.equal(printed.sent.length, 0);
});

test("only background runs that never answered are reported lost, run by run", (t) => {
  const background = (id: number, task: string) => ({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "comrade",
      details: { id, task, background: true, session: "/tmp/x.jsonl" },
    },
  });
  const answered = (id: number) => ({
    type: "custom_message",
    customType: "comrade",
    details: { id },
  });
  const foreground = {
    type: "message",
    message: {
      role: "toolResult",
      toolName: "comrade",
      details: { id: 4, session: "/tmp/y.jsonl", requested: { provider: "a", model: "b" } },
    },
  };
  const lost = (entries: object[]) =>
    fixture(t, "echo", { entries: entries as SessionEntry[] }).sent.map(body);
  assert.deepEqual(lost([foreground, background(3, "first"), answered(3)]), []);
  assert.deepEqual(lost([background(3, "first"), answered(3), background(3, "again")]), [
    "[comrade #3 lost] again\n\nPi exited or switched sessions while this comrade ran, so its answer will not arrive.",
  ]);
});

test("conversations are kept beside the caller's session, or in tmp without one", async (t) => {
  const { call, cwd } = fixture(t, "echo");
  // A number whose file exists is skipped, so no comrade continues another's conversation.
  mkdirSync(join(cwd, "parent.comrades"));
  writeFileSync(join(cwd, "parent.comrades", "comrade-1.jsonl"), "");
  const result = await call({ task: "✓", wait: true });
  assert.equal(details(result).id, 2);

  const sessionId = `no-parent-${process.pid}-${Date.now()}`;
  const dir = join(tmpdir(), "pi-comrades", sessionId);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unsaved = await fixture(t, "echo", { parent: null, sessionId }).call({
    task: "✓",
    wait: true,
  });
  assert.equal(details(unsaved).session, join(dir, "comrade-1.jsonl"));
});

test("the comrades listing says what each background comrade is doing", async (t) => {
  const { call, comrades } = fixture(t, "hang");
  await call({ task: "slow" });
  assert.match(
    text(await comrades({})),
    /^#1 · slow · anthropic\/claude-opus-5-5:xhigh · turn 1 · starting · /u,
  );
  // The hang scenario starts a read and never finishes it.
  for (let i = 0; i < 50 && !text(await comrades({})).includes("Reading"); i++) {
    await new Promise((wake) => setTimeout(wake, 20));
  }
  assert.match(
    text(await comrades({})),
    /^#1 · slow · [^·]+ · turn 1 · Reading \/tmp\/forever\.md · /u,
  );
  await comrades({ stop: [1] });
});

test("a message to a running comrade reaches it, and its answer comes as it would have", async (t) => {
  const { tool, call, delivered, sent } = fixture(t, "steer");
  // Foreground: sent at once, before its Pi has even started, and held until it has.
  const running = call({ task: "Survey the parser", wait: true });
  const told = await call({ task: "Only the lexer", to: 1 }, undefined, undefined, "tell");
  assert.equal(
    text(told),
    "Sent to comrade #1. It reads your message once its current tool calls finish, before its next model request. Its answer returns from the call that started it.",
  );
  assert.deepEqual(told.details, { id: 1, steered: true, title: "Survey the parser" });
  assert.deepEqual(fields(told), { number: 1, steered: true });
  // Its row names the comrade by its title, and the message, sent.
  assert.equal(
    row(tool, told, "Only the lexer"),
    '→ Comrade #1  Survey the parser  "Only the lexer"  sent ▸',
  );
  assert.match(row(tool, told, "Only the lexer", true), /sent ▾\n\n {2}│ Only the lexer$/u);
  // Asked to cover its task and the message in its answer, which may be all that comes back.
  assert.equal(answer(await running), `Heard: ${steering("Only the lexer")}`);

  // Background: its answer arrives as its message.
  await call({ task: "Survey the tests" });
  const later = await call({ task: "Only the slow ones", to: 2 });
  assert.match(text(later), /Its answer will arrive as a \[comrade #2 …\] message, as before\.$/u);
  const [message] = await delivered(1);
  assert.match(
    body(message),
    /^\[comrade #2 finished\] Survey the tests\n\nHeard: \[A message from the agent that started you, .*\]\n\nOnly the slow ones\n\n/u,
  );
  assert.equal(sent.length, 1);
});

test("a message to a running comrade carries only its task, and needs a comrade still running", async (t) => {
  const { call, comrades } = fixture(t, "hang");
  await call({ task: "slow" });
  await assert.rejects(
    call({ task: "x", to: 1, model: "anthropic/claude-fable-5-1", tools: [] }),
    /^Error: Comrade #1 is running, so a steer to it can carry only task\. Wait for its answer to change its model, tools\.$/u,
  );
  await assert.rejects(call({ task: " ", to: 1 }), /needs a task/u);
  await comrades({ stop: [1] });
});

test("a message the comrade had not read when it answered is taken before it settles", async (t) => {
  // Pi takes what is still queued before the run settles.
  const { call } = fixture(t, "deaf");
  const running = call({ task: "Survey the parser", wait: true });
  await call({ task: "Then the lexer", to: 1 });
  const result = await running;
  assert.equal(answer(result), `Heard late: ${steering("Then the lexer")}`);
  assert.equal(details(result).turns, 2);
});

test("a message on its way as the comrade settles starts a run of its own", async (t) => {
  const { call } = fixture(t, "late");
  const running = call({ task: "Survey the parser", wait: true });
  await call({ task: "Then the lexer", to: 1 });
  const result = await running;
  const echoed = JSON.parse(answer(result));
  assert.equal(echoed.task, steering("Then the lexer"));
  assert.deepEqual(echoed.history, ["Survey the parser"]);
  assert.equal(details(result).turns, 2);
});

test("a message an extension in the comrade takes instead is not reported as sent", async (t) => {
  const { call, comrades } = fixture(t, "ignored");
  await call({ task: "Survey the parser" });
  await assert.rejects(
    call({ task: "Then the lexer", to: 1 }),
    /^Error: Comrade #1 did not take your message: an extension in its Pi took it instead\.$/u,
  );
  await comrades({ stop: [1] });
});

test("Esc ends the wait for a message to be taken, not the comrade", async (t) => {
  const { call, comrades } = fixture(t, "hang");
  await call({ task: "slow" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    call({ task: "x", to: 1 }, controller.signal),
    /^Error: Stopped waiting for comrade #1 to take your message\. It may still reach it\.$/u,
  );
  assert.match(text(await comrades({})), /^#1 /u);
  await comrades({ stop: [1] });
});

test("a run that fails before it starts still ends, with why", async (t) => {
  const result = await fixture(t, "unstarted").call({ task: "✓", wait: true });
  assert.equal(answer(result), "Comrade failed: No model selected");
});

test("once a comrade has answered, its answer stands while its Pi shuts down", async (t) => {
  const began = Date.now();
  const result = await fixture(t, "slowexit").call({ task: "✓", timeout: 1, wait: true });
  assert.equal(result.isError, undefined);
  assert.equal(answer(result), "All done.");
  assert(Date.now() - began >= 1400, "it waited for Pi to exit, past the timeout");
});

test("an extension's dialog in a comrade is cancelled, as no one can answer it", async (t) => {
  const result = await fixture(t, "dialog").call({ task: "✓", wait: true });
  assert.deepEqual(JSON.parse(answer(result)), {
    type: "extension_ui_response",
    id: "ask-1",
    cancelled: true,
  });
});

test("comrades are numbered across branches, but continued only on the current one", async (t) => {
  const elsewhere = {
    type: "message",
    message: {
      role: "toolResult",
      toolName: "comrade",
      details: { id: 5, session: "/tmp/x.jsonl", requested: { provider: "a", model: "b" } },
    },
  } as unknown as SessionEntry;
  const { call } = fixture(t, "echo", { entries: [elsewhere], branch: [] });
  await assert.rejects(call({ task: "x", to: 5 }), /^Error: No comrade #5 on this branch/u);
  assert.equal(details(await call({ task: "✓", wait: true })).id, 6);
});

test("only the latest background run of a comrade shows live progress", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { tool, call, remember, delivered, comrades } = fixture(t, "echo");
  const first = await call({ task: "#scenario echo\nfirst" }, undefined, undefined, "a");
  remember(first);
  await delivered(1);
  const second = await call({ task: "#scenario hang\nsecond", to: 1 }, undefined, undefined, "b");
  const startRow = (result: Result, toolCallId: string) =>
    render(
      tool.renderResult?.(
        result,
        { expanded: false, isPartial: false },
        themes.theme,
        fake<RenderContext>({
          args: { task: toolCallId },
          state: {},
          toolCallId,
          isPartial: false,
          expanded: false,
          isError: false,
          invalidate() {},
        }),
      ),
    );
  assert.equal(startRow(first, "a"), "↗ Comrade #1  #scenario echo  background ▸");
  assert.equal(startRow(second, "b"), "⠋ Comrade #1  #scenario echo  background · 0s ▸");
  await comrades({ stop: [1] });
});

test("nothing is reported after the result, even with streamed text pending", async (t) => {
  const { call, updates } = fixture(t, "unfinished");
  const result = await call({ task: "x", wait: true });
  assert.match(text(result), /^Comrade finished without an answer\.\n\n\[comrade #1: /u);
  const count = updates.length;
  await new Promise((wake) => setTimeout(wake, 400));
  assert.equal(updates.length, count);
});

test("a running job adopted from an older version shows its calls", async (t) => {
  const { tool, call } = fixture(t, "busy");
  const result = await call({ task: "x", wait: true });
  // Older versions reported no activity.
  assert.equal(details(result).activity, undefined);
  const running = { ...result, details: { ...details(result), started: Date.now() } };
  // The last call it ran, and its tokens.
  assert.equal(progressOf(tool, running).replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu, "⠋"), "⠋ sleep 9 | ↑300 ↓20");
});

test("a comrade can have only the tools active here, and the default shrinks to them", async (t) => {
  const { call } = fixture(t, "echo", { inactive: ["bash", "ls"] });
  await assert.rejects(
    call({ task: "x", tools: ["read", "bash"], wait: true }),
    /^Error: Tool "bash" is not active here, so a comrade cannot have it\. Active: read, edit, write, grep, find, codemode\.$/u,
  );
  await assert.rejects(
    call({ task: "x", tools: ["b*"], wait: true }),
    /Tool "b\*" is not active here/u,
  );
  const { args } = JSON.parse(answer(await call({ task: "x", wait: true })));
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find");
  // With nothing active, the default is no tools.
  const none = fixture(t, "echo", { inactive: toolNames });
  const bare = JSON.parse(answer(await none.call({ task: "x", wait: true })));
  assert(bare.args.includes("--no-tools"));
  await assert.rejects(none.call({ task: "x", tools: ["read"], wait: true }), /Active: none\.$/u);
});

test("a comrade's number is claimed with its empty conversation file, which Pi then starts", async (t) => {
  const { call, cwd, remember } = fixture(t, "echo");
  const first = call({ task: "one", wait: true });
  const second = call({ task: "two", wait: true });
  const ids = (await Promise.all([first, second])).map((result) => details(result).id);
  assert.deepEqual(ids, [1, 2]);
  // Another Pi on the same session cannot take a claimed number: the file is already there.
  assert(existsSync(join(cwd, "parent.comrades", "comrade-2.jsonl")));
  // A claimed file nothing ever ran in is not a conversation to continue.
  const rejected = fixture(t, "echo", { command: "/nonexistent/pi" });
  const failed = await rejected.call({ task: "x", wait: true });
  assert.equal(failed.isError, true);
  rejected.remember(failed);
  await assert.rejects(
    rejected.call({ task: "x", to: 1 }),
    /cannot continue: its conversation was never saved/u,
  );
  // One that ran can be.
  remember(await first);
  assert.equal(details(await call({ task: "more", to: 1 })).id, 1);
});

test("cwd runs the comrade elsewhere, trusted only inside the caller's project", async (t) => {
  const { call, followUp, cwd, remember, tool } = fixture(t, "echo");
  mkdirSync(join(cwd, "packages", "a"), { recursive: true });
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "comrade-elsewhere-")));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));

  const inside = await call({ task: "x", cwd: "packages/a", wait: true });
  const ran = JSON.parse(answer(inside));
  assert.equal(ran.cwd, join(cwd, "packages", "a"));
  assert(ran.args.includes("--approve"), "the caller's trust covers its own project");
  assert.equal(details(inside).cwd, join(cwd, "packages", "a"));
  // Named from the caller's directory, in its header.
  assert.match(row(tool, inside, "x"), /^✓ Comrade #1 {2}x {2}in packages\/a {2}\$/u);

  const outside = await call({ task: "x", cwd: elsewhere, wait: true });
  const away = JSON.parse(answer(outside));
  assert.equal(away.cwd, elsewhere);
  assert(away.args.includes("--no-approve"), "no project-local files load elsewhere");

  // A follow-up runs where the comrade ran, and the row says nothing of the caller's own cwd.
  remember(outside);
  const again = await followUp({ task: "y", to: 2 }, "again");
  assert.equal(JSON.parse(answer(again.result)).cwd, elsewhere);
  const home = await call({ task: "x", wait: true });
  assert.equal(details(home).cwd, undefined);
  assert.doesNotMatch(row(tool, home, "x", true), / in /u);

  await assert.rejects(
    call({ task: "x", cwd: "missing", wait: true }),
    /cwd "missing" is not a directory/u,
  );
  await assert.rejects(call({ task: "x", cwd: "  ", wait: true }), /cwd needs a directory path/u);
  const file = join(cwd, "file.txt");
  writeFileSync(file, "");
  await assert.rejects(call({ task: "x", cwd: file, wait: true }), /is not a directory/u);
});

test("a comrade stops once its parent is gone", async (t) => {
  // A process that has exited: its pid names nothing now.
  const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
  assert(gone);
  const stopped = new Promise<void>((resolve) => {
    const cancel = watchHost(gone, 5, resolve, gone);
    t.after(cancel);
  });
  await stopped;
  // A living parent keeps it running; a missing or unusable pid is ignored.
  let stops = 0;
  const stop = () => stops++;
  const cancel = watchHost(process.pid, 5, stop, process.pid);
  await new Promise((wake) => setTimeout(wake, 30));
  cancel();
  assert.equal(stops, 0);
  for (const pid of [Number.NaN, 0, 1, 1.5]) {
    watchHost(pid, 5, stop);
  }
  await new Promise((wake) => setTimeout(wake, 30));
  assert.equal(stops, 0);
});

test("comrades run this Pi's script, under a runtime of the same name on PATH once it is gone", () => {
  const script = "/pi/releases/1.5.2/dist/cli.js";
  const cellar = "/opt/homebrew/Cellar/node/26.13.0_2/bin/node";
  const present =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);
  assert.deepEqual(currentPi(cellar, script, present(cellar, script)), {
    command: cellar,
    args: [script],
  });
  // `brew upgrade node` deleted the running runtime.
  assert.deepEqual(currentPi(cellar, script, present(script)), { command: "node", args: [script] });
  // A compiled Pi is its own runtime; once it is gone, `pi` on PATH.
  const compiled = "/usr/local/bin/pi";
  assert.deepEqual(currentPi(compiled, "/$bunfs/root/pi", present(compiled)), {
    command: compiled,
    args: [],
  });
  assert.deepEqual(currentPi(compiled, "/$bunfs/root/pi", present()), { command: "pi", args: [] });
  assert.deepEqual(currentPi(cellar, undefined, present(cellar)), { command: "pi", args: [] });
});

test("the command that starts Pi is resolved again for each run", async (t) => {
  const commands = ["/nonexistent/node", process.execPath];
  const { call } = fixture(t, "echo", { command: () => commands.shift() ?? process.execPath });
  assert.match(answer(await call({ task: "✓", wait: true })), /^Could not start pi: .*ENOENT/u);
  const second = await call({ task: "✓", wait: true });
  assert.notEqual(second.isError, true, answer(second));
});

test("a row never prints its conversation's path, nor the settings it shares with the caller", async (t) => {
  const { tool, call } = fixture(t, "busy");
  const result = await call({ task: "✓", wait: true });
  const expanded = row(tool, result, "✓", true);
  assert(!expanded.includes("comrade-1.jsonl"), expanded);
  assert(!expanded.includes("claude-opus-5-5"), "the caller's own model");
  assert(!expanded.includes("read, grep"), "the read-only default");
  assert.match(expanded, /\n\n {2}Done\.$/u);
});

/** A comrade's start row as Pi saves it: the call's details, under its tool call id. */
const startRow = (result: Result, toolCallId = "call") =>
  ({
    type: "message",
    message: { role: "toolResult", toolName: "comrade", toolCallId, details: result.details },
  }) as unknown as SessionEntry;
/** A delivered message as Pi saves it. */
const saved = (message: Sent) =>
  ({
    type: "custom_message",
    customType: "comrade",
    content: message[0].content,
    display: true,
    details: message[0].details,
  }) as unknown as SessionEntry;
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 500 && !ready(); i++) {
    await new Promise((wake) => setTimeout(wake, 10));
  }
  assert(ready(), "in time");
};
/** The comrade's run records, beside its conversation. */
const records = (result: Result) => runs.readRuns<Delivery>(details(result).session ?? "");
/** A background comrade whose Pi exited mid-call: its record, and its conversation as Pi left it. */
async function cutMidCall(t: TestContext, task = "Survey the parser") {
  const first = fixture(t, "hang");
  const started = await first.call({ task, timeout: 600 });
  await until(() => records(started)[0]?.phase === "asked");
  // Leaving the session waits for its comrades to stop, and Pi records, as each stops, the
  // aborted call and the reply it would have requested.
  await first.pi.event("session_shutdown", { reason: "quit" }, first.ctx);
  assert.match(readFileSync(details(started).session ?? "", "utf8"), /"stopReason":"aborted"/u);
  return { first, started, session: details(started).session ?? "" };
}

test("a comrade's record says which Pi runs it, and goes once its answer is in the session", async (t) => {
  const { call, entries, pi, ctx } = fixture(t, "steer");
  // Foreground: recorded while it runs, gone once its call returns.
  const running = call({ task: "Survey the parser", wait: true });
  const file = join(ctx.cwd, "parent.comrades", "comrade-1.jsonl");
  await until(() => runs.readRuns(file)[0]?.phase === "asked");
  const [record] = runs.readRuns(file);
  assert.equal(record.owner, process.pid);
  assert.equal(typeof record.child, "number");
  assert.equal(record.background, false);
  await call({ task: "Only the lexer", to: 1 });
  await running;
  assert.deepEqual(runs.readRuns(file), []);

  // Background: kept with its answer until the session holds the message.
  const echo = fixture(t, "echo");
  const started = await echo.call({ task: "✓" });
  const [message] = await echo.delivered(1);
  assert.equal(records(started)[0].phase, "done");
  assert.equal(
    records(started)[0].answer?.body,
    body(message).slice(body(message).indexOf("\n\n") + 2),
  );
  echo.entries.push(saved(message));
  await echo.pi.event("agent_settled", { aborted: false }, echo.ctx);
  assert.deepEqual(records(started), []);
  void entries;
  void pi;
});

test("an answer Pi exited before saving is delivered when the session next starts", async (t) => {
  // Sent, but the session never held it, as with an answer queued behind a turn Pi exited during.
  const first = fixture(t, "echo");
  const started = await first.call({ task: "✓ survey" });
  const [message] = await first.delivered(1);
  first.shutdown();

  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.equal(again.sent.length, 1, "delivered, not resumed");
  assert.equal(body(again.sent[0]), body(message));
  assert.deepEqual(again.sent[0][1], { deliverAs: "steer", triggerTurn: false });
  assert.equal(delivery(again.sent[0]).run, "call");

  // Once the session holds it, its record goes.
  const third = fixture(t, "echo", { entries: [startRow(started), saved(message)] });
  assert.equal(third.sent.length, 0);
  assert.deepEqual(records(started), []);
});

test("an answer the session dropped from behind a turn is sent again once the agent is idle", async (t) => {
  const { call, delivered, sent, pi, ctx, entries } = fixture(t, "echo");
  await call({ task: "✓" });
  const [message] = await delivered(1);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  // Esc, or Pi's dequeue key, which ends no turn: once the agent has settled, idle, a moment
  // later, the session does not hold it, so it is sent again, without starting a turn.
  await pi.event("agent_settled", { aborted: false }, ctx);
  assert.equal(sent.length, 1, "not at once: one sent as the agent settled is still on its way");
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 2);
  assert.equal(body(sent[1]), body(message));
  assert.deepEqual(sent[1][1], { deliverAs: "steer", triggerTurn: false });
  // Once the session holds it, it is not sent again.
  entries.push(saved(sent[1]));
  await pi.event("agent_settled", { aborted: true }, ctx);
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 2);
});

test("an answer delivered on another branch is delivered here too, not run again", async (t) => {
  const first = fixture(t, "echo");
  const started = await first.call({ task: "✓ survey" });
  const [message] = await first.delivered(1);
  first.entries.push(saved(message));
  await first.pi.event("agent_settled", { aborted: false }, first.ctx);
  // Back before the answer arrived, on a branch of its own.
  const again = fixture(t, "echo", {
    entries: [startRow(started), saved(message)],
    branch: [startRow(started)],
  });
  assert.equal(again.sent.length, 1);
  assert.equal(again.sent[0][0].content, message[0].content);
  assert.deepEqual(again.sent[0][1], { deliverAs: "steer", triggerTurn: false });
  assert.equal(text(await again.comrades({})), "No background comrades are running.");
});

test("a background comrade Pi exited during is resumed, told which calls may not have run", async (t) => {
  const { first, started } = await cutMidCall(t);
  // The session opened again, in its own directory.
  const again = fixture(t, "echo", { entries: [startRow(started)], home: first.cwd });
  const [resumed] = again.sent;
  assert.deepEqual(resumed[1], { deliverAs: "steer", triggerTurn: false });
  assert.equal(
    body(resumed),
    "[comrade #1 resumed] Survey the parser\n\nPi exited while this comrade ran, so it resumes from where it stopped. Its answer will arrive as another [comrade #1 …] message.",
  );
  const renderer = again.renderers.get("comrade");
  assert(renderer);
  const shown = (message: Sent, expanded: boolean) =>
    render(
      renderer(
        { ...message[0], role: "custom", display: true, timestamp: 0, details: delivery(message) },
        { expanded, outputPad: 0, keyHint: () => "", keyText: () => "" },
        themes.theme,
      ),
    ).trim();
  assert.equal(shown(resumed, false), "↻ Comrade #1  Survey the parser  resumed ▸");
  assert.match(
    shown(resumed, true),
    /^↻ Comrade #1 {2}Survey the parser {2}resumed ▾\n {2}Pi exited while this comrade ran, so it resumes from where it stopped\. Its answer will arrive as another \[comrade #1\n {2}…\] message\.$/u,
  );
  const [, finished] = await again.delivered(2);
  assert.deepEqual(finished[1], { deliverAs: "steer", triggerTurn: true });
  const [head, json] = body(finished).split("\n\n");
  assert.equal(head, "[comrade #1 finished] Survey the parser");
  const echoed = JSON.parse(json);
  assert.equal(
    echoed.task,
    "[Your previous run was interrupted before it finished: the Pi that started you exited. These calls had not finished cleanly when it stopped, so each may or may not have taken effect: `Read /tmp/forever.md`. Check what they did before repeating any that change files or run commands.]\n\nResume your task from where you stopped, and end with your final answer as before.",
  );
  assert.deepEqual(echoed.history, ["Survey the parser"], "the same conversation");
  assert.match(
    echoed.args.join(" "),
    /--model claude-opus-5-5 --thinking xhigh --tools read,grep/u,
  );
  assert.equal(delivery(finished).run, delivery(resumed).run);
  assert.equal(delivery(finished).resumed, true);
  // Expanded, its answer shows what both runs did: the call it was interrupted in, the note it was
  // sent, and what it did then.
  const both = shown(finished, true);
  assert.match(both, /\n {2}✗ Read \/tmp\/forever\.md {2}Operation aborted\n/u);
  assert.match(both, /\n {2}│ \[Your previous run was interrupted before it finished/u);

  // Its answer is saved for a session that never held it, which delivers it.
  const later = fixture(t, "hang", { entries: [startRow(started), saved(resumed)] });
  assert.equal(body(later.sent[0]), body(finished));
  // Once it has answered here, it is done; and print mode never resumes one.
  const done = [startRow(started), saved(resumed), saved(finished)];
  assert.equal(fixture(t, "echo", { entries: done }).sent.length, 0);
  assert.equal(fixture(t, "echo", { entries: [startRow(started)], mode: "print" }).sent.length, 0);
});

test("a run whose prompt never reached the comrade is sent it again, even a resumed one", async (t) => {
  const { started, session } = await cutMidCall(t);
  // As if Pi had exited before the comrade's Pi saved its prompt.
  runs.updateRun(session, "call", { phase: "starting" });
  const again = fixture(t, "hang", { entries: [startRow(started)] });
  const [resumed] = again.sent;
  await until(() => runs.readRuns(session).some((record) => record.phase === "asked"));
  again.shutdown();
  const sentAgain = runs.readRuns(session).find((record) => record.run === delivery(resumed).run);
  assert.equal(sentAgain?.task, "Survey the parser", "its own task, again");

  // That run is interrupted before its task reached the comrade too: its own prompt, once more.
  runs.updateRun(session, delivery(resumed).run ?? "", { phase: "starting" });
  const third = fixture(t, "echo", { entries: [startRow(started), saved(resumed)] });
  const [, finished] = await third.delivered(2);
  assert.equal(JSON.parse(body(finished).split("\n\n")[1]).task, "Survey the parser");
});

test("a run its conversation shows answered is delivered from there, without running again", async (t) => {
  const { started, session } = await cutMidCall(t);
  const [record] = runs.readRuns(session);
  // Its comrade answered, but Pi exited before the answer came back.
  const reply = {
    type: "message",
    id: "late",
    parentId: null,
    message: {
      role: "assistant",
      stopReason: "stop",
      provider: "anthropic",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "The parser is fine." }],
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { total: 0.5 },
      },
      timestamp: Date.now(),
    },
  };
  const lines = readFileSync(session, "utf8").trimEnd().split("\n");
  // Its last reply, in place of the aborted one.
  const kept = lines.filter(
    (line) => !line.includes('"aborted"') && !line.includes("Operation aborted"),
  );
  reply.parentId = JSON.parse(kept.at(-1) ?? "{}").id ?? null;
  writeFileSync(session, `${[...kept, JSON.stringify(reply)].join("\n")}\n`);
  const again = fixture(t, "hang", { entries: [startRow(started)] });
  assert.equal(again.sent.length, 1);
  assert.equal(delivery(again.sent[0]).status, "finished");
  assert.match(
    body(again.sent[0]),
    /^\[comrade #1 finished\] Survey the parser\n\nThe parser is fine\.\n\n\[comrade #1: anthropic\/claude-opus-5-5:xhigh · 2 turns · /u,
  );
  assert.deepEqual(again.sent[0][1], { deliverAs: "steer", triggerTurn: false });
  assert.equal(text(await again.comrades({})), "No background comrades are running.");
  assert.equal(record.phase, "asked");
});

test("a run interrupted while Pi retried a failed request is resumed", async (t) => {
  const { started, session } = await cutMidCall(t);
  const lines = readFileSync(session, "utf8").trimEnd().split("\n");
  const last = JSON.parse(lines.at(-1) ?? "{}");
  // The failed request Pi was about to retry, then the edit Pi records with it.
  last.message = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "529 overloaded",
    content: [],
  };
  lines[lines.length - 1] = JSON.stringify(last);
  lines.push(JSON.stringify({ type: "context_edit", id: "edit", parentId: last.id }));
  writeFileSync(session, `${lines.join("\n")}\n`);
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  const [, finished] = await again.delivered(2);
  assert.match(
    JSON.parse(body(finished).split("\n\n")[1]).task,
    /^\[Your previous run was interrupted before it finished: the Pi that started you exited\. These calls had not finished cleanly .*`Read \/tmp\/forever\.md`.*\]\n\nResume your task from where you stopped/u,
  );
});

test("a run interrupted more than a day ago is reported, not resumed", async (t) => {
  const { started, session } = await cutMidCall(t);
  const old = Date.now() - 25 * 3_600_000;
  runs.saveRun(session, { ...runs.readRuns(session)[0], started: old });
  // Its record and its conversation last changed a day ago.
  const file = runs.runsFile(session);
  const record = JSON.parse(readFileSync(file, "utf8"));
  record[0].at = old;
  writeFileSync(file, JSON.stringify(record));
  utimesSync(session, old / 1000, old / 1000);
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.match(
    body(again.sent[0]),
    /^\[comrade #1 lost\] Survey the parser\n\nPi exited or switched sessions while this comrade ran, and it was not resumed: it stopped 25h 0m \d+s ago\. Its conversation is saved: continue it with to: 1\.$/u,
  );
  assert.deepEqual(runs.readRuns(session), [], "reported once");
});

test("a run another Pi is running is left to it, and cannot be continued meanwhile", async (t) => {
  const { started, session } = await cutMidCall(t);
  // Another Pi, which is alive, owns it, and its comrade's Pi has not started yet.
  runs.saveRun(session, { ...runs.readRuns(session)[0], owner: process.ppid, child: undefined });
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.equal(again.sent.length, 0);
  assert.match(
    again.notices.at(-1) ?? "",
    /^Comrade #1 is still running in another Pi \(process \d+\)\.$/u,
  );
  await assert.rejects(
    again.call({ task: "x", to: 1 }),
    /^Error: Comrade #1 is running in another Pi \(process \d+\)\. Wait for its answer there, or start a new comrade\.$/u,
  );
  // Once that Pi is gone, it is this one's to resume.
  runs.saveRun(session, { ...runs.readRuns(session)[0], owner: 2 ** 22 + 12_345 });
  assert.equal(
    delivery(fixture(t, "echo", { entries: [startRow(started)] }).sent[0]).status,
    "resumed",
  );
});

test("a comrade that cannot be resumed is reported, saying why and whether it can be continued", async (t) => {
  const { started, session } = await cutMidCall(t);
  // The directory its conversation runs in is gone.
  const [header, ...rest] = readFileSync(session, "utf8").split("\n");
  const moved = { ...JSON.parse(header), cwd: "/nonexistent/dir" };
  writeFileSync(session, [JSON.stringify(moved), ...rest].join("\n"));
  const again = fixture(t, "echo", { entries: [startRow(started)] });
  assert.equal(
    body(again.sent[0]),
    "[comrade #1 lost] Survey the parser\n\nPi exited or switched sessions while this comrade ran, and it was not resumed: its directory /nonexistent/dir is gone. Its conversation is saved: continue it with to: 1.",
  );
});

test("a damaged run record is passed over, and the other comrades are still resumed", async (t) => {
  const one = await cutMidCall(t, "First");
  writeFileSync(runs.runsFile(one.session), '[{"run":"call"},');
  const two = await cutMidCall(t, "Second");
  const twoRow = startRow(
    { ...two.started, details: { ...(two.started.details as Details), id: 2 } },
    "call-2",
  );
  runs.saveRun(two.session, { ...runs.readRuns(two.session)[0], run: "call-2" });
  const again = fixture(t, "echo", { entries: [startRow(one.started), twoRow] });
  assert.deepEqual(
    again.sent.map((message) => [delivery(message).id, delivery(message).status]),
    [
      [1, "resumed"],
      [2, "resumed"],
    ],
  );
  await again.delivered(4);
});

test("a comrade continued in the foreground after Pi exited is not resumed as well", async (t) => {
  const { started } = await cutMidCall(t);
  const later = { ...(started.details as Details), background: undefined, followUp: true };
  const continued = startRow({ ...started, details: later }, "later");
  assert.equal(fixture(t, "echo", { entries: [startRow(started), continued] }).sent.length, 0);
});

/** A conversation as Pi saves it, interrupted while a reply's calls ran. */
function partialAnswer(file: string, cwd: string) {
  const line = (entry: object) => JSON.stringify(entry);
  const call = (id: string, name: string, args: object) => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
  });
  const result = (id: string, isError: boolean) => ({
    type: "message",
    id: `r-${id}`,
    parentId: id === "b" ? "a" : "r-b",
    message: { role: "toolResult", toolCallId: id, isError, content: [] },
  });
  writeFileSync(
    file,
    [
      line({ type: "session", version: 3, id: "s", cwd }),
      line({
        type: "message",
        id: "u",
        parentId: null,
        message: { role: "user", content: "go", timestamp: Date.now() },
      }),
      line({
        type: "message",
        id: "a",
        parentId: "u",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            call("b", "read", { path: "b.ts" }),
            call("c", "bash", { command: "npm run deploy" }),
            call("d", "edit", { path: "src/a.ts" }),
          ],
        },
      }),
      // The read finished, the edit was aborted, the command never reported.
      line(result("b", false)),
      line({ ...result("d", true), parentId: "r-b" }),
      "",
    ].join("\n"),
  );
}

test("a comrade continued after an interrupted run first reads what may or may not have run", async (t) => {
  const { call, followUp, remember, cwd } = fixture(t, "echo");
  remember(await call({ task: "Deploy it", wait: true }));
  const conversation = join(cwd, "parent.comrades", "comrade-1.jsonl");
  partialAnswer(conversation, cwd);
  const hours = Date.now() / 1000 - 2 * 3600;
  utimesSync(conversation, hours, hours);
  const echoed = JSON.parse(answer((await followUp({ task: "Carry on", to: 1 }, "on")).result));
  assert.match(
    echoed.task,
    new RegExp(
      `^\\[Your previous run was interrupted before it finished\\. These calls had not finished cleanly when it stopped, so each may or may not have taken effect: \`\\$ npm run deploy\`, \`Edit ${join(cwd, "src/a.ts").replaceAll("/", "\\/")}\`\\. Check what they did before repeating any that change files or run commands\\. That was 2h 0m \\d+s ago, so files may have changed since\\.\\]\\n\\nCarry on$`,
      "u",
    ),
  );
});

test("a run is interrupted when its last reply asked for tools or was aborted", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comrade-cut-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "c.jsonl");
  const write = (...messages: object[]) =>
    writeFileSync(
      file,
      messages
        .map((message, index) =>
          JSON.stringify({
            type: "message",
            id: `${index}`,
            parentId: index ? `${index - 1}` : null,
            message,
          }),
        )
        .join("\n"),
    );
  const user = { role: "user", content: "go" };
  assert.equal(interruption(join(dir, "missing.jsonl")), undefined);
  write(user);
  assert.deepEqual(interruption(file)?.calls, [], "its task came, and no reply yet");
  write(user, { role: "assistant", stopReason: "stop", content: [] });
  assert.equal(interruption(file), undefined, "finished");
  write(user, { role: "assistant", stopReason: "length", content: [] });
  assert.equal(interruption(file), undefined, "ended by its output limit, not interrupted by Pi");
  write(user, { role: "assistant", stopReason: "aborted", content: [] });
  assert.deepEqual(interruption(file)?.calls, [], "aborted while it wrote");
  const reply = {
    role: "assistant",
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: "x", name: "ls", arguments: { path: "/tmp" } }],
  };
  write(user, reply, { role: "toolResult", toolCallId: "x", isError: false, content: [] });
  assert.deepEqual(interruption(file)?.calls, [], "between turns, with every call answered");
  write(user, reply);
  assert.deepEqual(interruption(file)?.calls, ["List /tmp"]);
  // Pi stopped mid-call: it aborts the calls, then the reply it was about to request.
  const two = {
    ...reply,
    content: [
      { type: "toolCall", id: "r", name: "read", arguments: { path: "/etc/hosts" } },
      { type: "toolCall", id: "s", name: "bash", arguments: { command: "sleep 30" } },
    ],
  };
  const aborted = (id: string, text: string) => ({
    role: "toolResult",
    toolCallId: id,
    isError: true,
    content: [{ type: "text", text }],
  });
  const empty = { role: "assistant", stopReason: "aborted", content: [] };
  write(user, two, aborted("r", "Operation aborted"), aborted("s", "Command aborted"), empty);
  assert.deepEqual(interruption(file)?.calls, ["Read /etc/hosts", "$ sleep 30"]);
  // A call the aborted reply was still writing never ran.
  const writing = {
    ...empty,
    content: [{ type: "toolCall", id: "w", name: "bash", arguments: {} }],
  };
  write(user, reply, { role: "toolResult", toolCallId: "x", isError: false, content: [] }, writing);
  assert.deepEqual(interruption(file)?.calls, []);
  // A line cut short by a killed process is skipped.
  write(user, reply);
  writeFileSync(file, `${readFileSync(file, "utf8")}\n{"type":"mess`);
  assert.deepEqual(interruption(file)?.calls, ["List /tmp"]);

  // A failed request Pi was retrying, and the entries Pi writes beside messages.
  write(
    user,
    reply,
    { role: "toolResult", toolCallId: "x", isError: false, content: [] },
    {
      role: "assistant",
      stopReason: "error",
      content: [],
    },
  );
  writeFileSync(
    file,
    `${readFileSync(file, "utf8")}\n${JSON.stringify({ type: "context_edit", id: "e", parentId: "3" })}\n${JSON.stringify({ type: "message", id: "c", parentId: "e", message: { role: "custom", content: "x" } })}`,
  );
  assert.deepEqual(interruption(file)?.calls, [], "interrupted while Pi retried");

  // A run that finished: its answer, from the messages since it started.
  write(
    { ...user, timestamp: 1000 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "old" }] },
    { ...user, timestamp: 5000 },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "y", name: "read", arguments: {} }],
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { total: 0.1 },
      },
    },
    { role: "toolResult", toolCallId: "y", isError: false, content: [] },
    {
      role: "assistant",
      stopReason: "stop",
      provider: "p",
      model: "m",
      content: [{ type: "text", text: "new" }],
      usage: {
        input: 4,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 9,
        cost: { total: 0.2 },
      },
    },
  );
  const done = finished(file, 4000);
  assert.equal(done?.text, "new");
  assert.equal(done?.turns, 2);
  assert.equal(done?.calls, 1);
  assert.equal(done?.usage.output, 7);
  assert.equal(done?.model, "p/m");
  assert.equal(finished(file, 9000), undefined, "nothing asked since");

  assert.equal(
    interruptionNote(undefined),
    "[Your previous run was interrupted before it finished.]",
  );
  assert.equal(
    interruptionNote({ calls: ["$ make"], saved: 0 }, "it was stopped", 60_000),
    "[Your previous run was interrupted before it finished: it was stopped. These calls had not finished cleanly when it stopped, so each may or may not have taken effect: `$ make`. Check what they did before repeating any that change files or run commands.]",
  );
});

const view = await load<typeof import("../view.ts")>("../view.ts", import.meta.url);
const { lastSaid } = await load<typeof import("../run.ts")>("../run.ts", import.meta.url);
const { cleanTitle } = await load<typeof import("../request.ts")>("../request.ts", import.meta.url);
const { thoughts, lastTitle } = await load<typeof import("../thoughts.ts")>(
  "../thoughts.ts",
  import.meta.url,
);

test("a background comrade has a line in the widget above the editor until its answer is in", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { call, widgets, delivered, entries, pi, ctx, comrades } = fixture(t, "echo");
  const result = await call({
    task: "#scenario hang\nSurvey",
    title: "Survey the parser",
  });
  const factory = widgets.at(-1);
  assert(factory, "set when a background comrade starts");
  let requested = 0;
  const widget = factory({ requestRender: () => requested++ }, themes.theme);
  const first = render(widget, 80);
  // One column in, as Pi's own lines are.
  assert.match(first, /^ • #1 {2}Survey the parser {2}starting {2,}\$0\.00 · 0s$/u);
  assert.equal(tui.visibleWidth(first), 79, "its cost and clock at the right");
  // Its clock ticks once a second.
  t.mock.timers.tick(1000);
  assert.equal(requested, 1);
  assert.match(render(widget, 80), / {2}\$0\.00 · 1s$/u);
  // Narrow, what it is doing goes first, then the title shrinks; the clock stays.
  assert.match(render(widget, 50), /^ • #1 {2}Survey the parser {2,}\$0\.00 · 1s$/u);
  assert.match(render(widget, 30), /^ • #1 {2}Survey th… {2}\$0\.00 · 1s$/u);
  // Narrower, the title goes, then the cost; the clock stays.
  assert.match(render(widget, 20), /^ • #1 {2,}\$0\.00 · 1s$/u);
  assert.match(render(widget, 12), /^ • #1 {2,}1s$/u);
  for (const width of [80, 50, 30, 20, 12]) {
    assert(tui.visibleWidth(render(widget, width)) < width, `fits ${width} columns`);
  }
  t.mock.timers.reset();
  await comrades({ stop: [1] });
  assert.equal(widgets.at(-1), undefined, "gone once none runs");

  // A finished one stays, its answer queued, until the session holds it.
  const finished = fixture(t, "echo");
  await finished.call({ task: "Quick" });
  const [message] = await finished.delivered(1);
  const line = finished.widgets.at(-1)?.({ requestRender() {} }, themes.theme);
  assert.match(
    render(line, 80),
    /^ ✓ #1 {2}Quick {2}finished · answer queued {2,}\$0\.02 · \d+s$/u,
  );
  finished.entries.push(saved(message));
  await finished.pi.event("agent_settled", { aborted: false }, finished.ctx);
  assert.equal(finished.widgets.at(-1), undefined);
  void result;
  void delivered;
  void entries;
  void pi;
  void ctx;
});

test("the comrades tool lists runs whose answers are on their way, so none seems lost", async (t) => {
  const { call, delivered, comrades, entries, pi, ctx } = fixture(t, "echo");
  await call({ task: "Quick" });
  const [message] = await delivered(1);
  // Ended, its answer sent but not yet in the session: queued behind the agent's calls.
  const listing = await comrades({});
  assert.match(
    text(listing),
    /^#1 · Quick · finished, its answer on its way as a \[comrade #1 …\] message · \$0\.02 · \d/u,
  );
  const value = listing.structuredContent as {
    running: unknown[];
    ended: { number: number; title: string; ending: string; cost: number; seconds: number }[];
  };
  assert.deepEqual(value.running, []);
  assert.deepEqual(
    value.ended.map(({ number, title, ending }) => ({ number, title, ending })),
    [{ number: 1, title: "Quick", ending: "finished" }],
  );
  // Once the session holds the answer, nothing is left to list.
  entries.push(saved(message));
  await pi.event("agent_settled", { aborted: false }, ctx);
  assert.equal(text(await comrades({})), "No background comrades are running.");

  const failed = fixture(t, "error");
  await failed.call({ task: "Doomed" });
  await failed.delivered(1);
  assert.match(text(await failed.comrades({})), /^#1 · Doomed · failed, its answer on its way /u);
});

test("no widget where no one could see it", async (t) => {
  holdOpen(t);
  const { call, widgets, delivered } = fixture(t, "echo", { mode: "rpc" });
  await call({ task: "✓" });
  await delivered(1);
  assert.deepEqual(widgets, []);
});

test("a delivered answer's row shows the task its start row was given, and opens on a click", async (t) => {
  const { call, delivered, renderers, entries } = fixture(t, "echo");
  const task = Array.from({ length: 9 }, (_, i) => `step ${i + 1}`).join("\n");
  const result = await call({ task, title: "Many steps" });
  const [message] = await delivered(1);
  entries.push(
    fake<SessionEntry>({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call", name: "comrade", arguments: { task } }],
      },
    } as never),
    startRow(result),
  );
  const renderer = renderers.get("comrade");
  assert(renderer);
  const component = renderer(
    { ...message[0], role: "custom", display: true, timestamp: 0, details: delivery(message) },
    { expanded: false, outputPad: 0, keyHint: () => "", keyText: () => "" },
    themes.theme,
  );
  assert(component?.handleMouse);
  assert.match(render(component), /^✓ Comrade #1 {2}Many steps {2}\$0\.02 · [\d.]+s ▸$/u);
  component.handleMouse({ type: "click", button: "left", x: 0, y: 0 } as never);
  const opened = render(component).split("\n");
  assert.match(opened[0], /▾$/u);
  // Its first six lines, then a toggle for the rest.
  const toggle = opened.indexOf("  … 3 more lines ▸");
  assert.deepEqual(opened.slice(toggle - 6, toggle), [
    "  │ step 1",
    "  │ step 2",
    "  │ step 3",
    "  │ step 4",
    "  │ step 5",
    "  │ step 6",
  ]);
  component.handleMouse({ type: "click", button: "left", x: 2, y: toggle } as never);
  assert.match(render(component), /│ step 9\n {2}show fewer lines ▴/u);
});

test("a running row says the call it runs and the last complete thing its comrade said", () => {
  const theme = themes.theme;
  const card = {
    title: "Review parser error paths",
    model: "anthropic/claude-opus-5-5",
    thinking: "xhigh",
    tools: ["read"],
    turns: 3,
    calls: 7,
    usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.12 } },
    activity: { state: "thinking" as const, since: 0, turn: 4 },
    said: "parseList swallows the error that parseBlock rethrows.",
    work: {
      tallies: [{ kind: "read" as const, calls: 7, failed: 0, files: 5, added: 0, removed: 0 }],
      rows: [],
      omitted: 0,
      recent: [
        { kind: "read" as const, status: "success" as const, label: "Read /src/a.ts" },
        {
          kind: "command" as const,
          status: "error" as const,
          label: "$ npm test",
          error: "exit code 1",
        },
        { kind: "read" as const, status: "running" as const, label: "Reading /src/b.ts" },
      ],
    },
  };
  const look = {
    phase: "running" as const,
    task: "Review it",
    expanded: false,
    id: 3,
    spinner: "⠋",
    durationMs: 61_000,
  };
  assert.equal(
    render(new view.RowView(rethrow, look, card, "", theme, 1, { row() {} })),
    [
      " ⠋ Comrade #3  Review parser error paths  $0.12 · 1m 1s ▸",
      "   ⠋ Reading /src/b.ts",
      "   parseList swallows the error that parseBlock rethrows.",
    ].join("\n"),
  );
  // With nothing said yet, its tokens.
  const { said: _said, ...quiet } = card;
  assert.match(
    render(new view.RowView(rethrow, look, quiet, "", theme, 1)),
    /\n {3}⠋ Reading \/src\/b\.ts\n {3}↑1\.0k ↓100$/u,
  );
  // Between calls, what it waits on, over what it said, kept from an earlier turn, dimmer.
  const ended = {
    ...card,
    saidBefore: true,
    work: { ...card.work, recent: card.work.recent.slice(0, 2) },
  };
  const waiting = {
    ...ended,
    activity: { state: "waiting" as const, since: Date.now() - 61_500, turn: 5 },
  };
  const lines = new view.RowView(rethrow, look, waiting, "", theme, 1).render(120);
  assert.deepEqual(lines.slice(1).map(tui.stripTerminalSequences), [
    "   waiting 1m 1s",
    "   parseList swallows the error that parseBlock rethrows.",
  ]);
  const fresh = new view.RowView(rethrow, look, { ...waiting, saidBefore: false }, "", theme, 1);
  assert.notEqual(fresh.render(120)[2], lines[2], "a sentence from this turn is brighter");
  // A retry, in the warning colour, in place of what it waits on.
  const retrying = {
    ...ended,
    activity: { state: "retrying" as const, since: 0, detail: "1/3 · 529" },
  };
  assert.match(
    render(new view.RowView(rethrow, look, retrying, "", theme, 0)),
    /\n {2}retrying · 1\/3 · 529\n {2}parseList/u,
  );
  // While the words it is writing show below, the line above sums up its calls, not "writing".
  const writing = {
    ...ended,
    saidBefore: false,
    activity: { state: "writing" as const, since: 0, turn: 5 },
  };
  assert.match(
    render(new view.RowView(rethrow, look, writing, "", theme, 0)),
    /\n {2}✓ Explored 5 files\n/u,
  );
});

test("a running row names only what lasts, and changes at most once a second", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const theme = themes.theme;
  interface State {
    state: "waiting" | "calling" | "running";
    detail?: string;
    since?: number;
  }
  const card = ({ since = Date.now(), ...activity }: State) => {
    const running = activity.state === "running";
    return {
      title: "Review",
      model: "anthropic/claude-opus-5-5",
      thinking: "xhigh",
      tools: ["read"],
      turns: 2,
      calls: 1,
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.12 } },
      activity: { ...activity, since },
      work: {
        tallies: [{ kind: "read" as const, calls: 1, failed: 0, files: 1, added: 0, removed: 0 }],
        rows: [],
        omitted: 0,
        recent: [
          {
            kind: "read" as const,
            status: running ? ("running" as const) : ("success" as const),
            label: running ? "Reading /src/a.ts" : "Read /src/a.ts",
          },
        ],
      },
    };
  };
  const look = { phase: "running" as const, task: "x", id: 3, durationMs: 0 };
  const closed = { ...look, expanded: false };
  const opened = { ...look, expanded: true };
  const row = new view.RowView(rethrow, closed, card({ state: "waiting" }), "", theme, 0);
  const open = new view.RowView(rethrow, opened, card({ state: "waiting" }), "", theme, 0);
  // The line under the header, collapsed, and the last line, expanded, at a spinner's frame.
  const doing = (state: State, spinner = "⠋") => {
    const next = card(state);
    const shut = row.update({ ...closed, spinner }, next, "", theme, 0).render(120);
    const whole = open.update({ ...opened, spinner }, next, "", theme, 0).render(120);
    return [shut[1], whole.at(-1) ?? ""].map(tui.stripTerminalSequences);
  };
  const calls = ["  ✓ Explored 1 file", "  │ x"];
  // Until what it does has lasted two seconds, what its calls came to, and nothing expanded.
  let since = Date.now();
  assert.deepEqual(doing({ state: "waiting", since }), calls);
  t.mock.timers.tick(2000);
  assert.deepEqual(doing({ state: "waiting", since }), ["  waiting 2s", "  waiting 2s"]);
  t.mock.timers.tick(3000);
  assert.deepEqual(doing({ state: "waiting", since }), ["  waiting 5s", "  waiting 5s"]);
  // Quick calls and the waits between them leave it there.
  assert.deepEqual(doing({ state: "calling", detail: "read" }), calls);
  t.mock.timers.tick(50);
  assert.deepEqual(doing({ state: "running" }), calls);
  t.mock.timers.tick(50);
  assert.deepEqual(doing({ state: "waiting" }), calls);
  // A call that lasts is named, and drawn as it is now while held: its spinner turns, and once it
  // has ended, it says so.
  since = Date.now();
  t.mock.timers.tick(2000);
  assert.deepEqual(doing({ state: "running", since }, "⠙"), ["  ⠙ Reading /src/a.ts", "  │ x"]);
  t.mock.timers.tick(50);
  assert.equal(doing({ state: "running", since }, "⠹")[0], "  ⠹ Reading /src/a.ts");
  t.mock.timers.tick(50);
  assert.equal(doing({ state: "waiting" }, "⠸")[0], "  ✓ Read /src/a.ts");
  t.mock.timers.tick(1000);
  assert.deepEqual(doing({ state: "waiting", since: Date.now() - 1100 }), calls);
  // A state that ends just after it shows stays a second, rather than flash by.
  t.mock.timers.tick(1000);
  since = Date.now() - 2000;
  assert.deepEqual(doing({ state: "waiting", since }), ["  waiting 2s", "  waiting 2s"]);
  t.mock.timers.tick(50);
  assert.deepEqual(doing({ state: "calling", detail: "read" }), ["  waiting 2s", "  waiting 2s"]);
  t.mock.timers.tick(1000);
  assert.deepEqual(doing({ state: "calling", detail: "read" }), calls);
});

test("a running row shows the newest of what it said when not all of it fits", () => {
  assert.equal(view.fitted("I read it. Now the lexer.", 40), "I read it. Now the lexer.");
  assert.equal(
    view.fitted("I read the parser. Next the lexer, then the tests.", 34),
    "Next the lexer, then the tests.",
  );
  assert.equal(
    tui.stripTerminalSequences(view.fitted("One very long sentence about the parser.", 20)),
    "One very long sente…",
  );
});

test("an open row shows its task, then its work in order, mirage's rows among it", () => {
  const theme = themes.theme;
  const clicks: { x: number; y: number }[] = [];
  // Mirage's rows for a group of calls, as the nested rows service returns them.
  const rows = {
    render: () => ["⠋ Run 2 commands ▸"],
    invalidate() {},
    handleMouse: (event: { x: number; y: number }) => {
      clicks.push({ x: event.x, y: event.y });
      return { handled: true };
    },
  };
  const blocks: import("../view.ts").Block[] = [
    { kind: "thinking", text: "**The parser first**" },
    { kind: "text", text: "Reading the **parser**." },
    { kind: "call", row: { kind: "read", status: "success", label: "Read /src/a.ts" } },
    { kind: "message", text: "Also the lexer" },
    { kind: "rows", component: rows, calls: 2, running: 2 },
  ];
  const card = {
    title: "Review parser error paths",
    model: "anthropic/claude-opus-5-5",
    thinking: "xhigh",
    tools: ["read"],
    turns: 3,
    calls: 3,
    usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.12 } },
    activity: { state: "running" as const, since: 0, turn: 4 },
  };
  const look = {
    phase: "running" as const,
    task: "Review it",
    expanded: true,
    id: 3,
    spinner: "⠋",
    durationMs: 61_000,
    blocks,
  };
  const row = new view.RowView(rethrow, look, card, "", theme, 1);
  assert.equal(
    render(row),
    [
      " ⠋ Comrade #3  Review parser error paths  $0.12 · 1m 1s ▾",
      "",
      "   │ Review it",
      "",
      "   The parser first",
      "",
      "   Reading the parser.",
      "",
      "   ✓ Read /src/a.ts",
      "",
      "   │ Also the lexer",
      "",
      "   ⠋ Run 2 commands ▸",
    ].join("\n"),
  );
  // A click on mirage's rows is theirs, where they sit in the row.
  assert.deepEqual(row.handleMouse({ type: "click", button: "left", x: 5, y: 12 } as never), {
    handled: true,
  });
  assert.deepEqual(clicks, [{ x: 2, y: 0 }]);
  // Elsewhere, Pi's to open and close the row.
  assert.equal(row.handleMouse({ type: "click", button: "left", x: 5, y: 6 } as never), undefined);
  // Closed, it says the calls it runs, mirage's line for them without its caret, as a click
  // there opens the comrade, not the group.
  assert.equal(
    render(new view.RowView(rethrow, { ...look, expanded: false }, card, "", theme, 1)),
    [
      " ⠋ Comrade #3  Review parser error paths  $0.12 · 1m 1s ▸",
      "   ⠋ Run 2 commands",
      "   ↑1.0k ↓100",
    ].join("\n"),
  );
});

test("what a comrade said is its last complete sentence or line, without Markdown's marks", () => {
  assert.equal(lastSaid("Reading the parser now"), undefined, "half a sentence");
  assert.equal(lastSaid("I read it. Now the lex"), "I read it.");
  assert.equal(lastSaid("I read it. All good: the not"), "I read it.", "a colon mid-line");
  assert.equal(lastSaid("I read it. Three issues:\n1. The"), "I read it. Three issues:");
  assert.equal(lastSaid("First line\n**Second** line\nthird, unfinished"), "Second line");
  assert.equal(lastSaid("## Plan\n- check `parse()` callers\n"), "check parse() callers");
  assert.equal(lastSaid("Done", true), "Done", "a whole text ends complete");
  assert.equal(lastSaid(`${"x".repeat(300)}. `)?.length, 200);
});

test("a titled thought is a line that is wholly bold, then its paragraphs up to the next", () => {
  // As Gemini streams its thinking: each thought a title, then a paragraph.
  const gemini =
    "**Counting Matrices**\n\nI'm deriving a closed form.\n\n**Verifying `n=3`**\n\nIt holds.";
  assert.deepEqual(thoughts(gemini), [
    { title: "Counting Matrices", body: "I'm deriving a closed form." },
    { title: "Verifying n=3", body: "It holds." },
  ]);
  // A title straight after another has no paragraph; what precedes the first belongs to none.
  assert.deepEqual(thoughts("Preamble.\n**One**\n**Two**\nWords."), [
    { title: "One", body: "" },
    { title: "Two", body: "Words." },
  ]);
  // Not titles: prose (Anthropic's thinking), and bold within a line, as in a list that Gemini's
  // summarizer sometimes leaks.
  assert.deepEqual(thoughts("I'm checking the parser. Then the lexer."), []);
  assert.deepEqual(
    thoughts("Thinking Process:\n\n1.  **Analyze the Request:**\n    *   **Goal:** Sum up."),
    [],
  );
  assert.deepEqual(thoughts("**Bold** and **more**\n"), []);
  // Streaming, a title counts once its line has ended.
  assert.equal(lastTitle("**Counting Matr"), undefined);
  assert.equal(lastTitle("**Counting Matrices**"), undefined, "its line may go on");
  assert.equal(lastTitle("**Counting Matrices**\n\nI'm deri"), "Counting Matrices");
  assert.equal(lastTitle(`${gemini}\n`), "Verifying n=3");
  assert.equal(lastTitle(`**${"x".repeat(300)}**\n`)?.length, 200);
});

test("an open row draws its comrade's thinking as Pi draws its own, in Pi's style for thinking", () => {
  const theme = themes.theme;
  const blocks: import("../view.ts").Block[] = [
    { kind: "text", text: "Starting." },
    { kind: "thinking", text: "**Counting**\n\nCounting in words." },
    { kind: "call", row: { kind: "read", status: "success", label: "Read /src/a.ts" } },
  ];
  const look = { phase: "finished" as const, task: "x", expanded: true, blocks };
  const row = new view.RowView(rethrow, look, undefined, "", theme, 0);
  assert.deepEqual(render(row).split("\n").slice(4), [
    "  Starting.",
    "",
    "  Counting",
    "",
    "  Counting in words.",
    "",
    "  ✓ Read /src/a.ts",
  ]);
  // In the colour and italics Pi gives its own thinking.
  const drawn = row.render(80).find((line) => line.includes("Counting in words.")) ?? "";
  assert(drawn.includes(theme.italic(theme.fg("thinkingText", "Counting in words."))), drawn);
});

test("a title is one line of at most 60 characters", () => {
  assert.equal(cleanTitle("  Review\nthe   parser  "), "Review the parser");
  assert.equal(cleanTitle(" "), undefined);
  assert.equal(cleanTitle("x".repeat(80))?.length, 60);
});

test("a new comrade's title names its row, and a follow-up keeps it unless given another", async (t) => {
  const { call, followUp, remember } = fixture(t, "echo");
  const first = await call({ task: "x", title: "Map the lexer", wait: true });
  assert.equal(details(first).title, "Map the lexer");
  remember(first);
  const kept = await followUp({ task: "more", to: 1 }, "kept");
  assert.equal(details(kept.started).title, "Map the lexer");
  assert.equal(details(kept.result).title, "Map the lexer");
  remember(kept.started);
  const renamed = await followUp({ task: "now tests", to: 1, title: "Map the tests" }, "renamed");
  assert.equal(details(renamed.started).title, "Map the tests");
  assert.equal(details(renamed.result).title, "Map the tests");
});

/** A finished comrade's row, opened, as Pi draws it. */
const opened = (tool: Tool, result: Result, task: string) =>
  tool.renderResult?.(
    result,
    { expanded: true, isPartial: false },
    themes.theme,
    fake<RenderContext>({
      args: { task },
      state: {},
      toolCallId: "call",
      isPartial: false,
      expanded: true,
      isError: false,
      durationMs: 1000,
      invalidate() {},
    }),
  );

test("an opened row shows its comrade's thinking as the thread shows thinking, by Ctrl+T", async (t) => {
  const { tool, call, settings } = fixture(t, "work", { settings: { hideThinkingBlock: true } });
  const row = opened(tool, await call({ task: "Check the notes", wait: true }), "Check the notes");
  const hidden = render(row);
  assert(hidden.includes("Reading the notes."), hidden);
  assert(!hidden.includes("Notes first") && !hidden.includes("untitled musing"), hidden);
  // Ctrl+T: Pi changes its setting and draws a frame, rendering no tool afresh. All of the
  // thinking shows, titled or not, as Pi shows its own.
  settings.hideThinkingBlock = false;
  await Promise.resolve();
  assert.match(
    render(row),
    /\n {2}Notes first\n\n {2}The notes come first\.\n\n {2}Reading the notes\.\n\n {2}✓ Read \/tmp\/notes\.md\n\n {2}The listing is untitled musing\.\n\n {2}\$ cd \/tmp && …\n/u,
  );
  settings.hideThinkingBlock = true;
  await Promise.resolve();
  assert.equal(render(row), hidden);
});

test("without mirage, a comrade's calls are a row each, in mirage's words", async (t) => {
  const { tool, call } = fixture(t, "work", { settings: { hideThinkingBlock: true } });
  const result = await call({ task: "Check the notes", title: "Check notes", wait: true });
  assert.match(
    render(opened(tool, result, "Check the notes")),
    /\n\n {2}✓ Read \/tmp\/notes\.md\n {2}\$ cd \/tmp && …\n {2}\$ false \(exit code: 1\)\n\n {2}All good/u,
  );
});

test("after a restart, an opened row reads what its comrade did from its conversation", async (t) => {
  const first = fixture(t, "work");
  const started = await first.call({ task: "Check the notes" });
  const [message] = await first.delivered(1);
  const foreground = await first.call(
    { task: "Check again", wait: true },
    undefined,
    undefined,
    "again",
  );
  // Pi opened again: nothing in memory, the session's entries and the comrades' conversations.
  const again = fixture(t, "echo", {
    entries: [startRow(started), saved(message), startRow(foreground, "again")],
  });
  const renderer = again.renderers.get("comrade");
  assert(renderer);
  const answer = render(
    renderer(
      { ...message[0], role: "custom", display: true, timestamp: 0, details: delivery(message) },
      { expanded: true, outputPad: 0, keyHint: () => "", keyText: () => "" },
      themes.theme,
    ),
  );
  assert.match(
    answer,
    /▾\n\n {2}│ Check the notes\n\n {2}Notes first\n\n {2}The notes come first\.\n\n {2}Reading the notes\.\n\n {2}✓ Read \/tmp\/notes\.md\n/u,
  );
  // A foreground row, its run alone, though its comrade's conversation holds others.
  const row = render(
    again.tool.renderResult?.(
      foreground,
      { expanded: true, isPartial: false },
      themes.theme,
      fake<RenderContext>({
        args: { task: "Check again" },
        state: {},
        toolCallId: "again",
        isPartial: false,
        expanded: true,
        isError: false,
        durationMs: 1000,
        invalidate() {},
      }),
    ),
  );
  assert.match(row, /▾\n\n {2}│ Check again\n\n {2}Notes first\n/u);
  assert.equal(row.match(/Reading the notes/gu)?.length, 1);
});

test("a running row says its comrade's latest thought title, never its thinking's words", async (t) => {
  for (const hide of [true, false]) {
    const { tool, call, updates } = fixture(t, "thinks", { settings: { hideThinkingBlock: hide } });
    const lines: string[] = [];
    await call({ task: "Plan it", wait: true }, undefined, () => {
      const update = updates.at(-1);
      if (update) {
        lines.push(progressOf(tool, update));
      }
    });
    const hidden = `thinking hidden: ${hide}`;
    assert(
      lines.some((line) => line.endsWith("| Planning the reply")),
      `${hidden}\n${lines.join("\n")}`,
    );
    assert(!lines.some((line) => line.includes("The plan is")), hidden);
  }
});

test("a row that did not succeed says why once opened, its header alone until then", () => {
  const theme = themes.theme;
  const note = `Tool "grep" is not active here, so a comrade cannot have it. Active: ${Array.from({ length: 30 }, (_, i) => `tool${i}`).join(", ")}.`;
  const look = { phase: "failed" as const, task: "x", title: "Review", expanded: false, note };
  assert.equal(
    render(new view.RowView(rethrow, look, undefined, "", theme, 0), 60),
    "✗ Comrade  Review  failed ▸",
  );
  const open = render(
    new view.RowView(rethrow, { ...look, expanded: true }, undefined, "", theme, 0),
    60,
  );
  assert.match(open, /▾\n {2}Tool "grep" is not active here, so a comrade cannot have/u);
  assert(open.includes("tool29."), "whole once opened");
  // A lost run's row never opens: it says why at once.
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const card = { model: "", thinking: "", tools: [], turns: 0, calls: 0, usage, reason: "Gone." };
  const lost = { phase: "lost" as const, task: "x", title: "Review", expanded: false };
  assert.equal(
    render(new view.RowView(rethrow, lost, card, "", theme, 0), 60),
    "✗ Comrade  Review  lost\n  Gone.",
  );
});

test("an open row shows its latest work, and the rest on a click", () => {
  const theme = themes.theme;
  const blocks = Array.from({ length: 30 }, (_, i) => ({
    kind: "text" as const,
    text: `Step ${i}.`,
  }));
  const look = { phase: "finished" as const, task: "x", expanded: true, blocks };
  const toggled: string[] = [];
  const toggles = { earlier: () => void toggled.push("earlier") };
  const row = new view.RowView(rethrow, look, undefined, "", theme, 0, toggles);
  const lines = render(row).split("\n");
  const toggle = lines.indexOf("  … 6 earlier ▸");
  assert(toggle > 0, lines.join("\n"));
  assert(
    !lines.includes("  Step 5.") && lines.includes("  Step 6.") && lines.includes("  Step 29."),
  );
  assert.deepEqual(row.handleMouse({ type: "click", button: "left", x: 4, y: toggle } as never), {
    handled: true,
  });
  assert.deepEqual(toggled, ["earlier"]);
  const all = render(
    new view.RowView(rethrow, { ...look, earlierExpanded: true }, undefined, "", theme, 0, toggles),
  );
  assert(all.includes("  show only the latest ▴") && all.includes("  Step 0."));
});

test("a running group of one call is named as that call, not as mirage's group", () => {
  const theme = themes.theme;
  const rows = { render: () => ["✓ Ran 1 command ▸"], invalidate() {} };
  const last = {
    kind: "command" as const,
    status: "error" as const,
    label: "$ cd /src && …",
    code: "2",
  };
  const card = {
    model: "m",
    thinking: "off",
    tools: [],
    turns: 1,
    calls: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    activity: { state: "running" as const, since: 0 },
  };
  const look = {
    phase: "running" as const,
    task: "x",
    expanded: false,
    spinner: "⠋",
    blocks: [{ kind: "rows" as const, component: rows, calls: 1, running: 0, last }],
  };
  const row = new view.RowView(rethrow, look, card, "", theme, 0);
  assert.match(render(row), /\n {2}\$ cd \/src && … \(exit code: 2\)\n/u);
  // A command's dollar is bold, as mirage draws it, red as it failed.
  assert(row.render(120)[1]?.includes(paint(theme, "red", theme.bold("$"))));
});

test("control bytes in what a comrade thought, or in a title, never reach the terminal", (t) => {
  const theme = themes.theme;
  const bad = "Clear\x1b[2J the\tscreen\x07 \x1b]0;title\x07now.";
  const block = { kind: "thinking" as const, text: `**${bad}**\n\n${bad}` };
  const look = { phase: "finished" as const, task: "x", expanded: true, blocks: [block] };
  const lines = new view.RowView(rethrow, look, undefined, "", theme, 0).render(80);
  for (const line of lines) {
    for (const bad of ["\x1b[2J", "\x07", "\t", "\x1b]0;"]) {
      assert(!line.includes(bad), JSON.stringify(line));
    }
  }
  const { tool } = fixture(t, "echo");
  const args = { title: "Bad\x1b[2J\ntitle", task: "x" };
  const drawn = tool.renderCall?.(
    args,
    theme,
    fake<RenderContext>({ args, state: {}, toolCallId: "c", argsComplete: false, invalidate() {} }),
  );
  const [header, ...rest] = drawn?.render(80) ?? [];
  assert.equal(rest.length, 0);
  assert(!header?.includes("\x1b[2J") && !header?.includes("\n"), JSON.stringify(header));
});

test("an opened row shows its own run of a conversation, not the run next to it", (t) => {
  const file = join(fixture(t, "echo").cwd, "comrade-1.jsonl");
  let parentId: string | null = null;
  const message = (role: string, text: string, timestamp: number) => {
    const entry = {
      type: "message",
      id: String(timestamp),
      parentId,
      message: { role, content: [{ type: "text", text }], timestamp },
    };
    parentId = entry.id;
    return JSON.stringify(entry);
  };
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", version: 3, id: "s" }),
      message("user", "one", 1000),
      message("assistant", "ANSWER ONE.", 1500),
      // A follow-up started half a second after the first ended.
      message("user", "two", 2000),
      message("assistant", "ANSWER TWO.", 2500),
    ].join("\n"),
  );
  const texts = (since: number, until?: number) =>
    resume
      .runMessages(file, since, until)
      ?.map((m) => ((m as { content: { text: string }[] }).content[0] ?? { text: "" }).text);
  assert.deepEqual(texts(900, 1600), ["one", "ANSWER ONE."]);
  assert.deepEqual(texts(1900, 2600), ["two", "ANSWER TWO."]);
  // A run refused before its prompt was saved has nothing of its own.
  assert.equal(texts(2700, 2800), undefined);
});

test("a run read from its conversation is kept as lean as a live one", (t) => {
  const file = join(fixture(t, "echo").cwd, "comrade-1.jsonl");
  const image = { type: "image", data: "x".repeat(1000), mimeType: "image/png" };
  const messages = [
    { role: "user", content: [{ type: "text", text: "Look" }, image], timestamp: 1000 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Hm.", thinkingSignature: "s".repeat(1000) },
        { type: "text", text: "Looking.", textSignature: "s" },
        { type: "toolCall", id: "c", name: "read", arguments: {}, thoughtSignature: "s" },
      ],
      timestamp: 1100,
    },
    { role: "toolResult", toolCallId: "c", content: [image], isError: false, timestamp: 1200 },
  ];
  writeFileSync(
    file,
    messages
      .map((message, i) =>
        JSON.stringify({
          type: "message",
          id: `${i}`,
          parentId: i ? `${i - 1}` : null,
          message,
        }),
      )
      .join("\n"),
  );
  const contents = resume
    .runMessages(file, 900)
    ?.map((message) => (message as { content: unknown }).content);
  assert.deepEqual(contents, [
    [{ type: "text", text: "Look" }],
    [
      { type: "thinking", thinking: "Hm." },
      { type: "text", text: "Looking." },
      { type: "toolCall", id: "c", name: "read", arguments: {} },
    ],
    [],
  ]);
});

test("a running background comrade's open start row shows its work after /reload", async (t) => {
  const before = fixture(t, "hang", { sessionId: "reloaded-work" });
  const result = await before.call({ task: "survives" }, undefined, undefined, "s");
  await until(() => records(result)[0]?.phase === "asked");
  before.shutdown("reload");
  const after = fixture(t, "hang", {
    sessionId: "reloaded-work",
    reason: "reload",
    entries: [startRow(result, "s")],
  });
  t.after(() => after.comrades({ stop: [1] }));
  await until(() => {
    const row = render(
      after.tool.renderResult?.(
        result,
        { expanded: true, isPartial: false },
        themes.theme,
        fake<RenderContext>({
          args: { task: "survives" },
          state: {},
          toolCallId: "s",
          isPartial: false,
          expanded: true,
          isError: false,
          invalidate() {},
        }),
      ),
    );
    return (
      /\n {2}⠋ Reading \/tmp\/forever\.md|\n {2}… Read/u.test(row) || row.includes("forever.md")
    );
  });
});

test("outside the terminal, an answer is not sent again after the agent settles", async (t) => {
  holdOpen(t);
  const { call, delivered, sent, pi, ctx } = fixture(t, "echo", { mode: "rpc" });
  await call({ task: "✓" });
  await delivered(1);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await pi.event("agent_settled", { aborted: true }, ctx);
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 1, "an RPC abort leaves it queued: sending it again doubles it");
});

test("a resumed run reported lost tells its start row so", async (t) => {
  const { started, session } = await cutMidCall(t);
  // Resumed, then interrupted again, a day ago.
  const again = fixture(t, "hang", { entries: [startRow(started)] });
  const [resumed] = again.sent;
  const run = delivery(resumed).run ?? "";
  await until(() => runs.readRuns(session).some((r) => r.run === run && r.phase === "asked"));
  await again.pi.event("session_shutdown", { reason: "quit" }, again.ctx);
  const old = Date.now() - 25 * 3_600_000;
  const file = runs.runsFile(session);
  const records = JSON.parse(readFileSync(file, "utf8")) as { started: number; at: number }[];
  for (const record of records) {
    Object.assign(record, { started: old, at: old });
  }
  writeFileSync(file, JSON.stringify(records));
  utimesSync(session, old / 1000, old / 1000);
  const entries = [startRow(started), saved(resumed)];
  const third = fixture(t, "echo", { entries });
  const [lost] = third.sent;
  assert.equal(delivery(lost).status, "lost");
  assert.equal(delivery(lost).row, "call");
  entries.push(saved(lost));
  const row = render(
    third.tool.renderResult?.(
      started,
      { expanded: false, isPartial: false },
      themes.theme,
      fake<RenderContext>({
        args: { task: "Survey the parser" },
        state: {},
        toolCallId: "call",
        isPartial: false,
        expanded: false,
        isError: false,
        invalidate() {},
      }),
    ),
  );
  assert.match(row, /background · lost/u);
});

test("a run keeps its comrade's messages lean: no images, and long results cut", () => {
  const image = { type: "image" as const, data: "x".repeat(1000), mimeType: "image/png" };
  const prompt = lean(
    fake<Parameters<typeof lean>[0]>({
      role: "user",
      content: [{ type: "text", text: "Look" }, image],
      timestamp: 0,
    }),
  );
  assert.deepEqual((prompt as { content: unknown[] }).content, [{ type: "text", text: "Look" }]);
  // Cut where the cut would split an emoji in two: before it.
  const long = `${"a".repeat(31_999)}😀${"b".repeat(100)}`;
  const result = lean(
    fake<Parameters<typeof lean>[0]>({
      role: "toolResult",
      toolCallId: "r",
      toolName: "read",
      content: [{ type: "text", text: long }, image],
      isError: false,
      timestamp: 0,
    }),
  ) as { content: { type: string; text: string }[] };
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].text, `${"a".repeat(31_999)}\n…`);
});

test("a comrade's message is read only when it is in the shape its row draws", () => {
  const text = { type: "text", text: "Look" };
  const call = { type: "toolCall", id: "c", name: "read", arguments: { path: "a.ts" } };
  for (const message of [
    { role: "user", content: "Look" },
    { role: "user", content: [text, { type: "image", data: "x", mimeType: "image/png" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "Hm." }, text, call] },
    { role: "assistant", content: [] },
    { role: "toolResult", toolCallId: "c", content: [text] },
  ]) {
    assert(isConversationMessage(message), JSON.stringify(message));
  }
  for (const message of [
    null,
    "a message",
    { role: "assistant" },
    { role: "assistant", content: "Look" },
    { role: "user", content: [null] },
    { role: "user", content: ["Look"] },
    { role: "assistant", content: [{ type: "text" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: 1 }] },
    { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
    { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: 1 }] },
    { role: "toolResult", toolCallId: "c", content: [{ type: "image", data: "x" }] },
    { role: "toolResult", content: [text] },
    // Pi's other messages are not a comrade's conversation.
    { role: "custom", content: [text] },
  ]) {
    assert(!isConversationMessage(message), JSON.stringify(message));
  }
  // A part of a type Pi does not declare is kept whole: nothing reads it.
  const novel = { role: "toolResult", toolCallId: "c", content: [{ type: "novel", size: 1 }] };
  assert(isConversationMessage(novel));
  assert.deepEqual(lean(novel), novel);
});

test("messages out of shape from a comrade's Pi are passed over, and its run goes on", async (t) => {
  const { call } = fixture(t, "misshapen");
  const result = await call({ task: "Carry on", wait: true });
  assert.equal(result.isError, undefined);
  assert.equal(answer(result), "Still here.");
  // Only the reply in shape is a turn.
  assert.equal(details(result).turns, 1);
});

test("a row whose saved record is not a run's shows its result's text, not a run", (t) => {
  const { tool } = fixture(t, "echo");
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } };
  const whole = { model: "a/b", thinking: "high", tools: ["read"], turns: 1, calls: 0, usage };
  const row = (details: object) =>
    render(
      tool.renderResult?.(
        fake<Result>({ content: [{ type: "text", text: "What it said." }], details }),
        { expanded: false, isPartial: false },
        themes.theme,
        fake<RenderContext>({
          args: { title: "Check the notes", task: "Check the notes" },
          state: {},
          toolCallId: "call",
          isPartial: false,
          expanded: false,
          isError: false,
          outputPad: 0,
          invalidate() {},
        }),
      ),
    );
  assert.equal(row(whole), "✓ Comrade  Check the notes  $0.01 ▸");
  // Each of these lacks a part that a row reads without asking whether it is there.
  for (const details of [
    { usage },
    { ...whole, tools: undefined },
    { ...whole, tools: [1] },
    { ...whole, turns: "1" },
    { ...whole, usage: { ...usage, cost: {} } },
    { ...whole, usage: null },
  ]) {
    assert.equal(row(details), "✗ Comrade  Check the notes  failed ▸", JSON.stringify(details));
  }
});

test("without mirage, rows ask for it once, not on every draw", async (t) => {
  const { tool, call, pi } = fixture(t, "work");
  let asked = 0;
  pi.events.on("mirage:nested-rows", () => void asked++);
  const result = await call({ task: "Check the notes", wait: true });
  const row = opened(tool, result, "Check the notes");
  for (let i = 0; i < 5; i++) {
    row?.invalidate();
    render(row);
  }
  assert.equal(asked, 1);
});

test("a client that holds Pi open reads each run in the status until the session holds its answer", async (t) => {
  holdOpen(t);
  const { call, delivered, statuses, entries, pi, ctx } = fixture(t, "echo", { mode: "rpc" });
  await call({ task: "✓" });
  const [answer] = await delivered(1);
  // Ended, with its answer on its way: still counted.
  assert.deepEqual(
    statuses.map((status) => status.running),
    [1],
  );
  // Pi takes the answer in: the turn it starts has begun, and the run leaves the count.
  entries.push(saved(answer));
  await pi.event("message_end", { message: { role: "custom", customType: "comrade" } }, ctx);
  await until(() => statuses.at(-1)?.running === 0);
  const [first] = statuses;
  const last = statuses.at(-1);
  assert(last);
  // Usage counts every run this Pi has hosted, so this run's is what it added.
  assert.deepEqual(
    {
      input: last.usage.input - first.usage.input,
      output: last.usage.output - first.usage.output,
      cacheRead: last.usage.cacheRead - first.usage.cacheRead,
      cacheWrite: last.usage.cacheWrite - first.usage.cacheWrite,
      cost: Math.round((last.usage.cost - first.usage.cost) * 1000) / 1000,
    },
    { input: 200, output: 20, cacheRead: 100, cacheWrite: 0, cost: 0.022 },
  );
  // A last status as Pi shuts down, and the usage never went down.
  await pi.event("session_shutdown", { reason: "quit" }, ctx);
  assert.deepEqual(statuses.at(-1), last);
  for (const [i, status] of statuses.entries()) {
    assert(i === 0 || status.usage.cost >= statuses[i - 1].usage.cost);
  }
});

test("a run that ends with its session is counted until Pi exits, and its usage stays", async (t) => {
  holdOpen(t);
  const { call, statuses, pi, ctx } = fixture(t, "hang", { mode: "rpc" });
  await call({ task: "Survey the parser" });
  await call({ task: "Read the docs" });
  assert.deepEqual(
    statuses.map((status) => status.running),
    [1, 2],
  );
  await pi.event("session_shutdown", { reason: "quit" }, ctx);
  assert.equal(statuses.at(-1)?.running, 0);
  for (const [i, status] of statuses.entries()) {
    assert(i === 0 || status.usage.input >= statuses[i - 1].usage.input);
  }
});

test("the status lists each comrade this Pi hosts by number, until the session holds its answer", async (t) => {
  holdOpen(t);
  const { call, comrades, delivered, statuses, entries, pi, ctx } = fixture(t, "hang", {
    mode: "rpc",
  });
  const counts = () =>
    statuses.map((status) => status.running).filter((count, i, all) => count !== all[i - 1]);
  const listed = () =>
    statuses.at(-1)?.comrades.map((comrade) => [comrade.number, comrade.state, comrade.background]);
  await call({ title: "Survey the parser", task: "Survey the parser" });
  await call({ title: "Say it back", task: "#scenario echo\n✓" });
  // #2 has ended, and its answer is on its way: counted, and listed as answered.
  const [answer] = await delivered(1);
  await call({ task: "Read the docs\nThen the tests" });
  // A foreground comrade is listed too, though it is not counted.
  const controller = new AbortController();
  let showing = () => {};
  const shown = new Promise<void>((wake) => {
    showing = wake;
  });
  const foreground = call(
    { title: "", task: "Watch the build\nand report", thinking: "low", wait: true },
    controller.signal,
    () => showing(),
  );
  await shown;
  await call({ title: "Check the lexer", task: "Check the lexer" });
  assert.deepEqual(counts(), [1, 2, 3, 4], "the count as before: background runs alone");
  assert.deepEqual(listed(), [
    [1, "running", true],
    [2, "answered", true],
    [3, "running", true],
    [4, "running", false],
    [5, "running", true],
  ]);
  const [first, said, read, watching] = statuses.at(-1)?.comrades ?? [];
  assert.deepEqual(
    { ...said, seconds: 0 },
    {
      number: 2,
      title: "Say it back",
      doing: "finished",
      model: "anthropic/claude-opus-5-5:xhigh",
      seconds: 0,
      cost: 0.022,
      state: "answered",
      background: true,
    },
  );
  assert.equal(first.title, "Survey the parser");
  assert.equal(read.title, "Read the docs", "untitled: its task's first line");
  assert.equal(watching.title, "Watch the build");
  assert.equal(watching.model, "anthropic/claude-opus-5-5:low");
  for (const comrade of statuses.at(-1)?.comrades ?? []) {
    assert(Number.isInteger(comrade.seconds) && comrade.seconds >= 0);
    assert.match(comrade.doing, /^[^\n]+$/u, "one line");
    assert.equal(typeof comrade.cost, "number");
  }

  // The session holds #2's answer: it leaves the count and the list at once.
  entries.push(saved(answer));
  await pi.event("message_end", { message: { role: "custom", customType: "comrade" } }, ctx);
  await until(() => statuses.at(-1)?.running === 3);
  assert.deepEqual(listed(), [
    [1, "running", true],
    [3, "running", true],
    [4, "running", false],
    [5, "running", true],
  ]);
  // An abort ends the foreground comrade's call, not the comrade: it goes on in the background,
  // counted and listed as such. A run stopped leaves both.
  controller.abort();
  await foreground;
  await until(() => statuses.at(-1)?.running === 4);
  assert.deepEqual(listed(), [
    [1, "running", true],
    [3, "running", true],
    [4, "running", true],
    [5, "running", true],
  ]);
  await comrades({ stop: [4, 5] });
  await until(() => statuses.at(-1)?.running === 2);
  assert.deepEqual(listed(), [
    [1, "running", true],
    [3, "running", true],
  ]);
  // Each comrade at work names its own Pi's process, which runs.
  const pids = (statuses.at(-1)?.comrades ?? []).map((comrade) => comrade.pid);
  assert.equal(new Set(pids).size, 2);
  for (const pid of pids) {
    assert(pid !== undefined && pid !== process.pid && runs.alive(pid), `pid ${pid}`);
  }
  // As Pi shuts down, the last status lists none, and their processes have ended.
  await pi.event("session_shutdown", { reason: "quit" }, ctx);
  assert.deepEqual(statuses.at(-1)?.comrades, []);
  assert(pids.every((pid) => !runs.alive(pid)));
  assert.equal(statuses.at(-1)?.running, 0);
});
