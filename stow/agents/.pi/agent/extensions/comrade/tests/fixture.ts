// Comrade's tests share this fixture: comrade on a fake Pi, its comrades run by the stand-in.
// Cross-extension tests in test/ install other extensions beside it, such as mirage.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  EntryRenderer,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext,
  MessageRenderer,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { atEnd } from "../../test/cleanup.ts";
import { fake, fakePi, type Tool, undrawn } from "../../test/fake-pi.ts";
import { load, type themes, tui } from "../../test/pi.ts";

// The tests may run under a Pi that set these for its comrades or its client. Each test starts as
// an ordinary Pi and sets what it tests itself.
delete process.env.PI_COMRADE;
delete process.env.PI_COMRADE_HOLD;
delete process.env.PI_COMRADE_MAX_BACKGROUND;

const { register } = await load<typeof import("../index.ts")>("../index.ts", import.meta.url);

type Delivery = import("../index.ts").Delivery;
type Status = import("../status.ts").Status;
type Sent = Parameters<ExtensionAPI["sendMessage"]>;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Result = Awaited<ReturnType<Tool["execute"]>>;
/** The widget comrade sets above the editor, as Pi calls it. */
export type WidgetFactory = (
  tui: { requestRender: () => void },
  theme: typeof themes.theme,
) => Component & { dispose?: () => void };

export const standIn = fileURLToPath(new URL("./stand-in.ts", import.meta.url));

/**
 * The processes this one has started and whose output has not closed. Comrade starts its comrades'
 * Pis, so a fixture holds none of them: Node tells of each process as this one is about to start
 * it, and the process tells when it has exited and its output has closed.
 */
const started = new Set<ChildProcess>();
subscribe("child_process", (message) => {
  const { process: child } = message as { process: ChildProcess };
  started.add(child);
  // One that could not start closes too.
  child.once("close", () => started.delete(child));
});
/** The comrades' Pis among them: those that started, with the stand-in as their script. */
const running = () =>
  [...started].filter((child) => child.pid !== undefined && child.spawnargs[1] === standIn);

/** A turn of the event loop. Kept from here, since a test may end with its timers mocked. */
const turn = setImmediate;

/**
 * Ends the comrades' Pis that still run once a test's sessions have ended, and resolves once they
 * are gone. A session's end stops its comrades and waits for them, so these are the ones no session
 * held by then: parked for a reload that nothing followed, or stopped by a shutdown the test did
 * not wait for. Killed, a Pi writes nothing more. Tests in a file run one at a time, so each one
 * still running is the ending test's.
 */
async function gone(): Promise<void> {
  for (let left = running(); left.length; left = running()) {
    const closed = left.map((child) => new Promise((done) => child.once("close", done)));
    for (const child of left) {
      child.kill("SIGKILL");
    }
    await Promise.all(closed);
    // The host reads how each ended in the turn its output closes, and writes what it keeps of it.
    await new Promise((done) => turn(done));
  }
}

export const models = [
  "anthropic/claude-opus-5-5",
  "anthropic/claude-fable-5-1",
  // OpenRouter's id for the same model is the text `anthropic/claude-fable-5-1`.
  "openrouter/anthropic/claude-fable-5-1",
  "openrouter/google/gemini-4-argon",
  "openrouter/google/gemini-4-argon:batch",
  // A provider whose own id contains a slash.
  "corp/proxy/big-model",
].map((ref) => {
  const slash = ref.indexOf("/");
  const split = ref.startsWith("corp/proxy/") ? "corp/proxy".length : slash;
  return fake<Model<Api>>({ provider: ref.slice(0, split), id: ref.slice(split + 1) });
});
export const current = models[0];
export const toolNames = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"];

/** Runs the rest of a test as under a client that holds Pi open, which sets PI_COMRADE_HOLD. */
export function holdOpen(t: TestContext) {
  process.env.PI_COMRADE_HOLD = "1";
  t.after(() => {
    delete process.env.PI_COMRADE_HOLD;
  });
}

export function fixture(
  t: TestContext,
  scenario: string,
  {
    trusted = true,
    /** A function is called again for each run. */
    command = process.execPath as string | (() => string),
    mode = "tui" as ExtensionToolContext["mode"],
    entries = [] as SessionEntry[],
    sessionId = "session",
    reason = "startup",
    /** The caller's session file, beside which comrades keep theirs. Null: an unsaved session. */
    parent = "parent.jsonl" as string | null,
    /** The current branch, when it is not every entry. */
    branch = undefined as SessionEntry[] | undefined,
    /** Tools this Pi has but does not offer the model, which a comrade cannot have either. */
    inactive = [] as string[],
    /** The session's scoped models (`enabledModels`). Empty: no scope. */
    scoped = [] as Model<Api>[],
    /** The models with credentials, which a session with no scope may use. */
    available = models,
    /** Installs other extensions on the same Pi first, as cross-extension tests do with mirage. */
    beside = undefined as ((api: ExtensionAPI) => void) | undefined,
    /** Pi's settings, such as `hideThinkingBlock`. A test may change them as it goes. */
    settings = {} as ReturnType<ExtensionAPI["getSettings"]>,
    /** The caller's directory, as when a session is opened again. Default: a new one. */
    home = undefined as string | undefined,
    /** Whether a message waits for the agent behind its calls, as Pi's ctx says. */
    queued = (): boolean => false,
  } = {},
) {
  const pi = fakePi();
  const sent: Sent[] = [];
  const waiting: (() => void)[] = [];
  const commands = new Map<string, Command>();
  const renderers = new Map<string, MessageRenderer<Delivery>>();
  const entryRenderers = new Map<string, EntryRenderer>();
  const notices: string[] = [];
  /** Whether this Pi's client holds it open, as the session starts. */
  const holding = mode === "rpc" && Boolean(process.env.PI_COMRADE_HOLD);
  /** The comrade statuses sent, as a client reads them. */
  const statuses: Status[] = [];
  const api: ExtensionAPI = {
    ...pi.api,
    sendMessage: ((...message: Sent) => {
      sent.push(message);
      for (const wake of waiting.splice(0)) {
        wake();
      }
    }) as ExtensionAPI["sendMessage"],
    registerCommand: (name, options) => commands.set(name, options),
    registerMessageRenderer: ((type: string, renderer: MessageRenderer<Delivery>) =>
      renderers.set(type, renderer)) as ExtensionAPI["registerMessageRenderer"],
    registerEntryRenderer: ((type: string, renderer: EntryRenderer) =>
      entryRenderers.set(type, renderer)) as ExtensionAPI["registerEntryRenderer"],
    // Saved in the session as Pi saves it: on the branch, never in the model's context.
    appendEntry: (customType: string, data?: unknown) =>
      void entries.push(
        fake<SessionEntry>({
          type: "custom",
          id: `entry-${entries.length}`,
          customType,
          data,
        } as never),
      ),
    // Saved in the session as Pi saves it: on the branch, counted in its totals.
    appendUsage: (usage) =>
      void entries.push(
        fake<SessionEntry>({ type: "usage", id: `entry-${entries.length}`, ...usage } as never),
      ),
    getAllTools: () =>
      [...toolNames, ...pi.tools.keys()].map((name) =>
        fake<ReturnType<ExtensionAPI["getAllTools"]>[number]>({ name }),
      ),
    // Active in the caller: everything but what `inactive` names.
    getActiveTools: () =>
      [...toolNames, ...pi.tools.keys()].filter((name) => !inactive.includes(name)),
    getSettings: () => structuredClone(settings),
  };
  beside?.(api);
  register(
    api,
    typeof command === "function"
      ? () => ({ command: command(), args: [standIn, scenario] })
      : { command, args: [standIn, scenario] },
  );
  const tool = pi.tools.get("comrade");
  const list = pi.tools.get("comrades");
  assert(tool && list, "comrade and comrades registered");
  const cwd = home ?? realpathSync(mkdtempSync(join(tmpdir(), "comrade-test-")));
  // The test's end removes the folder last: once every session of the test has ended, also one a
  // later fixture starts, and no comrade's Pi is left to write its conversation there.
  const end = atEnd(t);
  end.last.push(() => {
    // The rows' guard keeps a drawing that throws from ending Pi, and must not hide it here.
    assert.deepEqual(notices.filter(undrawn), []);
  });
  end.last.push(async () => {
    await gone();
    if (!home) {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  const working: (string | undefined)[] = [];
  const widgets: (WidgetFactory | undefined)[] = [];
  const ui = {
    setStatus: (key: string, text?: string) => {
      assert.equal(key, "comrade");
      assert(holding, "only a client that holds Pi open reads a status");
      statuses.push(JSON.parse(text ?? "null"));
    },
    notify: (message: string) => void notices.push(message),
    setWorkingMessage: (message?: string) => void working.push(message),
    setWidget: (key: string, content: unknown, options?: { placement?: string }) => {
      assert.equal(key, "comrade");
      if (content !== undefined) {
        assert.equal(options?.placement, "aboveEditor");
      }
      widgets.push(content as WidgetFactory | undefined);
    },
    getToolsExpanded: () => false,
  };
  const ctx = fake<ExtensionToolContext>({
    cwd,
    mode,
    ui,
    sessionManager: {
      getEntries: () => entries,
      getBranch: () => branch ?? entries,
      getSessionId: () => sessionId,
      getSessionFile: () => (parent === null ? undefined : join(cwd, parent)),
      buildContextEntries: () => branch ?? entries,
    },
    isIdle: () => true,
    hasPendingMessages: () => queued(),
    model: current,
    thinkingLevel: "xhigh",
    scopedModels: scoped.map((model) => ({ model })),
    modelRegistry: {
      find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
      getAvailable: () => available,
    },
    isProjectTrusted: () => trusted,
  });
  const updates: Result[] = [];
  /** Aborts the calls still waiting when the test ends, as Pi aborts the agent's as it quits. */
  const quitting = new AbortController();
  const calls: Promise<unknown>[] = [];
  // A new comrade is titled with its task's first line unless a test says otherwise; an empty
  // title is none.
  const call = (
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: () => void,
    toolCallId = "call",
  ) => {
    const returned = tool.execute(
      toolCallId,
      params.to === undefined && params.title === undefined && typeof params.task === "string"
        ? { ...params, title: params.task.split("\n")[0] }
        : params,
      AbortSignal.any(signal ? [signal, quitting.signal] : [quitting.signal]),
      (update) => {
        updates.push(update);
        onUpdate?.();
      },
      ctx,
    ) as Promise<Result>;
    calls.push(returned);
    return returned;
  };
  // The test's end leaves the session as Pi does when it quits, whatever the test did to it and
  // whenever the test stops its own comrades: it aborts the calls, which return, then shuts the
  // session down, which stops its comrades and waits for their Pis to exit.
  end.first.push(async () => {
    quitting.abort();
    await Promise.allSettled(calls);
    await pi.event("session_shutdown", { reason: "quit" }, ctx);
  });
  pi.emit("session_start", { reason }, ctx);
  const comrades = (params: Record<string, unknown>) =>
    list.execute("list", params, undefined, undefined, ctx) as Promise<Result>;
  /** Resolves once `count` messages have been sent. */
  const delivered = async (count: number) => {
    while (sent.length < count) {
      await new Promise<void>((wake) => waiting.push(wake));
    }
    return sent;
  };
  /**
   * A message to a comrade that has ended: the call returns at once, as a background start, and
   * the answer arrives as a message. `result` holds the answer as the call's result would.
   */
  const followUp = async (params: Record<string, unknown>, toolCallId?: string) => {
    const before = sent.length;
    const started = await call(params, undefined, undefined, toolCallId);
    assert.equal((started.details as Delivery).background, true, "the call returned at once");
    const message = (await delivered(before + 1))[before];
    const content = message[0].content;
    assert(typeof content === "string");
    const result: Result = {
      // Its text, after the line that names the comrade.
      content: [{ type: "text", text: content.slice(content.indexOf("\n\n") + 2) }],
      details: message[0].details,
    };
    return { started, message, result };
  };
  const slash = (args: string) => {
    const comrades = commands.get("comrades");
    assert(comrades, "/comrades registered");
    return comrades.handler(args, fake<ExtensionCommandContext>({ ui }));
  };
  const shutdown = (why = "quit") => pi.emit("session_shutdown", { reason: why }, ctx);
  /** Records a comrade's row in the session, as Pi does once the call returns. */
  const remember = (result: Result) =>
    entries.push(
      fake<SessionEntry>({
        type: "message",
        message: { role: "toolResult", toolName: "comrade", details: result.details },
      } as never),
    );
  return {
    pi,
    ctx,
    remember,
    entries,
    tool,
    cwd,
    call,
    followUp,
    updates,
    sent,
    delivered,
    slash,
    notices,
    statuses,
    renderers,
    entryRenderers,
    shutdown,
    comrades,
    working,
    widgets,
    settings,
  };
}

/** A component's lines as the terminal shows them, without styles or trailing spaces. */
export const render = (component: Component | undefined, width = 120) => {
  assert(component);
  return component
    .render(width)
    .map((line) => tui.stripTerminalSequences(line).trimEnd())
    .join("\n");
};
