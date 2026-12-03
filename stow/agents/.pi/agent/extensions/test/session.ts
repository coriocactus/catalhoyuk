// A real Pi session in this process: the installed Pi's own extension loader, runner, tool
// pipeline, and codemode, driven by an offline model whose replies each test scripts. The fakes
// check what extensions call of Pi's API; this checks what Pi then does with what they register,
// return, and send, as the terminal suite does with Pi's CLI, but with no terminal.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionContext,
  ExtensionFactory,
  ExtensionUIContext,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { atEnd } from "./cleanup.ts";
import { ai, core, themes } from "./pi.ts";

export { ai } from "./pi.ts";

/**
 * Pi's UI as an extension sees it with no terminal: nothing shows, dialogs are cancelled, as in
 * Pi's own stand-in for a session without one. Typed against Pi's declaration, so a member Pi
 * adds or renames fails typecheck here.
 */
const quietUi = (): ExtensionUIContext => ({
  select: async () => undefined,
  confirm: async () => false,
  input: async () => undefined,
  notify: () => {},
  onTerminalInput: () => () => {},
  setStatus: () => {},
  setWorkingMessage: () => {},
  setWorkingVisible: () => {},
  setWorkingIndicator: () => {},
  setHiddenThinkingLabel: () => {},
  setWidget: () => {},
  setFooter: () => {},
  setHeader: () => {},
  setTitle: () => {},
  custom: async () => undefined as never,
  pasteToEditor: () => {},
  setEditorText: () => {},
  getEditorText: () => "",
  editor: async () => undefined,
  addAutocompleteProvider: () => {},
  setEditorComponent: () => {},
  getEditorComponent: () => undefined,
  get theme() {
    return themes.theme;
  },
  getAllThemes: () => [],
  getTheme: () => undefined,
  setTheme: () => ({ success: false, error: "No terminal" }),
  getToolsExpanded: () => false,
  setToolsExpanded: () => {},
});

export interface SessionOptions {
  /** Extension files, which Pi's loader loads as it loads `~/.pi/agent/extensions`. */
  paths?: string[];
  /** Extensions as factories: for one a test sets up, such as comrade with its stand-in Pi. */
  factories?: ExtensionFactory[];
  /** Turn codemode on, as `defaultTools: ["+codemode"]` does. */
  codemode?: boolean;
  /** Pi's settings, held in memory. */
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
  /** What `ctx.mode` says. Default `tui`, with `ui` in place of the terminal. */
  mode?: ExtensionContext["mode"];
  /** The UI extensions reach: `quietUi` with these members replaced. */
  ui?: Partial<ExtensionUIContext>;
  /** A session that quit, opened again from its file in its project, as `pi --session` does. */
  reopen?: Session;
}

export interface Session {
  session: AgentSession;
  /** The offline model: `model.setResponses`, `model.appendResponses`, `model.state`. */
  model: ReturnType<typeof ai.fauxProvider>;
  /** The project directory the session works in. */
  cwd: string;
  /** Quits as Pi's runtime does on exit. A session still open quits when the test ends. */
  quit: () => Promise<void>;
}

/**
 * Starts a session on its own temporary agent directory and project, so the user's settings,
 * credentials, and extensions stay out of it. The model is offline and asks for no credentials.
 * The session is saved to a file, as Pi saves one, and quits when the test ends.
 */
export async function startSession(t: TestContext, options: SessionOptions = {}): Promise<Session> {
  const { paths = [], factories = [], codemode = false, mode = "tui", settings = {} } = options;
  const { reopen } = options;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-session-")));
  // Its files stay until the test ends, for a session that opens them again. They go once every
  // session of the test has quit, also one that opened them.
  const end = atEnd(t);
  end.last.push(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = reopen?.cwd ?? join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd, { recursive: true });
  const file = reopen?.session.sessionManager.getSessionFile();
  assert(!reopen || file, "a session to open again was saved to a file");
  const model = ai.fauxProvider({ provider: "offline", models: [{ id: "model" }] });
  const settingsManager = core.SettingsManager.inMemory({
    ...(codemode ? { defaultTools: ["+codemode"] } : {}),
    ...settings,
  });
  const resourceLoader = new core.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: paths,
    extensionFactories: [
      ...(codemode ? [core.createCodemodeExtension()] : []),
      (pi) => pi.registerProvider(model.provider),
      ...factories,
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, [], "every extension loads");
  // Pi reads its credentials and its model catalogue again, unawaited, each time a provider is
  // registered, and creates their files where they are missing. Kept in the agent directory, they
  // would come back after the test's end has removed it, so this Pi keeps both in memory.
  const modelRuntime = await core.ModelRuntime.create({
    credentials: new ai.InMemoryCredentialStore(),
    modelsPath: null,
  });
  const { session } = await core.createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    settingsManager,
    // A session opened again keeps its file's folder for new sessions. Without it, Pi uses the
    // cwd's folder in the user's own agent directory.
    sessionManager: file
      ? core.SessionManager.open(file, dirname(file))
      : core.SessionManager.create(cwd, join(root, "sessions")),
    model: model.getModel(),
  });
  // Quit as Pi's runtime does on exit, which a bare session leaves to its host: Pi stops, then
  // extensions see the session shut down.
  let quitting: Promise<void> | undefined;
  const quit = () => {
    quitting ??= (async () => {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    })();
    return quitting;
  };
  end.first.push(quit);
  await session.bindExtensions({ mode, uiContext: { ...quietUi(), ...options.ui } });
  return { session, model, cwd, quit };
}

/** Resolves once `ready` holds, checking every 10ms; fails with `what` after `ms`. */
export async function until(ready: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) {
      assert.fail(`Not within ${ms}ms: ${what}`);
    }
    await sleep(10);
  }
}

/** The text of each user message the model received, oldest first. */
export function userTexts(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => {
    if (message.role !== "user") {
      return [];
    }
    const { content } = message;
    if (typeof content === "string") {
      return [content];
    }
    return [content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")];
  });
}

/** A reply that runs one codemode script. */
export const script = (code: string) =>
  ai.fauxAssistantMessage(ai.fauxToolCall("codemode", { code }));

/**
 * What each codemode script in the session returned, oldest first: the object of its `return`,
 * parsed back from the JSON codemode prints it as. Codemode prints a string as it is.
 */
export function scriptReturns(session: AgentSession): unknown[] {
  return session.messages.flatMap((message) => {
    if (message.role !== "toolResult" || message.toolName !== "codemode") {
      return [];
    }
    const [head, ...output] = message.content.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    assert.match(head ?? "", /^Script completed/u, output.join("\n"));
    return [JSON.parse(output.join("")) as unknown];
  });
}
