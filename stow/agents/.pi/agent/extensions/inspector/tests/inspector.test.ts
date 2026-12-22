// Inspector's unit tests: links, file resolution, and handing the terminal to the editor.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
  AgentToolResult,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { Component, Container, EditorComponent } from "@earendil-works/pi-tui";
import { type FileToolName, OPEN_FILE_EVENT, type OpenFileRequest } from "../../shared/protocol.ts";
import { fake, fakePi } from "../../test/fake-pi.ts";
import { core, load, tui } from "../../test/pi.ts";

const { default: installInspector } = await load<typeof import("../index.ts")>(
  "../index.ts",
  import.meta.url,
);
const { resolveToolFile } = await load<typeof import("../paths.ts")>(
  "../paths.ts",
  import.meta.url,
);

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type FactoryArgs = Parameters<CustomFactory>;
type Notice = Parameters<ExtensionContext["ui"]["notify"]>;
/** A stand-in InteractiveMode whose dialog methods, private ones included, are Pi's own. */
interface DialogHost {
  editor: EditorComponent;
  readonly editorContainer: Container;
  showExtensionCustom: (factory: CustomFactory) => Promise<unknown>;
}
interface Dialogs {
  host: DialogHost;
  focus: () => unknown;
  /** The editor slot shows the current editor, focused, and no dialog status remains. */
  assertEditorRestored: () => void;
}

/**
 * Runs Pi's own custom-component lifecycle and the dialog stack behind it: the stand-in is
 * built on the real prototype, so it supplies only state. Dialog code reading state the
 * stand-in lacks fails by name rather than as a TypeError inside Pi.
 */
function dialogHost(
  editor: EditorComponent,
  terminal: { stop: () => void; start: () => void },
): Dialogs {
  let focused: unknown = editor;
  const blocked = new Map<string, unknown>();
  const editorContainer = new tui.Container();
  editorContainer.addChild(editor);
  const state = {
    editor,
    editorContainer,
    keybindings: {},
    activeSelectorDispose: undefined,
    extensionDialogs: [],
    programStatus: {
      setBlocked: (source: string, status: unknown) =>
        status === undefined ? blocked.delete(source) : blocked.set(source, status),
    },
    ui: {
      ...terminal,
      requestRender() {},
      setFocus(component: unknown) {
        focused = component;
      },
    },
  };
  const target: object = Object.create(
    core.InteractiveMode.prototype,
    Object.getOwnPropertyDescriptors(state),
  );
  const host = new Proxy(target, {
    get(object, key, receiver) {
      if (typeof key === "string" && !(key in object)) {
        throw new Error(`Pi's dialog code reads InteractiveMode.${key}, which the stand-in lacks.`);
      }
      return Reflect.get(object, key, receiver);
    },
  }) as DialogHost;
  return {
    host,
    focus: () => focused,
    assertEditorRestored() {
      const slot = host.editorContainer.children;
      assert(slot.length === 1 && slot[0] === host.editor, "the editor slot shows the editor");
      assert.equal(focused, host.editor, "focus returns to the editor");
      assert.equal(blocked.size, 0, "no dialog status remains");
    },
  };
}

const root = mkdtempSync(join(tmpdir(), "pi-inspector-"));
after(() => rmSync(root, { recursive: true, force: true }));

const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (predicate()) {
      return;
    }
    await delay(5);
  }
  throw new Error("Timed out waiting for editor lifecycle");
};
const firstText = (output: AgentToolResult<unknown>) => {
  const part = output.content[0];
  assert(part?.type === "text", "text result");
  return part.text;
};
const request = (path: string, cwd: string, tool: FileToolName = "read"): OpenFileRequest => ({
  path,
  cwd,
  tool,
  accepted: false,
});

test("filename resolution matches Pi: as written, then other spellings for a file that must exist", async () => {
  const dir = mkdtempSync(join(root, "paths-"));
  const ctx = fake<ExtensionToolContext>({
    cwd: dir,
    tools: [],
    async executeTool() {
      throw new Error("Unexpected nested execution in path fixture.");
    },
  });
  const read = core.createReadToolDefinition(dir);
  const edit = core.createEditToolDefinition(dir);
  const write = core.createWriteToolDefinition(dir);
  // Each file holds its own name, so what Pi's tools read and change shows which one they took.
  const create = (name: string) => writeFileSync(join(dir, name), name);
  const resolve = (path: string, tool: FileToolName) => resolveToolFile({ path, cwd: dir, tool });
  const existing = async (path: string, name: string) => {
    create(name);
    const target = join(dir, name);
    assert.equal(
      firstText(await read.execute("read", { path }, undefined, undefined, ctx)),
      name,
      `Pi reads ${JSON.stringify(name)}`,
    );
    const edits = [{ oldText: name, newText: "edited" }];
    await edit.execute("edit", { path, edits }, undefined, undefined, ctx);
    assert.equal(readFileSync(target, "utf8"), "edited", `Pi edits ${JSON.stringify(name)}`);
    assert.equal(await resolve(path, "read"), target);
    assert.equal(await resolve(path, "edit"), target);
  };

  // A name that exists as written wins over its other spellings, and keeps its leading @.
  create("a b.txt");
  await existing("a\u00a0b.txt", "a\u00a0b.txt");
  await existing("@a b.txt", "@a b.txt");
  await existing(pathToFileURL(join(dir, "a b.txt")).href, "a b.txt");
  // Otherwise a spelling that names a file does: plain spaces, and macOS's screenshot names.
  await existing("c\u00a0d.txt", "c d.txt");
  await existing("Screenshot 1.00 PM.txt", "Screenshot 1.00\u202fPM.txt");

  // Pi writes the path as written, whatever other spelling exists.
  for (const path of ["c\u00a0d.txt", "@new.txt"]) {
    await write.execute("write", { path, content: "written" }, undefined, undefined, ctx);
    const target = await resolve(path, "write");
    assert.equal(target, join(dir, path));
    assert.equal(readFileSync(target, "utf8"), "written");
  }
});

test("the dialog stand-in drives Pi's own dialog stack for components that stay on screen", async () => {
  let draft = "DRAFT";
  const editor = fake<EditorComponent>({
    getText: () => draft,
    setText: (value) => {
      draft = value;
    },
    render: () => [],
    invalidate() {},
  });
  const { host, focus, assertEditorRestored } = dialogHost(editor, { stop() {}, start() {} });
  const component: Component = { render: () => [], invalidate() {} };
  let close: ((result: unknown) => void) | undefined;
  const shown = host.showExtensionCustom((_tui, _theme, _keys, done) => {
    close = done;
    return component;
  });
  await waitFor(() => host.editorContainer.children[0] === component);
  assert.equal(focus(), component);
  close?.("closed");
  assert.equal(await shown, "closed");
  assertEditorRestored();
  assert.equal(draft, "DRAFT");
});

test("real Pi dialog code returns the editor with newer drafts on Vim success, failure and session replacement", async (t) => {
  const oldVisual = process.env.VISUAL;
  const stdout = process.stdout.write;
  t.mock.method(
    process.stdout,
    "write",
    function (this: typeof process.stdout, chunk: unknown, ...args: unknown[]) {
      return chunk === "\x1b[2J\x1b[H" ? true : Reflect.apply(stdout, this, [chunk, ...args]);
    },
  );
  try {
    for (const scenario of [
      "success",
      "cleared-draft",
      "multiline-draft",
      "exit-error",
      "signal",
      "spawn-error",
      "new",
      "resume",
      "fork",
      "reload",
      "quit",
      "stubborn",
    ]) {
      await t.test(scenario, async () => {
        const dir = mkdtempSync(join(root, "draft-"));
        const path = join(dir, "literal.txt");
        const ready = join(dir, "ready");
        const gate = join(dir, "exit");
        writeFileSync(path, "safe\n");
        const editor = join(dir, "editor.mjs");
        writeFileSync(
          editor,
          `#!${process.execPath}\nimport { existsSync, readFileSync, writeFileSync } from 'node:fs';
process.on('SIGTERM', () => { ${scenario === "stubborn" ? "" : "setTimeout(() => process.exit(0), 80);"} });
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setInterval(() => { if (existsSync(${JSON.stringify(gate)})) {
  const code = readFileSync(${JSON.stringify(gate)}, 'utf8');
  if (code === 'signal') process.kill(process.pid, 'SIGKILL'); else process.exit(Number(code));
} }, 5);\n`,
          { mode: 0o700 },
        );
        process.env.VISUAL = scenario === "spawn-error" ? join(dir, "missing") : editor;
        let alive = true;
        let finished = 0;
        let starts = 0;
        let stops = 0;
        let staleAccesses = 0;
        const notices: Notice[] = [];
        const latest =
          scenario === "cleared-draft"
            ? ""
            : scenario === "multiline-draft"
              ? "LATEST_DRAFT\n日本語\n"
              : "LATEST_DRAFT";
        const failed = ["spawn-error", "exit-error", "signal"].includes(scenario);
        const makeEditor = (initial: string) => {
          let text = initial;
          return fake<EditorComponent>({
            getText: () => text,
            setText: (value) => {
              text = value;
            },
            render: () => [],
            invalidate() {},
          });
        };
        const { host, assertEditorRestored } = dialogHost(makeEditor("ORIGINAL_DRAFT"), {
          stop() {
            stops++;
            host.editor.setText(latest);
          },
          start() {
            assert(alive, "never restart an obsolete TUI");
            starts++;
          },
        });
        const ui = fake<ExtensionContext["ui"]>({
          notify: (...args) => notices.push(args),
          getEditorText: () => host.editor.getText(),
          setEditorText: (text) => host.editor.setText(text),
          custom: <T>(factory: CustomFactory) =>
            host.showExtensionCustom(factory).finally(() => {
              finished++;
            }) as Promise<T>,
        });
        const ctx = fake<ExtensionContext>({
          mode: "tui",
          get ui() {
            if (!alive) {
              staleAccesses++;
              throw new Error("stale context");
            }
            return ui;
          },
        });
        const pi = fakePi();
        installInspector(pi.api);
        let pid: number | undefined;
        try {
          await pi.event("session_start", {}, ctx);
          pi.events.emit(OPEN_FILE_EVENT, request(path, dir));
          if (scenario !== "spawn-error") {
            await waitFor(() => {
              try {
                pid = Number(readFileSync(ready, "utf8"));
                return pid > 0;
              } catch {
                return false;
              }
            });
          }
          const replacement = ["new", "resume", "fork", "reload", "quit", "stubborn"].includes(
            scenario,
          );
          if (replacement) {
            let settled = false;
            const shutdown = pi
              .event("session_shutdown", { reason: scenario === "stubborn" ? "quit" : scenario })
              .then(() => {
                settled = true;
              });
            await delay(10);
            assert(!settled, "shutdown waits for the editor and native dialog cleanup");
            await shutdown;
            assert.equal(finished, 1);
            assert.equal(host.editor.getText(), latest);
            assertEditorRestored();
            assert.equal(starts, scenario === "quit" || scenario === "stubborn" ? 0 : 1);
            // Only now does Pi invalidate the outgoing runtime and replace its editor.
            alive = false;
            host.editor = makeEditor("REPLACEMENT_SESSION_DRAFT");
            await delay(100);
            assert.equal(host.editor.getText(), "REPLACEMENT_SESSION_DRAFT");
            assert.equal(staleAccesses, 0);
            assert.throws(() => process.kill(pid ?? 0, 0), { code: "ESRCH" });
          } else {
            if (scenario !== "spawn-error") {
              writeFileSync(
                gate,
                scenario === "signal" ? "signal" : scenario === "exit-error" ? "7" : "0",
              );
            }
            await waitFor(() => finished === 1 && (!failed || notices.length === 1));
            assert.equal(host.editor.getText(), latest);
            assertEditorRestored();
            assert.equal(starts, 1);
          }
          assert.equal(stops, 1);
          assert.equal(notices.length, failed ? 1 : 0);
        } finally {
          if (pid) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
          await pi.event("session_shutdown", { reason: "quit" });
        }
      });
    }
  } finally {
    if (oldVisual === undefined) {
      delete process.env.VISUAL;
    } else {
      process.env.VISUAL = oldVisual;
    }
  }
});

test("the editor is the one Pi's external editor key runs: its setting first, its words split", async () => {
  const dir = mkdtempSync(join(root, "command-"));
  const editor = join(dir, "fake-editor");
  const log = join(dir, "editor.log");
  writeFileSync(editor, '#!/bin/sh\nprintf "%s\\n" "$@" > "$VIM_TEST_LOG"\n', { mode: 0o700 });
  const path = join(dir, "file.txt");
  writeFileSync(path, "safe\n");
  let externalEditor: string | undefined = `${editor}  --wait  -n`;
  const pi = fakePi(() => ({ externalEditor }));
  let finished = 0;
  const notices: Notice[] = [];
  installInspector(pi.api);
  const ctx = fake<ExtensionContext>({
    mode: "tui",
    cwd: dir,
    ui: {
      notify: (...args) => notices.push(args),
      getEditorText: () => "draft",
      setEditorText() {},
      custom: async <T>(factory: CustomFactory) => {
        let result: unknown;
        try {
          await factory(
            fake<FactoryArgs[0]>({ stop() {}, start() {}, requestRender() {} }),
            fake<FactoryArgs[1]>({}),
            fake<FactoryArgs[2]>({}),
            (value) => {
              result = value;
            },
          );
          return result as T;
        } finally {
          finished++;
        }
      },
    },
  });
  const oldVisual = process.env.VISUAL;
  const oldLog = process.env.VIM_TEST_LOG;
  const oldWrite = process.stdout.write;
  process.env.VISUAL = join(dir, "missing-editor");
  process.env.VIM_TEST_LOG = log;
  process.stdout.write = function (
    this: typeof process.stdout,
    chunk: unknown,
    ...args: unknown[]
  ) {
    return chunk === "\x1b[2J\x1b[H" ? true : Reflect.apply(oldWrite, this, [chunk, ...args]);
  } as typeof process.stdout.write;
  try {
    await pi.event("session_start", {}, ctx);
    pi.events.emit(OPEN_FILE_EVENT, request(path, dir));
    await waitFor(() => finished === 1);
    assert.deepEqual(notices, []);
    assert.equal(readFileSync(log, "utf8"), ["--wait", "-n", "--", path, ""].join("\n"));
    // Without the setting, $VISUAL, its words split too.
    externalEditor = undefined;
    process.env.VISUAL = `${editor} -f`;
    pi.events.emit(OPEN_FILE_EVENT, request(path, dir));
    await waitFor(() => finished === 2);
    assert.deepEqual(notices, []);
    assert.equal(readFileSync(log, "utf8"), ["-f", "--", path, ""].join("\n"));
  } finally {
    await pi.event("session_shutdown");
    process.stdout.write = oldWrite;
    for (const [name, value] of [
      ["VISUAL", oldVisual],
      ["VIM_TEST_LOG", oldLog],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test("Vim works while busy, keeps literal filenames safe, and handles cancellation/errors/shutdown", async () => {
  const dir = mkdtempSync(join(root, "busy-"));
  const pi = fakePi();
  const terminal: string[] = [];
  const notices: Notice[] = [];
  let finished = 0;
  installInspector(pi.api);
  assert.equal(pi.tools.size, 0);
  const ctx = fake<ExtensionContext>({
    mode: "tui",
    cwd: dir,
    isIdle() {
      throw new Error("must not require idle");
    },
    ui: {
      notify: (...args) => notices.push(args),
      getEditorText: () => "draft",
      setEditorText() {},
      custom: async <T>(factory: CustomFactory) => {
        let result: unknown;
        try {
          await factory(
            fake<FactoryArgs[0]>({
              stop: () => terminal.push("stop"),
              start: () => terminal.push("start"),
              requestRender: () => terminal.push("render"),
            }),
            fake<FactoryArgs[1]>({}),
            fake<FactoryArgs[2]>({}),
            (value) => {
              result = value;
            },
          );
          return result as T;
        } finally {
          finished++;
        }
      },
    },
  });
  const path = join(dir, "-file space 日本語;$(echo unsafe).txt");
  writeFileSync(path, "safe\n");
  const editor = join(dir, "fake-editor");
  const log = join(dir, "editor.log");
  writeFileSync(editor, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "$VIM_TEST_LOG"\n', {
    mode: 0o700,
  });
  const oldVisual = process.env.VISUAL;
  const oldLog = process.env.VIM_TEST_LOG;
  const oldWrite = process.stdout.write;
  const open = () => {
    const value = request(path, dir);
    pi.events.emit(OPEN_FILE_EVENT, value);
    return value;
  };
  process.env.VISUAL = editor;
  process.env.VIM_TEST_LOG = log;
  process.stdout.write = function (
    this: typeof process.stdout,
    chunk: unknown,
    ...args: unknown[]
  ) {
    return chunk === "\x1b[2J\x1b[H" ? true : Reflect.apply(oldWrite, this, [chunk, ...args]);
  } as typeof process.stdout.write;
  try {
    await pi.event("session_start", {}, ctx);
    assert(open().accepted);
    await waitFor(() => finished === 1);
    assert.deepEqual(terminal, ["stop", "start", "render"]);
    assert.equal(readFileSync(log, "utf8"), [realpathSync(dir), "--", path, ""].join("\n"));
    assert.equal(notices.length, 0);
    process.env.VISUAL = join(dir, "missing-editor");
    open();
    await waitFor(() => notices.length === 1);
    assert.deepEqual(terminal.slice(-3), ["stop", "start", "render"]);
    assert.equal(notices[0][1], "error");
    pi.events.emit(OPEN_FILE_EVENT, request(dir, dir));
    await waitFor(() => notices.length === 2);
    assert.match(notices[1][0], /regular files/u);
    writeFileSync(editor, "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
    process.env.VISUAL = editor;
    terminal.length = 0;
    const before = finished;
    open();
    open();
    await waitFor(() => terminal.length > 0);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await delay(100);
    clearInterval(timer);
    assert(ticks >= 3);
    await pi.event("session_shutdown");
    await waitFor(() => finished > before);
    assert.deepEqual(terminal, ["stop"]);
    assert(!open().accepted);
    await pi.event("session_start", {}, ctx);
    terminal.length = 0;
    open();
    await pi.event("session_shutdown");
    await delay(20);
    assert.deepEqual(terminal, [], "a stale request cannot take terminal ownership");
  } finally {
    await pi.event("session_shutdown");
    process.stdout.write = oldWrite;
    if (oldVisual === undefined) {
      delete process.env.VISUAL;
    } else {
      process.env.VISUAL = oldVisual;
    }
    if (oldLog === undefined) {
      delete process.env.VIM_TEST_LOG;
    } else {
      process.env.VIM_TEST_LOG = oldLog;
    }
  }
});
