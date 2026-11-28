import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { UserMessage } from "@earendil-works/pi-ai";
import type {
  CustomEditor,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { type Fake, fake, fakePi } from "../../test/fake-pi.ts";
import { core, load, piModule, themes, tui } from "../../test/pi.ts";

type Keybindings = typeof import("@earendil-works/pi-coding-agent/dist/core/keybindings.js");
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type Indicators =
  typeof import("@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js");

const { default: install } = await load<typeof import("../index.ts")>(
  "../index.ts",
  import.meta.url,
);
const { KeybindingsManager } = await piModule<Keybindings>("dist/core/keybindings.js");
const { WorkingStatusIndicator } = await piModule<Indicators>(
  "dist/modes/interactive/components/status-indicator.js",
);
const { stripTerminalSequences, visibleWidth } = tui;

function fixture(
  t: TestContext,
  {
    mode = "tui",
    bindings = {},
    previous,
    reason = "startup",
    prompts = [],
  }: {
    mode?: ExtensionContext["mode"];
    bindings?: ConstructorParameters<Keybindings["KeybindingsManager"]>[0];
    /** The editor another extension set before this one. */
    previous?: EditorFactory;
    /** Why the first session start happened. */
    reason?: SessionStartEvent["reason"];
    /** The session's user messages, oldest first. */
    prompts?: UserMessage["content"][];
  } = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pi = fakePi();
  const sessionManager = core.SessionManager.inMemory(process.cwd());
  for (const content of prompts) {
    sessionManager.appendMessage({ role: "user", content, timestamp: 1 });
  }
  let editor: CustomEditor | undefined;
  let current = previous;
  let renders = 0;
  let idle = false;
  let escapes = 0;
  let notices = 0;
  install(pi.api);
  const host = fake<TUI>({
    terminal: { rows: 40 } as Fake<TUI["terminal"]>,
    requestRender() {
      renders++;
    },
  });
  const indicator = new WorkingStatusIndicator(host, "Working", { frames: ["⠋"] });
  t.after(() => indicator.dispose());
  let footer: Component | undefined;
  const ctx = fake<ExtensionContext>({
    mode,
    isIdle: () => idle,
    sessionManager,
    getContextUsage: () => undefined,
    ui: {
      theme: themes.theme,
      setFooter(factory) {
        footer = factory?.(
          host,
          themes.theme,
          fake<Parameters<NonNullable<typeof factory>>[2]>({
            getGitBranch: () => "main",
            getExtensionStatuses: () => new Map(),
            getAvailableProviderCount: () => 1,
          }),
        );
      },
      notify() {
        notices++;
      },
      setStatus() {
        assert.fail("The hint must not add a footer row");
      },
      setWidget() {
        assert.fail("The hint must not add a widget row");
      },
      setWorkingMessage(message) {
        indicator.setMessage(message ?? "Working");
      },
      getEditorComponent: () => current,
      setEditorComponent(factory) {
        current = factory;
        const created = factory?.(
          host,
          themes.getEditorTheme(),
          new KeybindingsManager(bindings),
        ) as CustomEditor;
        created.setWorkingStatusIndicator(indicator);
        // Pi wires the default editor's dynamic interrupt handler this way.
        created.onEscape = () => escapes++;
        editor = created;
      },
    },
  });
  const emit = (name: string, event: object = {}) => pi.emit(name, event, ctx);
  emit("session_start", { reason });
  // Pi works: a response runs, and its working indicator shows it from the turn's start.
  emit("turn_start");
  t.after(() => emit("session_shutdown"));
  return {
    emit,
    get editor() {
      assert(editor, "terminal editor installed");
      return editor;
    },
    get installed() {
      return editor !== undefined;
    },
    /** The hint, on the box's bottom border, where the working status is. */
    get status() {
      const border = this.editor
        .render(100)
        .map(stripTerminalSequences)
        .find((row) => row.startsWith("╰"));
      return border?.match(/Press Esc again to stop/u)?.[0];
    },
    get footer() {
      return footer;
    },
    get renders() {
      return renders;
    },
    get escapes() {
      return escapes;
    },
    get notices() {
      return notices;
    },
    set idle(value: boolean) {
      idle = value;
    },
  };
}

for (const key of ["\x1b", "\x1b[27u"]) {
  test(`first Escape arms, second invokes Pi's handler (${JSON.stringify(key)})`, (t) => {
    const f = fixture(t);
    f.editor.setText("keep this draft");
    assert.equal(f.editor.embedWorkingStatus, true);
    f.editor.handleInput(key);
    assert.equal(f.escapes, 0);
    assert.match(f.status ?? "", /Press Esc again/u);
    t.mock.timers.tick(1499);
    f.editor.handleInput(key);
    assert.equal(f.escapes, 1);
    assert.equal(f.status, undefined);
    assert.equal(f.editor.getText(), "keep this draft");
  });
}

test("1.5 seconds expires the confirmation and the next Escape only arms again", (t) => {
  const f = fixture(t);
  f.editor.handleInput("\x1b");
  t.mock.timers.tick(1499);
  assert.equal(f.status, "Press Esc again to stop");
  t.mock.timers.tick(1);
  assert.equal(f.status, undefined);
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 0);
  assert.match(f.status ?? "", /Press Esc again/u);
});

test("the hint replaces Working beside the spinner without changing the layout", (t) => {
  const f = fixture(t);
  f.editor.setText("keep this draft\nsecond line");
  for (const width of [1, 5, 20, 35, 60, 100]) {
    const before = f.editor.render(width);
    // The status is on the box's bottom border; narrower than the box, on Pi's top border.
    const bottom = before.findIndex((row) => stripTerminalSequences(row).startsWith("╰"));
    const at = width >= 12 ? bottom : 0;
    assert(at >= 0, `a status border at ${width} columns`);
    const renders = f.renders;
    f.editor.handleInput("\x1b");
    assert.equal(f.renders, renders + 1, "arming requests a repaint");
    const armed = f.editor.render(width);
    assert.equal(armed.length, before.length, "no added rows");
    for (const [index, row] of armed.entries()) {
      if (index !== at) {
        assert.equal(row, before[index], "draft, cursor and other borders stay put");
      }
    }
    assert.equal(visibleWidth(armed[at]), width, "border does not wrap");
    assert.match(stripTerminalSequences(armed[at]), /⠋/u, "keep Pi's spinner");
    if (width >= 60) {
      assert.match(stripTerminalSequences(armed[at]), /⠋ Press Esc again/u);
    }
    t.mock.timers.tick(1500);
    assert.equal(f.renders, renders + 2, "expiry repaints even without keyboard input");
    assert.deepEqual(f.editor.render(width), before, "restore Pi's original working status");
  }
});

test("other input disarms and continues normal editing and app shortcuts", (t) => {
  const f = fixture(t);
  let clears = 0;
  f.editor.onAction("app.clear", () => clears++);
  for (const key of ["x", "\x1b[D", "\x03"]) {
    f.editor.handleInput("\x1b");
    f.editor.handleInput(key);
    assert.equal(f.status, undefined);
  }
  assert.equal(f.editor.getText(), "x");
  assert.equal(clears, 1);
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 0);
});

test("idle Escape passes straight through, preserving idle double-Escape navigation", (t) => {
  const f = fixture(t);
  f.idle = true;
  f.editor.handleInput("\x1b");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2);
  assert.equal(f.status, undefined);
});

test("autocomplete dismisses on one Escape without arming or aborting", async (t) => {
  const f = fixture(t);
  f.editor.setAutocompleteProvider({
    getSuggestions: async () => ({
      prefix: "/fi",
      items: [
        { value: "/first", label: "/first" },
        { value: "/final", label: "/final" },
      ],
    }),
    applyCompletion: () => assert.fail("Escape must not accept a completion"),
  });
  f.editor.setText("/fi");
  f.editor.handleInput("\t");
  await new Promise(setImmediate);
  assert.equal(f.editor.isShowingAutocomplete(), true);
  f.editor.handleInput("\x1b");
  assert.equal(f.editor.isShowingAutocomplete(), false);
  assert.equal(f.status, undefined);
  assert.equal(f.escapes, 0);
  f.editor.handleInput("\x1b");
  assert.match(f.status ?? "", /Press Esc again/u);
  assert.equal(f.escapes, 0);
});

for (const event of ["agent_start", "agent_end", "session_shutdown", "session_start"]) {
  test(`${event} clears pending confirmation and timers`, (t) => {
    const f = fixture(t);
    f.editor.handleInput("\x1b");
    f.emit(event);
    f.emit(event); // Idempotent cleanup/replacement.
    assert.equal(f.status, undefined);
    t.mock.timers.tick(2000);
    // After a response ends, the next one's turn shows the working indicator again.
    if (event === "agent_end") {
      f.emit("turn_start");
    }
    if (event !== "session_shutdown") {
      f.editor.handleInput("\x1b");
      assert.equal(f.escapes, 0);
      assert.match(f.status ?? "", /Press Esc again/u);
    }
  });
}

test("while Pi compacts, Esc stays native until a turn shows the working indicator again", (t) => {
  const f = fixture(t);
  f.editor.handleInput("\x1b");
  f.emit("session_before_compact");
  assert.equal(f.status, undefined, "compaction disarms the stop");
  // Pi's compaction indicator says that Esc cancels, and Pi's own handler does.
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 1);
  f.emit("session_compact");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2, "no working indicator until the next turn");
  f.emit("turn_start");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2);
  assert.match(f.status ?? "", /Press Esc again/u);
});

test("between responses, as while Pi waits to retry, Esc stays native", (t) => {
  const f = fixture(t);
  // Pi is not idle: its retry countdown says that Esc cancels.
  f.emit("agent_end");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 1);
  assert.equal(f.status, undefined);
  // The retry starts a response, whose first turn shows the working indicator.
  f.emit("agent_start");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2, "not before that turn");
  f.emit("turn_start");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2);
  assert.match(f.status ?? "", /Press Esc again/u);
});

test("an editor another extension set is kept, and guarded in its place", (t) => {
  class Other extends core.CustomEditor {}
  const f = fixture(t, {
    previous: (host, theme, keybindings) => new Other(host, theme, keybindings),
  });
  assert(f.editor instanceof Other, "the other extension's editor stays the editor");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 0, "its first Escape only arms");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 1, "its second reaches the editor");
  // A second session start guards the same editor again, not its own guard.
  f.emit("session_start");
  assert(f.editor instanceof Other);
  f.editor.handleInput("\x1b");
  f.editor.handleInput("\x1b");
  assert.equal(f.escapes, 2);
});

for (const reason of ["reload", "new", "resume", "fork"] as const) {
  test(`after a ${reason}, Up browses the session's prompts`, (t) => {
    const f = fixture(t, {
      reason,
      prompts: [
        "first",
        [
          { type: "text", text: "look at " },
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: "this" },
        ],
        [{ type: "image", data: "", mimeType: "image/png" }],
      ],
    });
    f.editor.handleInput("\x1b[A");
    assert.equal(f.editor.getText(), "look at this", "an image-only prompt has no entry");
    f.editor.handleInput("\x1b[A");
    assert.equal(f.editor.getText(), "first");
    f.editor.handleInput("\x1b[A");
    assert.equal(f.editor.getText(), "first", "nothing older");
    f.editor.handleInput("\x1b[B");
    assert.equal(f.editor.getText(), "look at this");
  });
}

test("on startup the prompt history is left for Pi to fill", (t) => {
  const f = fixture(t, { prompts: ["first"] });
  f.editor.handleInput("\x1b[A");
  assert.equal(f.editor.getText(), "");
});

test("an editor another extension set gets the prompt history too", (t) => {
  class Other extends core.CustomEditor {}
  const f = fixture(t, {
    reason: "reload",
    prompts: ["first"],
    previous: (host, theme, keybindings) => new Other(host, theme, keybindings),
  });
  assert(f.editor instanceof Other);
  f.editor.handleInput("\x1b[A");
  assert.equal(f.editor.getText(), "first");
});

test("an editor the box cannot draw around gets Pi's footer back", async (t) => {
  // Another extension's editor that is not Pi's: Interupt still guards its Escape.
  class Foreign {
    text = "";
    readonly render = () => ["foreign editor"];
    invalidate() {}
    handleInput() {}
    readonly getText = () => this.text;
    setText(text: string) {
      this.text = text;
    }
    setWorkingStatusIndicator() {}
  }
  const f = fixture(t, { previous: () => new Foreign() as unknown as CustomEditor });
  assert(f.footer, "the footer is hidden behind an empty one, at first");
  await new Promise<void>(queueMicrotask);
  assert.equal(f.footer, undefined, "Pi's own footer is back");
  assert.deepEqual(f.editor.render(80), ["foreign editor"]);
  // A new session neither hides the footer again nor warns again, until /reload.
  f.emit("session_start", { reason: "new" });
  await new Promise<void>(queueMicrotask);
  assert.equal(f.footer, undefined);
  assert.equal(f.notices, 1, "one warning");
});

test("remapped interrupts are untouched; plain Escape does not arm", (t) => {
  const f = fixture(t, { bindings: { "app.interrupt": "ctrl+x" } });
  f.editor.handleInput("\x1b");
  assert.equal(f.status, undefined);
  assert.equal(f.escapes, 0);
  f.editor.handleInput("\x18");
  assert.equal(f.escapes, 1);
});

for (const mode of ["rpc", "print", "json"] as const) {
  test(`${mode} does not install a terminal editor`, (t) => {
    const f = fixture(t, { mode });
    assert.equal(f.installed, false);
    f.emit("agent_start");
    f.emit("agent_end");
  });
}
