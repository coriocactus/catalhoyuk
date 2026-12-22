// Mirage's unit tests: grouping, wording, spinners, images and clicks, through Pi's renderers.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type {
  Theme,
  ToolDefinition,
  ToolInfo,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { colours, muted } from "../../shared/colours.ts";
import { HISTORY_PAGE, type HistoryPage } from "../../shared/history.ts";
import { OPEN_FILE_EVENT, type OpenFileRequest } from "../../shared/protocol.ts";
import { CONTENT_END } from "../../shared/selection.ts";
import { fake, fakePi } from "../../test/fake-pi.ts";
import { core, loadFuture, themes, tui } from "../../test/pi.ts";
import { assistant as assistantMessage } from "../../test/transcript.ts";
import {
  assistantStart,
  colouredDiff,
  component,
  diffCounts,
  firstText,
  fixture,
  installDisplay,
  internals,
  isImageLine,
  type Message,
  mouse,
  PIXEL_PNG,
  paint,
  plain,
  type Result,
  result,
  root,
  ToolGroups,
  unmark,
  writtenLines,
} from "./fixture.ts";

test("compatibility checks capabilities, not a version allowlist, and warns before native fallback", async (t) => {
  const images = await loadFuture<typeof import("../native-images.ts")>(
    "../native-images.ts",
    import.meta.url,
  );
  t.mock.method(core.ToolExecutionComponent.prototype, "render", () => ["native fallback"]);
  const notices: string[] = [];
  const release = images.installNativeImageSlot((error) => notices.push(error.message));
  try {
    const broken = {
      toolDefinition: images.ownImageRendering({ renderShell: "self" }),
      rendererState: {},
    };
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(core.ToolExecutionComponent.prototype.render.call(broken, 30), [
        "native fallback",
      ]);
    }
    assert.equal(notices.length, 1, "one warning, not one per paint");
    assert.match(notices[0], /Pi 999\.0\.0: image adapter API changed/u);
  } finally {
    release();
  }
  const prototype = core.ToolExecutionComponent.prototype as { render?: unknown };
  const imageRender = prototype.render;
  prototype.render = undefined;
  try {
    assert.throws(
      () => images.installNativeImageSlot(),
      /Pi's render is unavailable to mirage's image adapter/u,
    );
  } finally {
    prototype.render = imageRender;
  }
});

test("without Pi's outputPad, rows render unpadded and warn once", async () => {
  const f = await fixture();
  const slot = f.call("read", "unpadded", { path: "a.txt" });
  slot.context.outputPad = 2;
  slot.redraw();
  assert.match(plain(slot.view), /^ {2}… Reading a\.txt ▸$/u);
  // Pi before 1.1.0 left outputPad out of render contexts.
  delete (slot.context as { outputPad?: number }).outputPad;
  for (let i = 0; i < 2; i++) {
    slot.redraw();
    assert.match(plain(slot.view), /^… Reading a\.txt ▸$/u);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.notices.length, 1, "one warning, not one per render");
  assert.match(String(f.notices[0][0]), /tool render contexts lack outputPad/u);
  assert.equal(f.notices[0][1], "warning");
});

test("palette supplies RGB and indexed colours without losing diff word highlights", (t) => {
  // Pi's chalk styles are disabled when this test's stdout is a pipe.
  t.mock.method(themes.Theme.prototype, "inverse", (text: string) => `\x1b[7m${text}\x1b[27m`);
  const rgb = fake<Theme>({ getColorMode: () => "truecolor" });
  const indexed = fake<Theme>({ getColorMode: () => "256color" });
  for (const [tone, hex] of Object.entries(colours) as [keyof typeof colours, string | number][]) {
    if (typeof hex === "number") {
      // A palette entry is the terminal's own colour, whatever its colour depth.
      for (const theme of [rgb, indexed]) {
        assert.equal(paint(theme, tone, "text"), `\x1b[38;5;${hex}mtext\x1b[39m`);
      }
      continue;
    }
    const channels = (hex.slice(1).match(/../gu) ?? []).map((value) => Number.parseInt(value, 16));
    assert.equal(paint(rgb, tone, "text"), `\x1b[38;2;${channels.join(";")}mtext\x1b[39m`);
    const escaped = paint(indexed, tone, "text");
    assert(escaped.startsWith("\x1b[38;5;") && escaped.endsWith("mtext\x1b[39m"));
    const index = Number(escaped.slice(7).split("m")[0]);
    assert(index >= 16 && index <= 255);
    if (hex.toLowerCase() === "#5f87ff") {
      assert.equal(index, 63, "exact xterm cube colour stays exact");
    }
  }
  const source = '-1 const value = "before";\n+1 const value = "after";\n 2 unchanged';
  const lines = colouredDiff(rgb, source).split("\n");
  for (const [line, tone] of [
    [lines[0], "red"],
    [lines[1], "green"],
  ] as const) {
    assert(line.startsWith(paint(rgb, tone, "").split("\x1b[39m")[0]));
    assert(line.includes("\x1b[7m") && line.includes("\x1b[27m"), "word changes remain inverse");
  }
  assert.equal(lines[2], core.renderDiff(source).split("\n")[2], "context keeps Pi styling");
});

test("group boundaries, streaming snapshots, and expansion survive growth and merges", () => {
  const model = new ToolGroups();
  const add = (id: string, name: string, args: unknown) => {
    const row = model.addCall(id, name, args, root);
    assert(row, `${id} row`);
    return row;
  };
  const a = add("a", "read", { path: "a" });
  model.toggle(a);
  const b = add("b", "read", { path: "b" });
  assert.equal(a.group, b.group);
  assert(
    model.expanded(a) && model.expanded(a.group),
    "promoting a singleton preserves its visible output",
  );
  assert(!model.expanded(b));
  assert.equal(model.addCall("a", "read", { path: "updated" }, root), a);
  assert.equal(a.file?.path, "updated", "streamed arguments update the snapshot");
  model.addCall("foreign", "web_search", {}, root);
  assert.notEqual(add("c", "read", {}).group, a.group);
  assert.equal(add("edit1", "edit", {}).group, add("edit2", "edit", {}).group);
  assert.equal(add("write1", "write", {}).group, add("write2", "write", {}).group);
  model.reset();
  const batch = (id: string, blocks: object[] = []) => {
    const message = {
      role: "assistant",
      content: [...blocks, { type: "toolCall", id, name: "read", arguments: { path: id } }],
      stopReason: "toolUse",
    } as unknown as Message;
    model.startMessage(assistantStart, root);
    model.observe(message, root);
    model.finishMessage(message, root);
    const row = model.rows.get(id);
    assert(row, `${id} row`);
    return row;
  };
  const first = batch("first");
  model.toggle(first);
  const second = batch("second");
  assert.equal(first.group, second.group);
  assert(model.expanded(first) && model.expanded(first.group));
  const commentary = batch("commentary", [{ type: "text", text: "Visible boundary" }]);
  assert.notEqual(commentary.group, second.group);
  const thinking = batch("thinking", [{ type: "thinking", thinking: "Reasoning boundary" }]);
  assert.notEqual(thinking.group, commentary.group);
  const late = {
    role: "assistant",
    content: [{ type: "toolCall", id: "late", name: "read", arguments: {} }] as object[],
  };
  const lateMessage = late as unknown as Message;
  model.startMessage(assistantStart, root);
  model.observe(lateMessage, root);
  late.content.push({ type: "text", text: "Late commentary" });
  model.finishMessage(lateMessage, root);
  assert.notEqual(model.rows.get("late")?.group, thinking.group);
  model.setAllExpanded(true);
  model.toggle(first);
  model.setAllExpanded(false);
  model.setAllExpanded(true);
  assert(model.expanded(first), "global expansion supersedes local choices");
});

test("mixed groups merge across tool-only turns without crossing messages or foreign tools", () => {
  const model = new ToolGroups();
  const row = (id: string) => {
    const value = model.rows.get(id);
    assert(value, `${id} row`);
    return value;
  };
  const add = (id: string, name: string) => {
    const value = model.addCall(id, name, {}, root);
    assert(value, `${id} row`);
    return value;
  };
  function batch(id: string, blocks: object[] = []) {
    const message = {
      role: "assistant",
      content: [...blocks, { type: "toolCall", id, name: "edit", arguments: { path: id } }],
      stopReason: "toolUse",
    };
    model.startMessage(assistantStart, root);
    model.observe(message as unknown as Message, root);
    return message;
  }
  const first = batch("first");
  model.finishMessage(first as unknown as Message, root);
  const a = row("first");
  model.toggle(a);
  const second = batch("second");
  const b = row("second");
  assert.equal(a.group, b.group, "a streaming call joins its run while arguments load");
  assert(model.expanded(a) && model.expanded(a.group), "joining keeps expanded diffs");
  model.finishMessage(second as unknown as Message, root);
  assert.equal(a.group, b.group);
  // Late commentary renders above the call, so it must split the provisional join.
  const late = batch("late");
  assert.equal(row("late").group, a.group);
  late.content.push({ type: "text", text: "Late commentary" } as never);
  model.observe(late as unknown as Message, root);
  assert.notEqual(row("late").group, a.group, "late commentary splits at once, mid-stream");
  assert.deepEqual(
    a.group.rows.map((value) => value.id),
    ["first", "second"],
  );
  assert(model.expanded(a), "splitting keeps expanded rows");
  model.finishMessage(late as unknown as Message, root);
  assert.notEqual(row("late").group, a.group);

  for (const block of [
    { type: "text", text: "Commentary" },
    { type: "thinking", thinking: "Reasoning" },
  ]) {
    const previous = row("late");
    const next = batch(block.type);
    next.content.push(block);
    model.finishMessage(next as unknown as Message, root);
    assert.notEqual(row(block.type).group, previous.group);
  }
  for (const name of ["read", "bash", "write", "grep", "find", "ls", "web_search"]) {
    const before = add(`before-${name}`, "edit");
    model.addCall(`boundary-${name}`, name, {}, root);
    const after = add(`after-${name}`, "edit");
    // A tool the model does not draw is a boundary: here, any that is not Pi's own.
    if (name === "web_search") {
      assert.notEqual(before.group, after.group, name);
    } else {
      assert.equal(before.group, after.group, name);
    }
  }
  for (const role of ["user", "custom", "bashExecution"]) {
    const before = add(`before-${role}`, "edit");
    model.startMessage({ role, content: "Boundary", display: true } as unknown as Message, root);
    assert.notEqual(add(`after-${role}`, "edit").group, before.group);
  }
});

test("hidden thinking joins mixed turns, while visibility toggles restore ordered boundaries", async () => {
  const f = await fixture({ global: { hideThinkingBlock: true } });
  const batch = async (id: string, name: string, blocks: object[] = []) => {
    await f.pi.event("message_start", { message: assistantStart }, f.ctx);
    const message = {
      role: "assistant",
      content: [...blocks, { type: "toolCall", id, name, arguments: { path: `${id}.txt` } }],
      stopReason: "toolUse",
    };
    await f.pi.event("message_end", { message }, f.ctx);
    return f.call(name, id, { path: `${id}.txt`, command: "echo ok", content: "new" });
  };
  const a = await batch("mixed-read", "read");
  a.result(result("READ_BODY"));
  const thinking = { type: "thinking" as const, thinking: "REASONING" };
  const b = await batch("mixed-command", "bash", [thinking]);
  b.result(result("COMMAND_BODY"));
  const c = await batch("mixed-write", "write", [thinking]);
  c.result(result("done"));
  const d = await batch("mixed-edit", "edit");
  d.result(result("done", { diff: "-1 before\n+1 after" }));
  assert.equal(
    plain(a.view),
    "✓ Read 1 file, ran 1 command, wrote 1 file (+1), edited 1 file (+1 −1) ▸",
  );
  assert.equal(plain(b.view), "");
  a.view.handleMouse(mouse(0));
  assert.match(plain(a.view), /mixed-write.txt/u);
  b.result(result("COMMAND_FAILED"), true);
  a.view.handleMouse(mouse(0));
  assert.equal(
    plain(a.view),
    "✓ Read 1 file, ran 1 command, wrote 1 file (+1), edited 1 file (+1 −1) ▸",
  );
  // The native toggle drives all existing view models without replacing their rows.
  const assistant = new core.AssistantMessageComponent();
  assistant.updateContent(assistantMessage("", [thinking]));
  assert.match(plain(a.view), /^✓ Read mixed-read.txt/u);
  assert.equal(plain(b.view), "✗ Ran 1 command ▸");
  assert.match(plain(c.view), /^✓ Wrote 1 file \(\+1\), edited 1 file/u);
  assistant.setHideThinkingBlock(true);
  assert.match(plain(a.view), /Read 1 file, ran 1 command, wrote 1 file \(\+1\), edited 1 file/u);
  const boundary = await batch("after-text", "read", [{ type: "text", text: "COMMENTARY" }]);
  assert.notEqual(boundary.view.row.group, a.view.row.group);
  const late = {
    role: "assistant",
    content: [{ type: "toolCall", id: "late-mixed", name: "write", arguments: {} }] as object[],
  };
  await f.pi.event("message_start", { message: assistantStart }, f.ctx);
  await f.pi.event("message_update", { message: late }, f.ctx);
  late.content.push({ type: "text", text: "LATE_COMMENTARY" });
  await f.pi.event("message_end", { message: late }, f.ctx);
  const afterLate = f.call("write", "late-mixed", {});
  assert.notEqual(afterLate.view.row.group, boundary.view.row.group);
  for (const value of [false, true]) {
    assistant.setHideThinkingBlock(value);
    assert.notEqual(afterLate.view.row.group, boundary.view.row.group);
    assert.notEqual(boundary.view.row.group, a.view.row.group);
  }
});

test("hidden thinking and images join runs; assistant failures remain boundaries", () => {
  const model = new ToolGroups();
  model.setThinkingHidden(true);
  const a = model.addCall("a", "read", {}, root);
  assert(a);
  const reasoning = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "hidden" }],
    stopReason: "stop",
  } as Message;
  model.startMessage(reasoning, root);
  model.finishMessage(reasoning, root);
  const b = model.addCall("b", "write", {}, root);
  assert(b);
  assert.equal(a.group, b.group);
  model.setThinkingHidden(false);
  assert.notEqual(a.group, b.group);
  model.setThinkingHidden(true);
  assert.equal(a.group, b.group);
  const image = model.addCall("image", "read", {}, root);
  const after = model.addCall("after", "edit", {}, root);
  assert(image && after);
  model.updateResult(
    image,
    { content: [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }], details: undefined },
    false,
    false,
  );
  for (const hidden of [false, true]) {
    model.setThinkingHidden(hidden);
    assert.equal(image.group, after.group);
    assert.equal(image.group, b.group);
  }
  for (const stopReason of ["aborted", "error", "length"] as const) {
    const failure = { ...reasoning, stopReason };
    model.startMessage(failure, root);
    model.finishMessage(failure, root);
    const next = model.addCall(stopReason, "bash", {}, root);
    assert(next);
    assert.notEqual(next.group, after.group);
  }
});

test("transactional prepends keep live identities, in-flight fences, results and expansion", () => {
  const live = new ToolGroups();
  live.setThinkingHidden(true);
  const a = live.addCall("live-a", "bash", { command: "cd project" }, root);
  assert(a);
  live.toggle(a);
  live.startMessage(assistantStart, root);
  const b = live.addCall("live-b", "read", { path: "b" }, root);
  assert(b);
  assert.equal(b.group, a.group, "a loading call joins its group immediately");
  live.updateResult(b, result("PARTIAL"), true, false);
  const older = new ToolGroups();
  older.startMessage(assistantStart, root);
  older.finishMessage(
    assistantMessage("", [
      { type: "toolCall", id: "older", name: "read", arguments: { path: "picture.png" } },
    ]),
    root,
  );
  const staged = live.stagePrepend(older);
  assert(live.rows.has("older"));
  const ids = () => a.group.rows.map((row) => row.id);
  assert.deepEqual(ids(), ["live-a", "live-b"], "construction cannot regroup mounted rows");
  staged.rollback();
  staged.rollback();
  assert(!live.rows.has("older"));
  const committed = live.stagePrepend(older);
  committed.commit();
  committed.commit();
  assert.deepEqual(ids(), ["older", "live-a", "live-b"]);
  assert(live.expanded(a.group) && live.expanded(a));
  assert.equal(live.rows.get("live-a"), a);
  assert.equal(b.status, "running");
  assert.equal(firstText(b.result as Result), "PARTIAL");
  const call = { type: "toolCall" as const, id: "live-b", name: "read", arguments: { path: "b" } };
  live.observe(assistantMessage("", [{ type: "thinking", thinking: "hidden" }, call]), root);
  assert.equal(b.group, a.group, "hidden thinking does not split");
  const late = assistantMessage("", [{ type: "text", text: "LATE" }, call]);
  live.observe(late, root);
  assert.notEqual(b.group, a.group, "the in-flight fence survives the prepend");
  assert.deepEqual(ids(), ["older", "live-a"]);
  live.finishMessage(late, root);
  const next = live.addCall("next", "write", { path: "next" }, root);
  assert.equal(next?.group, b.group, "later calls continue the live tail");
});

test("normalized renderer inputs tolerate invalid arguments without bypassing validation", async () => {
  const f = await fixture();
  for (const name of ["read", "bash", "edit", "write"]) {
    for (const [i, args] of [null, undefined, [], 17, "invalid", {}, { path: 3 }].entries()) {
      await f.pi.event("message_start", { message: { role: "user", content: "boundary" } }, f.ctx);
      const row = component(name, `${name}-${i}`, args, f.tool(name), f.dir, {
        showImages: false,
      });
      row.updateResult({ ...result("VALIDATION_ERROR"), isError: true });
      assert.doesNotThrow(() => row.render(100));
      assert.match(plain(row), name === "bash" ? /✗ Ran 1 command ▸/u : /✗/u);
      assert(!plain(row).includes("VALIDATION_ERROR"));
    }
  }
  await f.pi.event("user_bash");
  const invalid = f.call("edit", "invalid-expanded", null);
  invalid.result(result("VALIDATION_ERROR"), true);
  invalid.view.render(100);
  invalid.view.handleMouse(mouse(0));
  assert.match(plain(invalid.view), /VALIDATION_ERROR/u);
});

test("malformed JSON arguments say so instead of looking pending, also after a rebuild", async () => {
  const f = await fixture();
  const error = 'Unexpected end of JSON input\n\nReceived arguments:\n{"path": "a.t';
  const call = (id: string, name: string, args: object, argumentsError?: string) => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
    ...(argumentsError === undefined ? {} : { argumentsError }),
  });
  const assistant = (block: object) =>
    ({ role: "assistant", content: [block], stopReason: "toolUse" }) as unknown as Message;
  const cases = [
    // A command on its own is counted; expanded, it says its arguments were invalid.
    ["bash", { command: "npm te" }, "\u2717 Ran 1 command \u25b8"],
    ["read", { path: "a.t" }, "\u2717 Read invalid arguments \u25b8"],
  ] as const;
  const entries: object[] = [];
  for (const [name, streamed, header] of cases) {
    const id = `malformed-${name}`;
    await f.pi.event("user_bash");
    await f.pi.event("message_start", { message: assistant(call(id, name, streamed)) }, f.ctx);
    const slot = f.call(name, id, streamed, false);
    // Pi 1.3+ finishes a call whose arguments are not valid JSON with `{}` and the reason.
    const finished = assistant(call(id, name, {}, error));
    await f.pi.event("message_end", { message: finished }, f.ctx);
    slot.context.args = {};
    slot.redraw();
    const output = result(`Invalid arguments for tool "${name}": ${error}`);
    slot.result(output, true);
    assert.equal(plain(slot.view), header);
    if (name === "bash") {
      slot.view.handleMouse(mouse(0));
    }
    assert(
      slot.view
        .render(160)
        .map(unmark)
        .some((line) => line.includes(themes.theme.fg("dim", "invalid arguments"))),
    );
    if (name === "bash") {
      slot.view.handleMouse(mouse(0));
    }
    entries.push(
      { type: "message", message: { role: "user", content: "boundary" } },
      { type: "message", message: finished },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: id, toolName: name, ...output, isError: true },
      },
    );
  }
  await f.rebuild("session_tree", entries);
  for (const [name, , header] of cases) {
    assert.equal(plain(f.call(name, `malformed-${name}`, {}).view), header);
  }
});

test("an entry Pi does not draw between calls separates nothing when the transcript is rebuilt", async () => {
  const usage = {
    type: "usage",
    kind: "cache_warm",
    usage: { input: 2, output: 1, cacheRead: 9000, cacheWrite: 0, cost: { total: 0.001 } },
  };
  const calls = (dir: string) =>
    ["a", "b"].flatMap((id) => [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `saved-${id}`,
              name: "read",
              arguments: { path: join(dir, `${id}.txt`) },
            },
          ],
          stopReason: "toolUse",
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `saved-${id}`,
          toolName: "read",
          ...result(id),
          isError: false,
        },
      },
      // Cache warming, a label and a model change: Pi draws none of them without the setting.
      ...(id === "a"
        ? [
            usage,
            { type: "label", targetId: "x", label: "here" },
            { type: "model_change", provider: "p", modelId: "m" },
          ]
        : []),
    ]);
  const quiet = await fixture();
  await quiet.rebuild("session_compact", calls(quiet.dir));
  assert.equal(
    plain(quiet.call("read", "saved-a", { path: join(quiet.dir, "a.txt") }).view),
    "✓ Explored 2 files ▸",
  );
  // Only the cache warming notice draws it: the other notices leave it out.
  const others = await fixture({
    global: { notices: { cacheMisses: true, compactionCosts: true, reasoningDrops: true } },
  });
  await others.rebuild("session_compact", calls(others.dir));
  assert.equal(
    plain(others.call("read", "saved-a", { path: join(others.dir, "a.txt") }).view),
    "✓ Explored 2 files ▸",
  );
  // Pi shows cache warming as a line of its own with notices.cacheWarming: then it separates.
  const shown = await fixture({ global: { notices: { cacheWarming: true } } });
  await shown.rebuild("session_compact", calls(shown.dir));
  assert.match(
    plain(shown.call("read", "saved-a", { path: join(shown.dir, "a.txt") }).view),
    /^✓ Read \S*a\.txt ▸$/u,
  );
});

test("read rows show Pi's line range, including numeric strings, and omit malformed ranges", async () => {
  const f = await fixture();
  const cases = [
    [{ offset: 40, limit: 50 }, ":40-89"],
    [{ offset: "40", limit: "50" }, ":40-89"],
    [{ offset: 40, limit: null }, ":40"],
    [{ offset: null, limit: 50 }, ":1-50"],
    [{ offset: null, limit: null }, ""],
    [{ offset: "forty", limit: 50 }, ""],
  ] as const;
  for (const [i, [args, range]] of cases.entries()) {
    await f.pi.event("user_bash");
    const { view } = f.call("read", `range-${i}`, { path: "a.txt", ...args }, false);
    assert.equal(plain(view), `\u2026 Reading a.txt${range} \u25b8`, JSON.stringify(args));
    if (range) {
      assert(view.render(160).map(unmark)[0].includes(themes.theme.fg("dim", range)));
    }
  }
});

test("rendering is read-only and cached; file clicks use an acknowledged reference", async () => {
  const f = await fixture();
  let opened: OpenFileRequest | undefined;
  f.pi.events.on(OPEN_FILE_EVENT, (data) => {
    const request = data as OpenFileRequest;
    request.accepted = true;
    opened = request;
  });
  const a = f.call("read", "a", { path: "-file space 日本語;$(echo unsafe).txt" });
  a.result(result("OPEN_OUTPUT"));
  a.view.render(160);
  a.view.handleMouse(mouse(0));
  assert.match(plain(a.view), /OPEN_OUTPUT/u);
  const b = f.call("read", "b", { path: "b.txt" });
  b.result(result("READ_B"));
  assert.match(plain(a.view), /Explored 2 files/u);
  assert.match(plain(a.view), /OPEN_OUTPUT/u, "output remains open after group growth");
  assert(!plain(a.view).includes("READ_B"));
  assert.equal(plain(b.view), "");
  const lines = a.view.render(160);
  const y = lines.findIndex((line) => tui.stripTerminalSequences(line).includes("file space"));
  const x = tui.stripTerminalSequences(lines[y]).indexOf("file space");
  assert.equal(tui.getOsc8LinkAtColumn(lines[y], x), undefined);
  a.view.invalidate(); // A click can arrive before the next repaint.
  a.view.handleMouse(mouse(x, y));
  assert.deepEqual(opened, {
    path: (a.context.args as { path: string }).path,
    cwd: f.dir,
    tool: "read",
    accepted: true,
  });
  const snapshot = JSON.stringify(
    [...a.view.row.group.rows].map((row) => ({ ...row, group: undefined })),
  );
  const cached = a.view.render(160);
  const count = f.invalidations;
  for (let i = 0; i < 10_000; i++) {
    assert.equal(a.view.render(160), cached);
  }
  assert.equal(f.invalidations, count);
  assert.equal(
    JSON.stringify([...a.view.row.group.rows].map((row) => ({ ...row, group: undefined }))),
    snapshot,
  );
  a.view.handleMouse(mouse(0, 0, "drag"));
  assert.equal(f.invalidations, count);
  const same = a.view;
  a.redraw();
  assert.equal(a.view, same);
  f.expand(true);
  assert.match(plain(a.view), /READ_B/u);
  // Two global updates before the next frame still clear local overrides.
  f.expand(false);
  assert(!plain(a.view).includes("OPEN_OUTPUT"));
  f.expand(true);
  f.expand(false);
  assert(!plain(a.view).includes("OPEN_OUTPUT"));
});

test("trailing carets survive truncation and toggle independently of filename links", async () => {
  const f = await fixture();
  const opened: string[] = [];
  f.pi.events.on(OPEN_FILE_EVENT, (data) => {
    const request = data as OpenFileRequest;
    request.accepted = true;
    opened.push(request.path);
  });
  const path = "日本語 very long filename that must be truncated.txt";
  const a = f.call("read", "trailing-a", { path });
  a.result(result("DETAIL_A"));
  assert.equal(plain(a.view), `✓ Read ${path} ▸`);
  const b = f.call("read", "trailing-b", { path: "b.txt" });
  b.result(result("DETAIL_B"));
  assert.equal(plain(a.view), "✓ Explored 2 files ▸");
  a.view.handleMouse(mouse(tui.visibleWidth(plain(a.view)) - 1));
  assert.equal(plain(a.view), `✓ Explored 2 files ▾\n  ✓ Read ${path} ▸\n  ✓ Read b.txt ▸`);
  for (const width of [0, 1, 2, 3, 4, 10, 24, 40, 160]) {
    const lines = a.view.render(width);
    for (const [i, line] of lines.entries()) {
      assert(tui.visibleWidth(line) <= width);
      if (width > 0) {
        assert(tui.stripTerminalSequences(line).endsWith(i === 0 ? "▾" : "▸"));
      }
    }
  }
  const clipped = a.view.render(24).map(unmark)[1];
  assert(!tui.stripTerminalSequences(clipped).includes(path));
  a.view.invalidate(); // Hit targets still refer to the last painted frame.
  a.view.handleMouse(mouse(tui.visibleWidth("  ✓ Read "), 1));
  assert.deepEqual(opened, [path]);
  a.view.handleMouse(mouse(tui.visibleWidth(clipped) - 1, 1));
  assert.match(plain(a.view, 24), /DETAIL_A/u);
  assert.deepEqual(opened, [path], "the clipped filename link must not capture the caret");
  await f.pi.event("user_bash");
  const write = f.call("write", "trailing-write", { path: "new.ts", content: "new" });
  write.result(result("written"));
  assert.equal(plain(write.view), "✓ Wrote new.ts +1 ▸");
});

test("a command's flags are in the terminal's yellow and its strings in its green, dimmed", async () => {
  const f = await fixture();
  const call = f.call("bash", "colours", { command: "rg -n 'x' --glob '*.ts'" }, false);
  call.result(result("found"));
  // Drawn once, so a click finds its row.
  call.view.render(160);
  call.view.handleMouse(mouse(0));
  const [header, line] = call.view.render(160);
  for (const part of [
    paint(themes.theme, "yellow", "-n"),
    muted(themes.theme, "moss", "'x'"),
    paint(themes.theme, "yellow", "--glob"),
    muted(themes.theme, "moss", "'*.ts'"),
  ]) {
    assert(unmark(line).includes(part), JSON.stringify(line));
  }
  // Its caret is layout: the line marks where its content ends, before it, for prose's selection.
  assert(header.includes(`${CONTENT_END} ${themes.theme.fg("dim", "▾")}`), JSON.stringify(header));
});

test("a command's own line has a bold, status-coloured dollar; its summary a tick or a cross", async () => {
  const f = await fixture();
  const a = f.call("bash", "dollar-a", { command: "npm test" }, false);
  const waiting = themes.theme.fg("muted", "…");
  // A command on its own is counted, as a group is: in progress before it has even started.
  assert.equal(plain(a.view), "… Running 1 command ▸");
  assert(a.view.render(160).map(unmark)[0].startsWith(`${waiting} Running 1 command `));
  a.result(result("streaming"), false, true);
  assert(a.view.render(160).map(unmark)[0].startsWith(`${waiting} Running 1 command `));
  a.result(result("passed"));
  assert.equal(plain(a.view), "✓ Ran 1 command ▸");
  assert(
    a.view
      .render(160)
      .map(unmark)[0]
      .startsWith(`${paint(themes.theme, "green", "✓")} Ran 1 command `),
  );
  a.result(result("failed"), true);
  assert.equal(plain(a.view), "✗ Ran 1 command ▸");
  // Expanded, the command with its dollar, red as it failed, then its output.
  a.view.handleMouse(mouse(0));
  assert.equal(plain(a.view), "✗ Ran 1 command ▾\n  $ npm test\n  failed");
  const [, line] = a.view.render(160).map(unmark);
  assert(
    line
      .trimStart()
      .startsWith(
        `${paint(themes.theme, "red", themes.theme.bold("$"))} ${themes.theme.bold("npm")} test`,
      ),
  );
  a.view.handleMouse(mouse(0));
  a.result(result("passed"));
  const b = f.call("bash", "dollar-b", { command: "npm run lint" }, false);
  // The ones in progress, and how many have finished.
  assert.equal(plain(a.view), "… Running 1 command (1 finished) ▸");
  b.result(result("streaming"), false, true);
  assert.equal(plain(a.view), "… Running 1 command (1 finished) ▸");
  b.result(result("passed"));
  assert.equal(plain(a.view), "✓ Ran 2 commands ▸");
  b.result(result("failed"), true);
  assert.equal(
    plain(a.view),
    "✓ Ran 2 commands ▸",
    "no failure count; collapsed groups are one line",
  );
  assert(
    a.view
      .render(160)
      .map(unmark)[0]
      .startsWith(`${paint(themes.theme, "green", "✓")} Ran `),
    "one failure does not turn the group green tick red",
  );
  f.expand(true);
  const headers = () =>
    a.view
      .render(160)
      .map(unmark)
      .filter((line) => tui.stripTerminalSequences(line).endsWith("▾"));
  assert.equal(headers().length, 3);
  for (const [i, tone] of (["green", "red"] as const).entries()) {
    const prefix = `  ${paint(themes.theme, tone, themes.theme.bold("$"))} `;
    assert(headers()[i + 1].startsWith(prefix), "each command's own line has its bold dollar");
    assert(!/[✓✗]/u.test(tui.stripTerminalSequences(headers()[i + 1])));
  }
  a.result(result("failed"), true);
  assert(
    headers()[0].startsWith(`${paint(themes.theme, "red", "✗")} Ran 2 commands `),
    "a group is red only when every call failed",
  );
});

test("collapsed groups hide failed calls; expanded groups show them with their error bodies", async () => {
  const f = await fixture();
  const a = f.call("bash", "a", { command: "printf hello" }, false);
  const b = f.call("bash", "b", { command: "exit 1" }, false);
  assert.match(plain(a.view), /Running 2 commands ▸/u);
  a.result(result("streaming"), false, true);
  assert.match(plain(a.view), /Running 2 commands ▸/u);
  a.result(result("success"));
  b.result(result("ERROR_BODY\nSTACK_TRACE"), true);
  assert.equal(plain(a.view), "✓ Ran 2 commands ▸");
  a.view.handleMouse(mouse(0));
  assert.match(plain(a.view), /^ {2}\$ exit 1 ▸$/mu);
  assert(!plain(a.view).includes("ERROR_BODY"), "error output stays collapsed with its row");
  a.view.handleMouse(mouse(0, 2));
  assert.match(plain(a.view), /ERROR_BODY\n\s*STACK_TRACE/u);
  a.view.handleMouse(mouse(0, 2));
  assert(!plain(a.view).includes("STACK_TRACE"));
  a.view.handleMouse(mouse(0));
  assert.equal(plain(a.view), "✓ Ran 2 commands ▸");
  f.expand(true);
  assert.match(plain(a.view), /STACK_TRACE/u);
  f.expand(false);
  assert.equal(plain(a.view), "✓ Ran 2 commands ▸");
  await f.pi.event("user_bash");
  const edit = f.call("edit", "e", { path: "edit.ts" });
  edit.result(result("success", { diff: "-1 before\n+1 after" }));
  assert.match(plain(edit.view), /\+1 −1/u);
  edit.view.handleMouse(mouse(0));
  assert.match(plain(edit.view), /-1 before\n\s*\+1 after/u);
  assert.deepEqual(diffCounts(" 8 unchanged\n-9 old\n+9 new\n+10 another\n ..."), {
    added: 2,
    removed: 1,
  });
  for (const width of [1, 2, 10, 40, 160]) {
    for (const line of edit.view.render(width)) {
      assert(tui.visibleWidth(line) <= width);
    }
  }
});

test("edit headers omit zero counts while retaining nonzero additions and removals", async () => {
  const f = await fixture();
  const edit = f.call("edit", "counts", { path: "edit.ts" });
  for (const [diff, suffix] of [
    ["-1 before\n+1 after", " +1 −1"],
    ["+1 after", " +1"],
    ["-1 before", " −1"],
    [" 1 unchanged", ""],
    ["", ""],
  ]) {
    edit.result(result("success", { diff }));
    assert.equal(plain(edit.view), `✓ Edited edit.ts${suffix} ▸`);
  }
});

test("writes count the lines they wrote, in rows and per-kind group totals", async () => {
  const f = await fixture();
  for (const [content, lines] of [
    ["", 0],
    ["one", 1],
    ["one\n", 1],
    ["one\ntwo", 2],
    ["one\r\ntwo\r\n", 2],
    ["\n\n", 2],
  ] as const) {
    assert.equal(writtenLines(content), lines, JSON.stringify(content));
  }
  const a = f.call("write", "write-a", { path: "a.ts", content: "1\n2\n3\n" }, false);
  assert.equal(plain(a.view), "… Writing a.ts ▸", "pending writes add no count");
  a.result(result("written"));
  assert.equal(plain(a.view), "✓ Wrote a.ts +3 ▸");
  assert(
    a.view
      .render(160)
      .map(unmark)[0]
      .includes(paint(themes.theme, "green", "+3")),
    "rows show the count in green",
  );
  const empty = f.call("write", "write-empty", { path: "empty.ts", content: "" });
  empty.result(result("written"));
  const b = f.call("write", "write-b", { path: "b.ts", content: "x\ny" });
  b.result(result("written"));
  assert.equal(plain(a.view), "✓ Wrote 3 files (+5) ▸", "empty writes add nothing");
  const header = a.view.render(160).map(unmark)[0];
  const dim = (text: string) => themes.theme.fg("dim", text);
  assert(
    header.includes(`${dim("(")}+5${dim(")")}`),
    "summaries show plain counts in grey brackets",
  );
  const failed = f.call("write", "write-failed", { path: "c.ts", content: "NOT\nWRITTEN" });
  failed.result(result("EACCES"), true);
  assert.equal(plain(a.view), "✓ Wrote 4 files (+5) ▸", "failed writes add no count");
  const edit = f.call("edit", "write-then-edit", { path: "a.ts" });
  edit.result(result("done", { diff: "-1 1\n+1 one" }));
  assert.equal(
    plain(a.view),
    "✓ Wrote 4 files (+5), edited 1 file (+1 −1) ▸",
    "each kind has its own total",
  );
  a.view.handleMouse(mouse(0));
  assert.match(plain(a.view), /^ {2}✓ Wrote a\.ts \+3 ▸$/mu);
  assert.match(plain(a.view), /^ {2}✓ Wrote empty\.ts ▸$/mu, "zero counts are omitted");
  assert.match(plain(a.view), /^ {2}✗ Write c\.ts ▸$/mu);
});

test("edit groups count distinct files and sum only completed diff snapshots", async () => {
  const f = await fixture();
  const a = f.call("edit", "edits-a", { path: "a.txt" }, false);
  const b = f.call("edit", "edits-b", { path: "b.txt" }, false);
  assert.equal(plain(a.view), "… Editing 2 files ▸");
  assert.equal(plain(b.view), "");
  b.result(result("partial", { diff: "-1 old-b\n+1 new-b\n+2 extra" }), false, true);
  assert.equal(plain(a.view), "… Editing 2 files ▸", "partial diffs do not inflate totals");
  b.result(result("done", { diff: "-1 old-b\n+1 new-b\n+2 extra" }));
  a.context.executionStarted = true;
  a.redraw();
  assert.equal(plain(a.view), "… Editing 1 file (1 finished) (+2 −1) ▸");
  a.result(result("done", { diff: "-1 old-a\n+1 new-a" }));
  assert.equal(plain(a.view), "✓ Edited 2 files (+3 −2) ▸");
  const cached = a.view.render(160);
  assert.equal(a.view.render(160), cached);
  b.result(result("done", { diff: "-1 old-b\n+1 new-b\n+2 extra" }));
  assert.equal(plain(a.view), "✓ Edited 2 files (+3 −2) ▸", "snapshots are not cumulative");

  const again = f.call("edit", "edits-again", { path: "a.txt" });
  again.result(result("done", { diff: "-1 old-a\n-2 another" }));
  assert.equal(plain(a.view), "✓ Edited 2 files (+3 −4) ▸", "repeated paths count once");
  again.context.cwd = join(f.dir, "other-project");
  again.redraw();
  assert.equal(plain(a.view), "✓ Edited 3 files (+3 −4) ▸", "working directories stay distinct");
  again.context.cwd = f.dir;
  again.redraw();
  b.result(result("done"));
  again.result(result("done", { diff: "" }));
  for (const [diff, suffix] of [
    ["+1 addition", " (+1)"],
    ["-1 removal", " (−1)"],
    [" 1 unchanged", ""],
  ]) {
    a.result(result("done", { diff }));
    assert.equal(plain(a.view), `✓ Edited 2 files${suffix} ▸`);
  }
});

test("edit groups expand into clickable files with independent diffs and global toggles", async () => {
  const f = await fixture();
  let opened: OpenFileRequest | undefined;
  f.pi.events.on(OPEN_FILE_EVENT, (data) => {
    const request = data as OpenFileRequest;
    request.accepted = true;
    opened = request;
  });
  const path = "日本語 long edited filename.txt";
  const a = f.call("edit", "expand-edit-a", { path });
  a.result(result("done", { diff: "-1 BEFORE_A\n+1 AFTER_A" }));
  const b = f.call("edit", "expand-edit-b", { path: "b.txt" });
  b.result(result("done", { diff: "+1 AFTER_B" }));
  assert.equal(plain(a.view), "✓ Edited 2 files (+2 −1) ▸");
  const header = a.view.render(160).map(unmark)[0];
  // Group summaries: grey brackets around plain counts; rows keep green/red counts.
  const dim = (text: string) => themes.theme.fg("dim", text);
  assert(header.includes(`${dim("(")}+2 −1${dim(")")}`));
  assert(!header.includes(paint(themes.theme, "green", "+2")));
  a.view.handleMouse(mouse(tui.visibleWidth(plain(a.view)) - 1));
  assert.equal(
    plain(a.view),
    `✓ Edited 2 files (+2 −1) ▾\n  ✓ Edited ${path} +1 −1 ▸\n  ✓ Edited b.txt +1 ▸`,
  );
  const row = a.view.render(160).map(unmark)[1];
  assert(
    row.includes(paint(themes.theme, "green", "+1")) &&
      row.includes(paint(themes.theme, "red", "−1")),
  );
  for (const width of [0, 1, 2, 3, 10, 24, 160]) {
    for (const [i, line] of a.view.render(width).entries()) {
      assert(tui.visibleWidth(line) <= width);
      if (width) {
        assert(tui.stripTerminalSequences(line).endsWith(i ? "▸" : "▾"));
      }
    }
  }
  const clipped = a.view.render(24).map(unmark)[1];
  a.view.invalidate();
  a.view.handleMouse(mouse(tui.visibleWidth("  ✓ Edited "), 1));
  assert.deepEqual(opened, { path, cwd: f.dir, tool: "edit", accepted: true });
  a.view.handleMouse(mouse(tui.visibleWidth(clipped) - 1, 1));
  assert.match(plain(a.view), /-1 BEFORE_A\n\s*\+1 AFTER_A/u);
  assert(!plain(a.view).includes("AFTER_B"));
  const c = f.call("edit", "expand-edit-c", { path: "c.txt" });
  c.result(result("done", { diff: "+1 AFTER_C" }));
  assert.match(plain(a.view), /Edited 3 files \(\+3 −1\) ▾/u);
  assert(plain(a.view).includes("AFTER_A"), "growing a group keeps its expanded diffs");
  assert(!plain(a.view).includes("AFTER_C"));
  f.expand(true);
  assert(plain(a.view).includes("AFTER_B") && plain(a.view).includes("AFTER_C"));
  f.expand(false);
  assert.equal(plain(a.view), "✓ Edited 3 files (+3 −1) ▸");
});

test("failed edits are hidden in collapsed groups, red only when all failed, and add no diff totals", async () => {
  const f = await fixture();
  const a = f.call("edit", "good-edit", { path: "good.txt" });
  a.result(result("done", { diff: "-1 before\n+1 after" }));
  const b = f.call("edit", "failed-edit", { path: "bad.txt" });
  b.result(result("EDIT_ERROR_BODY", { diff: "+1 NOT_APPLIED" }), true);
  assert.equal(plain(a.view), "✓ Edited 2 files (+1 −1) ▸");
  assert(
    a.view
      .render(160)
      .map(unmark)[0]
      .startsWith(paint(themes.theme, "green", "✓")),
  );
  assert.equal(plain(b.view), "");
  a.view.handleMouse(mouse(0));
  assert.match(plain(a.view), /\n {2}✗ Edit bad.txt ▸$/u);
  a.view.handleMouse(mouse(0, 2));
  assert(plain(a.view).includes("EDIT_ERROR_BODY"));
  assert(!plain(a.view).includes("NOT_APPLIED"));
  f.expand(true);
  assert(plain(a.view).includes("EDIT_ERROR_BODY") && plain(a.view).includes("-1 before"));
  f.expand(false);
  assert.equal(plain(a.view), "✓ Edited 2 files (+1 −1) ▸");
  a.result(result("ALSO_FAILED"), true);
  assert.equal(plain(a.view), "✗ Edit 2 files ▸", "all-failed edits did not happen");
  assert(
    a.view
      .render(160)
      .map(unmark)[0]
      .startsWith(paint(themes.theme, "red", "✗")),
  );
});

test("output padding follows Pi's live setting for cached headers, bodies, clicks and images", async (t) => {
  const f = await fixture();
  const row = (name: string, id: string, args: unknown) =>
    component(name, id, args, f.tool(name), f.dir);
  const opened: string[] = [];
  f.pi.events.on(OPEN_FILE_EVENT, (data) => {
    const request = data as OpenFileRequest;
    request.accepted = true;
    opened.push(request.path);
  });
  const path = "日本語-padding-long-filename.txt";
  const read = row("read", "padded-read", { path });
  read.updateResult({ ...result("READ_BODY"), isError: false });
  const unpadded = tui.stripTerminalSequences(read.render(30)[1]);
  assert(unpadded.startsWith("✓ Read ") && unpadded.endsWith(" ▸"));
  // The view keeps the old hit targets until it is rendered with the new inset.
  const view = internals(read).rendererState.view;
  assert(view, "mirage view");
  read.setOutputPad(1); // As Pi does when the setting changes.
  view.handleMouse(mouse(tui.visibleWidth("✓ Read ")));
  assert.deepEqual(opened, [path]);
  view.handleMouse(mouse(tui.visibleWidth(unpadded) - 1));
  assert.match(plain(read, 30), /^ {3}READ_BODY/mu);
  const padded = tui.stripTerminalSequences(read.render(30)[1]);
  assert(padded.startsWith(" ✓ Read ") && padded.endsWith(" ▾"));
  read.handleMouse({ ...mouse(tui.visibleWidth(" ✓ Read "), 1), width: 30 });
  assert.deepEqual(opened, [path, path]);

  f.expand(true);
  const components = [read];
  for (const [name, args, output] of [
    ["edit", { path: "edit.txt" }, result("edited", { diff: "-1 before\n+1 after" })],
    ["write", { path: "write.txt", content: "WRITE_BODY" }, result("written")],
    ["bash", { command: "echo BASH_BODY" }, result("BASH_BODY")],
  ] as const) {
    await f.pi.event("user_bash");
    const next = row(name, `padded-${name}`, args);
    next.updateResult({ ...output, isError: false });
    components.push(next);
  }
  for (const padding of [1, 0, 1]) {
    for (const item of components) {
      item.setOutputPad(padding); // Same width: the render cache must still follow padding.
      const lines = item.render(30).slice(1).map(tui.stripTerminalSequences);
      assert.equal(lines[0].match(/^ */u)?.[0].length, padding);
      assert(lines[0].endsWith(" ▾"));
      assert(lines.slice(1).some((line) => line.trim()));
      for (const line of lines) {
        assert(tui.visibleWidth(line) <= 30 - padding, "right padding reduces available width");
        if (line.trim()) {
          assert(line.startsWith(" ".repeat(padding)));
        }
      }
      for (const width of [0, 1, 2, 3, 10]) {
        for (const line of item.render(width)) {
          assert(tui.visibleWidth(line) <= width);
        }
      }
      item.render(30); // Leave the same width cached before changing only outputPad.
    }
  }

  tui.setCapabilityOverrides({ images: "kitty" });
  try {
    await f.pi.event("user_bash");
    const image = row("read", "padded-image", { path: "picture.png" });
    const output = {
      content: [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }],
      isError: false,
    };
    const payload = JSON.stringify(output);
    image.updateResult(output);
    const widths: number[] = [];
    const nativeImage = internals(image).imageComponents[0];
    const render = nativeImage.render.bind(nativeImage);
    t.mock.method(nativeImage, "render", (width: number) => {
      widths.push(width);
      return render(width);
    });
    for (const padding of [0, 1]) {
      image.setOutputPad(padding);
      const lines = image.render(40);
      assert.equal(widths.at(-1), 40 - padding * 2 - 2);
      assert(lines.find(isImageLine)?.startsWith(" ".repeat(padding + 2)));
      assert.equal(JSON.stringify(output), payload);
    }
  } finally {
    tui.setCapabilityOverrides({ images: null });
  }
});

test("grouped native images bind before first paint and expand independently without duplication", async (t) => {
  const f = await fixture();
  tui.setCapabilityOverrides({ images: "kitty" });
  try {
    const components = ["before", "picture", "wide"].map((id) =>
      component("read", id, { path: `${id}.png` }, f.tool("read"), f.dir, { showImages: true }),
    );
    const leader = components[0];
    leader.updateResult({ ...result("TEXT_BODY"), isError: false });
    const wide =
      "iVBORw0KGgoAAAANSUhEUgAACDQAAAABCAYAAAArDGywAAAAH0lEQVR4nO3BIQEAAAACIP+f1hsGIAUAAAAAAAAAODMSH7ERSSRpYgAAAABJRU5ErkJggg==";
    const outputs = [PIXEL_PNG, wide].map((data) => ({
      content: [{ type: "image", data, mimeType: "image/png" }],
      isError: false,
    }));
    const payload = JSON.stringify(outputs);
    for (const [i, output] of outputs.entries()) {
      components[i + 1].updateResult(output);
    }
    const rendered: number[] = [];
    for (const [i, item] of components.slice(1).entries()) {
      const nativeImage = internals(item).imageComponents[0];
      const render = nativeImage.render.bind(nativeImage);
      t.mock.method(nativeImage, "render", (width: number) => {
        rendered.push(i);
        return render(width);
      });
    }
    // Neither image member has ever been painted; its slot must already exist.
    // A read of an image file is viewed, whatever its result holds: here all three.
    assert.match(plain(leader), /Viewed 3 images ▸/u);
    assert(!leader.render(160).some(isImageLine));
    leader.handleMouse(mouse(0, 1));
    const toggle = (path: string) => {
      const y = leader
        .render(160)
        .findIndex((line) => tui.stripTerminalSequences(line).includes(path));
      assert(y > 0);
      leader.handleMouse(mouse(0, y));
    };
    assert.match(plain(leader), /Viewed picture.png ▸/u);
    assert(!leader.render(160).some(isImageLine));
    toggle("picture.png");
    assert(leader.render(160).some(isImageLine));
    assert.deepEqual(rendered, [0], "first frame uses only the requested member's preview");
    rendered.length = 0;
    toggle("wide.png");
    assert.equal(leader.render(160).filter(isImageLine).length, 2);
    assert.deepEqual(rendered, [0, 1]);
    for (const item of components.slice(1)) {
      assert.deepEqual(item.render(160), [], "no native duplicate outside leader");
    }
    toggle("picture.png");
    assert.equal(leader.render(160).filter(isImageLine).length, 1);
    const command = component(
      "bash",
      "after-image",
      { command: "echo after" },
      f.tool("bash"),
      f.dir,
    );
    command.updateResult({ ...result("AFTER_BODY"), isError: false });
    components.push(command);
    assert.match(plain(leader), /Viewed 3 images, ran 1 command/u);
    for (const value of [true, false, true]) {
      f.expand(value);
      for (const item of components) {
        item.setExpanded(value);
      }
      assert.equal(leader.render(160).filter(isImageLine).length, value ? 2 : 0);
    }
    components[2].setShowImages(false);
    assert.equal(leader.render(160).filter(isImageLine).length, 1);
    assert.match(
      plain(leader),
      /image\/png/u,
      "disabled member gets a fallback, not another member's preview",
    );
    components[2].updateResult({ ...result("REPLACED_IMAGE"), isError: false });
    assert.match(plain(leader), /REPLACED_IMAGE/u);
    assert(!plain(leader).includes("image/png"));
    const unmanaged = component(
      "read",
      "unmanaged",
      {},
      core.createReadToolDefinition(f.dir),
      f.dir,
    );
    unmanaged.updateResult(outputs[0]);
    assert(unmanaged.render(160).some(isImageLine));
    assert.equal(JSON.stringify(outputs), payload);
    f.expand(false);
    await f.pi.event("session_shutdown");
    await f.pi.event("session_start", {}, f.ctx);
    const resumed = component("read", "resumed", { path: "resumed.png" }, f.tool("read"), f.dir);
    resumed.updateResult(outputs[0]);
    assert(!resumed.render(160).some(isImageLine), "resumed previews start hidden");
    resumed.handleMouse(mouse(0, 1));
    assert(resumed.render(160).some(isImageLine));
  } finally {
    tui.setCapabilityOverrides({ images: null });
  }
});

test("Pi executes its own tools; mirage draws them, and other tools only when they have no renderer", async () => {
  const f = await fixture();
  assert.equal(
    f.pi.tools.size,
    0,
    "mirage overrides no tools, so Pi's shell, image and trust settings apply",
  );
  const foreign: ToolRenderers = { renderCall: () => fake<Component>({}) };
  const base = () => foreign;
  for (const name of ["read", "bash", "edit", "write", "codemode", "grep", "find", "ls"]) {
    assert.notEqual(f.pi.renderers(name, base), foreign, `${name} is drawn by mirage`);
  }
  // An MCP server's tool is drawn by mirage, though Pi's MCP extension gives it renderers.
  assert.notEqual(f.pi.renderers("mcp__docs__search", base), foreign);
  assert.equal(f.pi.renderers("web_search", base), foreign, "web_search keeps its renderer");
  // With none, its own or another extension's, Pi would draw it in its default box.
  assert(f.pi.renderers("web_search")?.renderCall, "web_search is drawn by mirage");
  // A tool another extension registered under a built-in name keeps that extension's renderer.
  const sources: Record<string, string> = { read: "builtin", bash: "local", codemode: "builtin" };
  Object.assign(f.pi.api, {
    getAllTools: () =>
      Object.entries(sources).map(([name, source]) =>
        fake<ToolInfo>({ name, sourceInfo: { source } }),
      ),
  } satisfies Partial<typeof f.pi.api>);
  assert.notEqual(f.pi.renderers("read", base), foreign);
  assert.notEqual(f.pi.renderers("codemode", base), foreign);
  assert.notEqual(f.pi.renderers("write", base), foreign, "unregistered calls are still drawn");
  assert.equal(f.pi.renderers("bash", base), foreign);
  const before = f.call("read", "before-foreign-bash", { path: "a.txt" });
  await f.pi.event(
    "message_end",
    {
      message: assistantMessage("", [
        { type: "toolCall", id: "foreign-bash", name: "bash", arguments: { command: "x" } },
      ]),
    },
    f.ctx,
  );
  const after = f.call("read", "after-foreign-bash", { path: "b.txt" });
  assert.notEqual(after.view.row.group, before.view.row.group, "an undrawn call is a boundary");
  const older = fakePi();
  Object.assign(older.api, { registerToolRenderer: undefined });
  assert.throws(() => installDisplay(older.api), /Pi .*: tool renderer API is unavailable/u);
});

test("filename clicks without inspector warn instead of opening", async () => {
  const f = await fixture();
  const args = { path: "a\u00a0b.txt" };
  const row = f.call("read", "missing-opener", args);
  const label = plain(row.view);
  row.view.handleMouse(mouse(label.indexOf(args.path) + 1));
  assert.match(f.notices.at(-1)?.[0] ?? "", /requires inspector/u);
});

test("reconstruction keeps images in persisted groups and failures discoverable", async () => {
  const f = await fixture();
  const assistant = (content: object[]) => ({ role: "assistant", content });
  const call = (id: string, path: string) => ({
    type: "toolCall",
    id,
    name: "read",
    arguments: { path },
  });
  const entries = [
    {
      type: "message",
      message: assistant([
        call("saved1", "a"),
        call("saved2", "b"),
        call("picture", "image.png"),
        call("after-image", "c"),
      ]),
    },
    ...["saved1", "saved2"].map((id) => ({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        ...result("SAVED_ERROR"),
        isError: id === "saved2",
      },
    })),
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "picture",
        toolName: "read",
        content: [{ type: "image", data: PIXEL_PNG, mimeType: "image/png" }],
        isError: false,
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "after-image",
        toolName: "read",
        ...result("after"),
        isError: false,
      },
    },
  ];
  for (const event of ["session_start", "session_tree", "session_compact"]) {
    await f.rebuild(event, entries);
    const view = f.call("read", "saved1", { path: "a" }).view;
    assert.equal(plain(view), "✓ Explored 3 files, viewed 1 image ▸");
    assert.equal(plain(f.call("read", "picture", { path: "image.png" }).view), "");
    view.handleMouse(mouse(0));
    assert.match(plain(view), /✗ Read b/u);
    assert(!plain(view).includes("SAVED_ERROR"));
    assert.match(plain(view), /Viewed image.png ▸/u);
    assert.match(plain(view), /Read c/u);
    view.handleMouse(mouse(0));
  }
  await f.rebuild("session_tree");
  assert(!plain(f.call("read", "new-branch", {}).view).includes("2 files"));
});

test("in-runtime reconstruction preserves rows and local expansion without editing entries", async () => {
  const f = await fixture();
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: ["a", "b"].map((id) => ({
          type: "toolCall",
          id,
          name: "edit",
          arguments: { path: `${id}.txt` },
        })),
      },
    },
    ...["a", "b"].map((id) => ({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "edit",
        ...result("done", { diff: `-1 before-${id}\n+1 after-${id}` }),
        isError: false,
      },
    })),
  ];
  const before = JSON.stringify(entries);
  for (const event of ["session_start", "session_tree", "session_compact"]) {
    await f.rebuild(event, entries);
    const view = f.call("edit", "a", { path: "a.txt" }).view;
    if (event === "session_start") {
      assert.equal(plain(view), "✓ Edited 2 files (+2 −2) ▸");
      view.handleMouse(mouse(0));
    }
    assert(plain(view).includes("Edited a.txt") && plain(view).includes("Edited b.txt"));
    assert.equal(plain(f.call("edit", "b", { path: "b.txt" }).view), "");
  }
  assert.equal(JSON.stringify(entries), before, "grouping is presentation-only");
});

test("Pi's searches and listings are drawn in their own words, and explore with reads", async () => {
  const f = await fixture();
  const grep = f.call("grep", "s-grep", { pattern: "parseList", path: "src", glob: "*.ts" });
  assert.equal(plain(grep.view), '… Searching "parseList" in src (*.ts) ▸');
  grep.result(result("src/a.ts:1: parseList"));
  assert.equal(plain(grep.view), '✓ Searched "parseList" in src (*.ts) ▸');
  f.call("find", "s-find", { pattern: "*.test.ts" }).result(result("a.test.ts"));
  f.call("ls", "s-ls", {}).result(result("a\nb"));
  f.call("read", "s-read", { path: "a.ts" }).result(result("x"));
  // Searches count together, per call; reads among only searches and listings explore.
  assert.equal(plain(grep.view), "✓ Ran 2 searches, listed 1 directory, explored 1 file ▸");
  f.expand(true);
  const expanded = plain(grep.view).split("\n");
  for (const line of [
    '  ✓ Searched "parseList" in src (*.ts) ▾',
    "    src/a.ts:1: parseList",
    '  ✓ Found "*.test.ts" ▾',
    "  ✓ Listed . ▾",
    "    b",
  ]) {
    assert(expanded.includes(line), `${line}\n${expanded.join("\n")}`);
  }
  // With a command among them, reads are reads again.
  f.call("bash", "s-bash", { command: "true" }).result(result(""));
  f.expand(false);
  assert.equal(
    plain(grep.view),
    "✓ Ran 2 searches, listed 1 directory, read 1 file, ran 1 command ▸",
  );
});

test("a summary counts the calls in progress and how many have finished", async () => {
  const f = await fixture();
  const first = f.call("bash", "tally-1", { command: "echo one" }, false);
  // In progress from its first argument: never `Run`, and counted even on its own.
  assert.equal(plain(first.view), "… Running 1 command ▸");
  first.result(result("one"));
  assert.equal(plain(first.view), "✓ Ran 1 command ▸");
  f.call("bash", "tally-2", { command: "echo two" }).result(result("two"));
  f.call("bash", "tally-3", { command: "sleep 9" });
  f.call("grep", "tally-4", { pattern: "x" }).result(result(""));
  assert.equal(plain(first.view), "… Running 1 command (2 finished), ran 1 search ▸");
  f.call("bash", "tally-3", { command: "sleep 9" }).result(result(""));
  assert.equal(plain(first.view), "✓ Ran 3 commands, ran 1 search ▸");
});

test("a tool with no renderer of its own is drawn as a plain call, grouped with Pi's own", async () => {
  const f = await fixture();
  const read = f.call("read", "g-read", { path: "a.ts" });
  read.result(result("x"));
  f.call("mcp__docs__search", "g-mcp", { query: "auth bug" }).result(
    result('{"hits":[{"title":"Auth"}]}'),
  );
  f.call("source_check", "g-check", { claim: "x" }).result(result("ok"));
  f.call("source_check", "g-check-2", { claim: "y" }).result(result("ok"));
  // An MCP tool counts by its server, any other by its name.
  assert.equal(
    plain(read.view),
    "✓ Read 1 file, called 1 docs tool, called source_check 2 times ▸",
  );
  f.expand(true);
  const expanded = plain(read.view).split("\n");
  for (const line of [
    // Named by its server and tool, and by what an argument says it is about.
    "  ✓ docs · search auth bug ▾",
    // JSON output laid out.
    "    {",
    '      "hits": [',
    // Without such an argument, all of them.
    '  ✓ source_check {"claim":"x"} ▾',
  ]) {
    assert(expanded.includes(line), `${line}\n${expanded.join("\n")}`);
  }
});

test("a call seen before Pi resolves its renderer joins its group once mirage draws it", async () => {
  const f = await fixture();
  const before = f.call("read", "late-read", { path: "a.ts" });
  const ask = (id: string, name: string) =>
    f.pi.event(
      "message_end",
      { message: assistantMessage("", [{ type: "toolCall", id, name, arguments: {} }]) },
      f.ctx,
    );
  // Pi reports the call before it draws it: until it resolves the tool's renderer, the call
  // holds its place and ends the group.
  await ask("late-call", "late_lookup");
  // Pi draws it, finding no renderer of its own: mirage draws it, in the read's group.
  const late = f.call("late_lookup", "late-call", {});
  assert.equal(late.view.row.group, before.view.row.group);
  assert.equal(plain(before.view), "… Reading 1 file, calling late_lookup ▸");
  // A tool that draws itself stays a boundary, and the next call starts a new group.
  const own: ToolRenderers = { renderCall: () => fake<Component>({}) };
  await ask("late-own", "drawn_elsewhere");
  assert.equal(
    f.pi.renderers("drawn_elsewhere", () => own),
    own,
  );
  const after = f.call("read", "after-own", { path: "b.ts" });
  assert.notEqual(after.view.row.group, before.view.row.group);
});

test("calls in progress show Pi's working spinner while Pi works, and stop spinning when done", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const read = f.call("read", "spin-read", { path: "a.txt" });
  assert.equal(plain(read.view), "⠋ Reading a.txt ▸");
  // The frame follows the clock, in the terminal's cyan, as headings are. A frame drew the row during the
  // interval, as Pi's own working indicator makes one do, so the timer asks for none.
  t.mock.timers.tick(80);
  assert.equal(plain(read.view), "⠙ Reading a.txt ▸");
  assert.equal(f.invalidations, 0, "frames drawn for anything else turn the spinner");
  assert(
    read.view
      .render(160)
      .map(unmark)[0]
      .startsWith(paint(themes.theme, "sky", "⠙")),
    "the spinner is the terminal's cyan",
  );
  // An interval in which no frame drew the row: the timer asks Pi to redraw it.
  t.mock.timers.tick(160);
  assert.equal(f.invalidations, 1, "the timer asks Pi to redraw when nothing else does");

  // A running command spins instead of its muted $, then shows the green $ when done.
  const command = f.call("bash", "spin-bash", { command: "npm test" });
  // The label shown stays its second before the group's takes its place.
  assert.equal(plain(read.view), "⠸ Reading a.txt ▸");
  t.mock.timers.tick(760);
  assert.match(plain(read.view), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Reading 1 file, running 1 command ▸$/u);
  read.result(result("done"));
  command.result(result("ok"));
  t.mock.timers.tick(1000);
  // Done, but more can join it while Pi works: it spins between its calls.
  assert.match(plain(read.view), /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Read 1 file, ran 1 command ▸$/u);
  // A user ! command ends the group: it stops spinning, and nothing redraws it any more.
  await f.pi.event("user_bash", {}, f.ctx);
  assert.equal(plain(read.view), "✓ Read 1 file, ran 1 command ▸");
  t.mock.timers.tick(80);
  const settled = f.invalidations;
  t.mock.timers.tick(800);
  assert.equal(f.invalidations, settled, "no redraws once the group can no longer grow");

  // When Pi is idle, a call left in progress stops on the muted ellipsis.
  const left = f.call("read", "spin-left", { path: "b.txt" });
  f.setBusy(false);
  assert.equal(plain(left.view), "… Reading b.txt ▸");
  t.mock.timers.tick(80);
  const idle = f.invalidations;
  t.mock.timers.tick(800);
  assert.equal(f.invalidations, idle, "the timer stopped when Pi went idle");
});

test("a group spins until something it cannot hold comes, or Pi stops working", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const spinning = (label: string) => new RegExp(`^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${label} ▸$`, "u");
  const first = f.call("bash", "open-a", { command: "npm test" });
  first.result(result("ok"));
  // Between calls, the model writing its next request: the group spins, not a tick.
  assert.match(plain(first.view), spinning("Ran 1 command"));
  const second = f.call("bash", "open-b", { command: "npm run lint" });
  assert.equal(second.view.row.group, first.view.row.group, "it joined the group");
  second.result(result("ok"));
  t.mock.timers.tick(1000);
  assert.match(plain(first.view), spinning("Ran 2 commands"));
  // A single call that more can join spins too, as a group of one.
  await f.pi.event("user_bash", {}, f.ctx);
  const alone = f.call("read", "open-read", { path: "a.txt" });
  alone.result(result("text"));
  assert.match(plain(alone.view), spinning("Read a.txt"));
  // The group stopped growing when the user ! command came: a tick, and the calls inside keep theirs.
  assert.equal(plain(first.view), "✓ Ran 2 commands ▸");
  // Text that follows ends it.
  await f.pi.event(
    "message_start",
    { message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
    f.ctx,
  );
  await f.pi.event(
    "message_update",
    { message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
    f.ctx,
  );
  assert.equal(plain(alone.view), "✓ Read a.txt ▸");
  // A group that could still grow stops spinning when Pi stops working, too.
  await f.pi.event("user_bash", {}, f.ctx);
  const last = f.call("bash", "open-last", { command: "true" });
  last.result(result(""));
  assert.match(plain(last.view), spinning("Ran 1 command"));
  f.setBusy(false);
  assert.equal(plain(last.view), "✓ Ran 1 command ▸");
});

test("a spinning group's label changes at most once a second, and once it stops, at once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const spinning = (label: string) => new RegExp(`^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${label} ▸$`, "u");
  const a = f.call("bash", "steady-a", { command: "one" });
  assert.match(plain(a.view), spinning("Running 1 command"));
  // Quick calls come and go within the second: the label shown stays.
  a.result(result("ok"));
  assert.match(plain(a.view), spinning("Running 1 command"));
  const b = f.call("bash", "steady-b", { command: "two" });
  assert.match(plain(a.view), spinning("Running 1 command"));
  b.result(result("ok"));
  t.mock.timers.tick(999);
  assert.match(plain(a.view), spinning("Running 1 command"));
  // Its second up, the latest shows. `Ran 1 command` and `Running 1 command (1 finished)`,
  // which came and went in between, never did.
  t.mock.timers.tick(1);
  assert.match(plain(a.view), spinning("Ran 2 commands"));
  // A later change waits its second too, and shows as it is then.
  const c = f.call("bash", "steady-c", { command: "three" });
  t.mock.timers.tick(500);
  assert.match(plain(a.view), spinning("Ran 2 commands"));
  t.mock.timers.tick(500);
  assert.match(plain(a.view), spinning("Running 1 command \\(2 finished\\)"));
  // Stopped, the label shows at once, with its tick.
  c.result(result("ok"));
  await f.pi.event("user_bash", {}, f.ctx);
  assert.equal(plain(a.view), "✓ Ran 3 commands ▸");
});

test("a lone call's arguments show as they stream; only its phase is held steady", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const spinning = (label: string) => new RegExp(`^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${label} ▸$`, "u");
  const read = f.call("read", "lone-stream", { path: "/tmp/pa" }, false);
  assert.match(plain(read.view), spinning("Reading /tmp/pa"));
  // The path fills in at once, as Pi streams it, not a second later.
  read.context.args = { path: "/tmp/partial-name.txt" };
  read.redraw();
  assert.match(plain(read.view), spinning("Reading /tmp/partial-name.txt"));
  // Its end, a change of phase, waits its second.
  read.result(result("text"));
  assert.match(plain(read.view), spinning("Reading /tmp/partial-name.txt"));
  t.mock.timers.tick(1000);
  assert.match(plain(read.view), spinning("Read /tmp/partial-name.txt"));
});

test("a lone edit that spins counts its changes once, not on every frame", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const change = f.call("edit", "counted-edit", { path: "a.ts" });
  change.result(result("done", { diff: "-1 before\n+1 after" }));
  const view = change.view as unknown as { changeSummary: (rows: unknown[]) => string };
  const counts = t.mock.method(view, "changeSummary");
  const first = plain(change.view);
  assert.match(first, /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Edited a\.ts \+1 −1 ▸$/u, "it spins: more can join it");
  const counted = counts.mock.callCount();
  assert(counted <= 1);
  t.mock.timers.tick(160);
  const second = plain(change.view);
  assert.notEqual(second[0], first[0], "the frame moved on");
  assert.equal(counts.mock.callCount(), counted, "its counts were kept");
});

test("a page of history, with a model of its own, never spins while Pi works", async () => {
  const f = await fixture({ busy: true });
  const archive = core.SessionManager.inMemory(f.dir);
  archive.appendMessage(
    assistantMessage("", [
      { type: "toolCall", id: "page-a", name: "read", arguments: { path: "a.txt" } },
    ]),
  );
  archive.appendMessage({
    role: "toolResult",
    toolCallId: "page-a",
    toolName: "read",
    content: [{ type: "text", text: "a" }],
    isError: false,
    timestamp: 1,
  });
  const page: HistoryPage = { entries: archive.getEntries(), cwd: f.dir };
  type Context = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
  const context = fake<Context>({
    args: { path: "a.txt" },
    toolCallId: "page-a",
    state: { [HISTORY_PAGE]: page },
    cwd: f.dir,
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    outputPad: 0,
    invalidate() {},
  });
  const view = f.tool("read").renderCall?.(context.args, themes.theme, context);
  assert.equal(plain(view as Component), "✓ Read a.txt ▸");
});

test("a group with a call nothing will end, as a saved session leaves one, is not growing", () => {
  const model = new ToolGroups();
  const row = model.addCall("left", "read", { path: "a.txt" }, root);
  assert(row && model.isGrowing(row.group));
  model.abandonUnfinished();
  assert.equal(model.isGrowing(row.group), false);
});

test("a spinner frame redraws a live group without building its output again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const read = component("read", "kept-read", { path: "a.ts" }, f.tool("read"), f.dir);
  read.updateResult({ ...result("const kept = 1;"), isError: false });
  const running = component("bash", "kept-bash", { command: "sleep 9" }, f.tool("bash"), f.dir);
  running.markExecutionStarted();
  f.expand(true);
  for (const item of [read, running]) {
    item.setExpanded(true);
  }
  assert.match(
    plain(read),
    /^\n⠋ Read 1 file, running 1 command ▾\n {2}✓ Read a\.ts ▾\n {4}const kept = 1;/u,
  );
  const view = internals(read).rendererState.view as unknown as {
    bodies: Map<string, { component: object }>;
  };
  const body = view.bodies.get("kept-read")?.component;
  assert(body, "the read's output is built");
  // The spinner's own request reaches the row as any redraw does: Pi invalidates it, then
  // calls its renderers.
  const invalidated = t.mock.method(read, "invalidate");
  t.mock.timers.tick(160);
  assert.equal(invalidated.mock.callCount(), 1);
  assert.match(plain(read), /^\n⠹ Read 1 file, running 1 command ▾/u, "the frame moved on");
  assert.equal(view.bodies.get("kept-read")?.component, body, "its output was not built again");
  // Anything else that invalidates the row, such as a theme change, builds it afresh.
  read.invalidate();
  plain(read);
  assert.notEqual(view.bodies.get("kept-read")?.component, body);
});

test("a spinner frame lays out no call again, one in progress included, nor does Pi going idle", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const f = await fixture({ busy: true });
  const read = component("read", "still-read", { path: "a.ts" }, f.tool("read"), f.dir);
  read.updateResult({ ...result("const kept = 1;"), isError: false });
  const running = component("bash", "still-bash", { command: "make" }, f.tool("bash"), f.dir);
  running.markExecutionStarted();
  running.updateResult({ ...result("BUILDING"), isError: false }, true);
  f.expand(true);
  for (const item of [read, running]) {
    item.setExpanded(true);
  }
  const glyphs = (frame: string) => [...plain(read)].filter((glyph) => glyph === frame).length;
  assert.match(
    plain(read),
    /^\n⠋ Read 1 file, running 1 command ▾\n.*\n.*\n {2}⠋ make ▾\n {4}BUILDING/u,
  );
  const view = internals(read).rendererState.view as unknown as {
    entry: () => void;
    bodies: Map<string, { component: object }>;
  };
  const body = view.bodies.get("still-read")?.component;
  assert(body, "the read's output is built");
  const laidOut = t.mock.method(view, "entry");
  t.mock.timers.tick(80);
  assert.equal(glyphs("⠙"), 2, "the group and the command it runs show the new frame");
  assert.equal(glyphs("⠋"), 0);
  assert.equal(laidOut.mock.callCount(), 0, "no call was laid out again");
  // Pi stops working: the spinner stops, and what was built stays.
  f.setBusy(false);
  t.mock.timers.tick(80);
  assert.match(plain(read), /^\n… Read 1 file, running 1 command ▾\n.*\n.*\n {2}\$ make ▾/u);
  assert.equal(laidOut.mock.callCount(), 1, "only the command, which no longer spins");
  assert.equal(view.bodies.get("still-read")?.component, body, "the read's output was kept");
  // Nothing changed since: Pi gets the very lines it got, and need not compare them.
  assert.equal(read.render(160), read.render(160));
});

test("arguments Pi hands again unchanged draw nothing afresh; new ones do", async () => {
  const f = await fixture();
  f.expand(true);
  const a = f.call("read", "same-a", { path: "a.ts" });
  const b = f.call("read", "same-b", { path: "b.ts" });
  const output = result("const b = 1;");
  a.result(result("const a = 1;"));
  b.result(output);
  assert.equal(b.view.row.group, a.view.row.group);
  const lines = a.view.render(160);
  // Pi hands a call's arguments again each time it draws it, and as its message grows, and its
  // result each time it draws it.
  a.redraw();
  b.redraw();
  b.result(output);
  const calls = [
    { type: "toolCall" as const, id: "same-a", name: "read", arguments: { path: "a.ts" } },
    { type: "toolCall" as const, id: "same-b", name: "read", arguments: { path: "b.ts" } },
  ];
  await f.pi.event("message_update", { message: assistantMessage("", calls) }, f.ctx);
  assert.equal(a.view.render(160), lines, "the group draws the lines it drew");
  b.context.args = { path: "c.ts" };
  b.redraw();
  assert.match(plain(a.view), /Read c\.ts/u, "new arguments are drawn");
});

test("an image read by a model that takes no images says so once expanded", async () => {
  const f = await fixture();
  const read = component("read", "blind-read", { path: "picture.png" }, f.tool("read"), f.dir);
  read.updateResult({
    content: [
      { type: "text", text: "Read image file [image/png]" },
      { type: "image", data: PIXEL_PNG, mimeType: "image/png" },
    ],
    details: { imageUnsupportedByModel: "text-only" },
    isError: false,
  });
  assert.equal(plain(read), "\n✓ Viewed picture.png ▸");
  f.expand(true);
  read.setExpanded(true);
  assert.match(
    plain(read),
    /\n {2}\[text-only does not support images; it saw a placeholder instead\]/u,
  );
});

test("a result Pi reports again keeps the output built for it", async () => {
  const f = await fixture();
  const read = component("read", "again-read", { path: "a.ts" }, f.tool("read"), f.dir);
  read.updateResult({ ...result("const kept = 1;"), isError: false });
  f.expand(true);
  read.setExpanded(true);
  assert.match(plain(read), /^\n✓ Read a\.ts ▾\n {2}const kept = 1;/u);
  const view = internals(read).rendererState.view as unknown as {
    bodies: Map<string, { component: object }>;
    made: Map<string, object>;
  };
  const body = view.bodies.get("again-read")?.component;
  const highlighted = view.made.get("again-read");
  assert(body && highlighted, "the read's output is built and highlighted");
  // Pi reports a result once more when it records it: the same text, in a new object.
  read.updateResult({ ...result("const kept = 1;"), isError: false });
  plain(read);
  assert.equal(view.made.get("again-read"), highlighted, "it was not highlighted again");
  assert.equal(view.bodies.get("again-read")?.component, body, "nor laid out again");
  // A result that differs is built.
  read.updateResult({ ...result("const kept = 2;"), isError: false });
  assert.match(plain(read), /const kept = 2;/u);
  assert.notEqual(view.bodies.get("again-read")?.component, body);
});

test("a write's content is highlighted line by line while it streams, and kept once it finishes", async () => {
  const f = await fixture();
  const path = join(f.dir, "streamed.ts");
  const lines = ["/* a comment", "that spans lines */", "const one = 1;", "const two = 2;"];
  const write = f.call("write", "streamed", { path, content: lines.slice(0, 1).join("\n") }, false);
  f.expand(true);
  const drawn = () => write.view.render(160).map(unmark);
  const streaming = (write.view as unknown as { streaming: Map<string, { lines: string[] }> })
    .streaming;
  drawn();
  const first = streaming.get("streamed")?.lines;
  assert.equal(first?.length, 1);
  for (let count = 2; count <= lines.length; count++) {
    write.context.args = { path, content: lines.slice(0, count).join("\n") };
    write.redraw();
    drawn();
    assert.equal(streaming.get("streamed")?.lines, first, "the same lines grow, none is redone");
    assert.equal(first?.length, count);
  }
  // Its first lines are highlighted together, so the comment is one colour across both.
  const whole = core.highlightCode(lines.join("\n"), "typescript");
  assert.deepEqual(first, whole);
  const streamed = drawn();
  // Finished, it keeps the lines it streamed, as Pi's own row does: no new highlighting, and no
  // new layout either.
  write.result(result("Successfully wrote"));
  assert.deepEqual(drawn().slice(1), streamed.slice(1), "the same lines once it has finished");
  assert.equal(streaming.get("streamed")?.lines, first);
});

test("a streaming write is drawn in chunks that wrap exactly as the finished write does", async () => {
  const f = await fixture();
  const lines = [
    ...Array.from({ length: 60 }, (_, i) => `export const value${i} = "${"x".repeat(i * 3)}";`),
    // A whole chunk of blank lines still draws its lines.
    ...Array.from({ length: 55 }, () => ""),
    "  indented after blanks",
    "",
  ];
  const write = f.call("write", "chunked", {
    path: join(f.dir, "a.ts"),
    content: lines.join("\n"),
  });
  f.expand(true);
  const streaming = plain(write.view, 90).split("\n");
  write.result(result("Successfully wrote"));
  const finished = plain(write.view, 90).split("\n");
  assert(streaming.length > lines.length, "long lines wrapped");
  assert.deepEqual(streaming.slice(1), finished.slice(1));
});

test("multi-step commands are drawn one step per line, with where they ran and how they failed", async () => {
  const f = await fixture();
  const row = f.call("bash", "steps", {
    command: "cd ~/src/app && jj status && printf 'conflicts:\\n' && jj resolve --list",
  });
  row.result(result("Working copy clean\n\nCommand exited with code 2"), true);
  assert.equal(plain(row.view), "✗ Ran 1 command ▸");
  // Expanded, the command one step per line, then its output.
  f.expand(true);
  const expanded = plain(row.view).split("\n");
  assert.deepEqual(expanded.slice(0, 4), [
    "✗ Ran 1 command ▾",
    "  $ jj status && \\",
    "      printf 'conflicts:\\n' && \\",
    "      jj resolve --list (in ~/src/app) (exit code: 2)",
  ]);
  const lines = row.view.render(160).map(unmark);
  assert(
    lines[1].trimStart().startsWith(paint(themes.theme, "red", themes.theme.bold("$"))),
    "a failed command's $ is red",
  );
  assert(lines[1].includes(themes.theme.bold("jj")), "command names are bold");
  // The command's lines show the whole command, so the output does not repeat it.
  assert.equal(expanded[4]?.trim(), "Working copy clean");
  assert(!expanded.some((line) => line.trimStart().startsWith("$ cd")), "no repeated command");
});

test("a call whose drawing throws keeps its row, with one warning, and Pi goes on", async (t) => {
  const f = await fixture();
  const slot = f.call("read", "guarded", { path: "a.ts" });
  slot.result(result("text"));
  const before = plain(slot.view);
  assert.match(before, /Read a\.ts/u);
  const broken = t.mock.method(themes.Theme.prototype, "fg", () => {
    throw new Error("no such colour");
  });
  slot.view.invalidate();
  assert.equal(plain(slot.view), before, "as last drawn");
  assert.match(plain(slot.view, 100), /^Row not drawn: no such colour$/u);
  await Promise.resolve();
  assert.equal(f.notices.length, 1);
  assert.match(String(f.notices[0]?.[0]), /^Mirage: Pi .* could not be drawn/u);
  broken.mock.restore();
  assert.equal(plain(slot.view, 100), before, "drawn again once it can be");
  f.notices.length = 0; // Expected here: the fixture fails on any other.
});
