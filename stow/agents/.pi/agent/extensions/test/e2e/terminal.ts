// Real Pi + Vim over a PTY, with xterm.js's headless VT engine. No model/network calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { colours } from "../../shared/colours.ts";
import { HeadlessTerminal } from "../headless-terminal.ts";
import { cli, quietNode, version } from "../pi-package.ts";

const here = dirname(fileURLToPath(import.meta.url));
const extensions = resolve(here, "../..");
const root = mkdtempSync(join(tmpdir(), "pi-xterm-terminal-"));
const config = join(root, "config");
mkdirSync(config);
const snippets = join(config, "echo");
mkdirSync(snippets);
writeFileSync(join(snippets, "review.md"), "ECHO_INITIAL_CONTENT\n");
const executable = (name: string, source: string) => {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${source}\n`, { mode: 0o700 });
  return path;
};
// Syntax stays on; omit personal plugins to isolate terminal handoff.
const editor = executable(
  "vim",
  'printf "%s" "$$" > "$DISPLAY_FIXTURE_DIR/vim-pid"\nexec /usr/bin/vim -u NONE -i NONE -n -c "syntax on" "$@"',
);
const shell = executable("shell", 'export DISPLAY_FIXTURE_SHELL=shell-kept\nexec /bin/bash "$@"');
writeFileSync(
  join(config, "settings.json"),
  JSON.stringify({
    lastChangelogVersion: version,
    theme: "dark",
    tuiMode: "fullscreen",
    quietStartup: true,
    hideThinkingBlock: true,
    outputPad: 1,
    terminal: { hyperlinks: true, images: "kitty", imageWidthCells: 8, trueColor: true },
    enableInstallTelemetry: false,
    notices: {
      cacheMisses: false,
      cacheWarming: false,
      compactionCosts: false,
      reasoningDrops: false,
    },
    shellPath: shell,
    defaultTools: ["+codemode"],
    shellCommandPrefix:
      "export DISPLAY_FIXTURE_PREFIX=prefix-kept DISPLAY_FIXTURE_ERROR=ERROR_BODY_MARKER",
  }),
);
const filename = "a-日本語.ts";
writeFileSync(join(root, filename), "const VIM_BUSY_TARGET = true;\n");
writeFileSync(join(root, "b.txt"), "READ_B_RESULT\n");
writeFileSync(join(root, "archived.txt"), "ARCHIVED_VIM_TARGET\n");
writeFileSync(join(root, "edited.txt"), "before\n");
// Linked from the last reply at its line 200, which a screen of 84 rows shows without line 1.
writeFileSync(
  join(root, "linked.md"),
  Array.from({ length: 300 }, (_, i) => `LINKED_LINE_${String(i + 1).padStart(3, "0")}\n`).join(""),
);
writeFileSync(join(root, "edited-other.txt"), "before-second\n");
writeFileSync(join(root, "scripted.txt"), "one\n");
writeFileSync(
  join(root, "picture.png"),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=",
    "base64",
  ),
);
const gate = join(root, "release-background");
const fixture = join(root, "session.jsonl");
const timestamp = new Date().toISOString();
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
interface Entry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  message: Record<string, unknown>;
}
const archive = Array.from(
  { length: 126 },
  (_, i): Entry => ({
    type: "message",
    id: `archive-${i}`,
    parentId: i ? `archive-${i - 1}` : null,
    timestamp,
    message: {
      role: "assistant",
      content: [{ type: "text", text: `ARCHIVE_${String(i).padStart(3, "0")}` }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-4o",
      usage,
      stopReason: "stop",
      timestamp: Date.now(),
    },
  }),
);
// A tool run split by the first page boundary (76..125 | 26..75): one group.
archive[74].message.content = [
  { type: "toolCall", id: "archive-seam-read", name: "read", arguments: { path: "seam.txt" } },
];
archive[76].message.content = [
  {
    type: "toolCall",
    id: "archive-seam-bash",
    name: "bash",
    arguments: { command: "echo ARCHIVED_SEAM" },
  },
];
for (const [i, id, name] of [
  [75, "archive-seam-read", "read"],
  [77, "archive-seam-bash", "bash"],
] as const) {
  archive[i].message = {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: "ARCHIVED_SEAM_RESULT" }],
    isError: false,
    timestamp: Date.now(),
  };
}
const seamHeader = "Read 1 file, ran 1 command";
/** The two commands while they run: both, or the one left and the one finished. */
const RUNNING = ["Running 2 commands", "Running 1 command (1 finished)"];
const runningCommands = (screen: string) => RUNNING.find((label) => screen.includes(label));
archive[80].message.content = [
  { type: "toolCall", id: "archive-read-a", name: "read", arguments: { path: "archived.txt" } },
  { type: "toolCall", id: "archive-read-b", name: "read", arguments: { path: "b.txt" } },
];
for (const [i, id] of [
  [81, "archive-read-a"],
  [82, "archive-read-b"],
] as const) {
  archive[i].message = {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: "ARCHIVED_READ_RESULT" }],
    isError: false,
    timestamp: Date.now(),
  };
}
archive[83].message.content = [
  { type: "toolCall", id: "archive-image", name: "read", arguments: { path: "picture.png" } },
];
archive[84].message = {
  role: "toolResult",
  toolCallId: "archive-image",
  toolName: "read",
  content: [
    {
      type: "image",
      data: readFileSync(join(root, "picture.png")).toString("base64"),
      mimeType: "image/png",
    },
  ],
  isError: false,
  timestamp: Date.now(),
};
const renderedArchive = () =>
  new Set(
    existsSync(join(root, "history-rendered"))
      ? readFileSync(join(root, "history-rendered"), "utf8").trim().split("\n").filter(Boolean)
      : [],
  );
writeFileSync(
  fixture,
  `${[
    { type: "session", version: 3, id: randomUUID(), timestamp, cwd: root },
    ...archive,
    {
      type: "message",
      id: "00000001",
      parentId: archive.at(-1)?.id,
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Fixture ready" }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-4o",
        usage,
        stopReason: "stop",
        timestamp: Date.now(),
      },
    },
    {
      type: "compaction",
      id: "checkpoint",
      parentId: "00000001",
      timestamp,
      summary: "HISTORY_CHECKPOINT",
      firstKeptEntryId: "00000001",
      tokensBefore: 10_000,
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n")}\n`,
);

// Exercise disabling the extension without editing installed or personal files.
const historyWrapper = join(root, "history.ts");
writeFileSync(
  historyWrapper,
  `
import { existsSync } from "node:fs";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import history from ${JSON.stringify(join(extensions, "rearview/index.ts"))};
export default function (pi) {
  const prototype = InteractiveMode.prototype;
  const key = Symbol.for("fixture.original-history");
  prototype[key] ??= prototype.renderSessionEntries;
  if (!existsSync(${JSON.stringify(join(root, "disable-history"))})) history(pi);
}
`,
);
const args = [
  ...quietNode,
  cli,
  "--offline",
  "--session",
  fixture,
  "--no-extensions",
  // Pi's own codemode tool, which --no-extensions also disables.
  "-e",
  "builtin:codemode",
  // Match the directories' discovery order: comrade, echo, inspector, interupt, mirage, prose,
  // rearview.
  "-e",
  join(extensions, "comrade/index.ts"),
  "-e",
  join(extensions, "echo/index.ts"),
  "-e",
  join(extensions, "inspector/index.ts"),
  "-e",
  join(extensions, "interupt/index.ts"),
  "-e",
  join(extensions, "mirage/index.ts"),
  "-e",
  join(extensions, "prose/index.ts"),
  "-e",
  historyWrapper,
  "-e",
  join(here, "offline-provider.ts"),
  "--provider",
  "display-fixture",
  "--model",
  "fixture",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
];
const env: Record<string, string | undefined> = {
  ...process.env,
  PI_CODING_AGENT_DIR: config,
  PI_OFFLINE: "1",
  PI_TELEMETRY: "0",
  EDITOR: editor,
  VISUAL: editor,
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
  TERM_PROGRAM: "xterm",
  DISPLAY_FIXTURE_DIR: root,
};
delete env.TMUX;
delete env.TMUX_PANE;
// An ordinary Pi, not a comrade of the Pi that runs the suite: a comrade offers no comrade tool.
delete env.PI_COMRADE;
delete env.PI_COMRADE_HOLD;
delete env.PI_COMRADE_MAX_BACKGROUND;

// Kitty displays an image by transmitting it (a=T) or by placing one already uploaded (a=p).
// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty graphics commands start with ESC _ G.
const IMAGE_SHOWN = /\x1b_Ga=[Tp],/u;
const shown = (raw: string) => IMAGE_SHOWN.test(raw);
// Fullscreen transcript top/bottom (Pi 1.0.3+); plain Home/End move the editor cursor.
const TOP = "\x1b[1;5H"; // Ctrl+Home
const BOTTOM = "\x1b[1;5F"; // Ctrl+End

/** How long Pi is watched idle, and the CPU time it may use meanwhile. */
const IDLE_SECONDS = 10;
const IDLE_CPU_SECONDS = 0.05;

function cpuSeconds(pid: number): number {
  return execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" })
    .trim()
    .split(":")
    .reduce((sum, part) => sum * 60 + Number(part), 0);
}

// The current PTY session. `running` tracks the one that still needs cleanup.
let terminal!: HeadlessTerminal;
let running: HeadlessTerminal | undefined;
/** A summary of commands: a tick or a cross, its counts, its caret, in the status's colour. */
function assertSummary(needle: string, tone: "red" | "green", caret = "▸") {
  const { row } = terminal.locate(needle);
  const text = row.text.trim();
  assert(text.startsWith(tone === "red" ? "✗ " : "✓ ") && text.endsWith(` ${caret}`), text);
  terminal.assertColour(text[0], colours[tone]);
}
/** A command's own lines, from its `$` line through any continuation lines, to its caret. */
function assertCommandHeader(needle: string, tone: "red" | "green", caret = "▸") {
  const { rows } = terminal.snapshot;
  let y = terminal.locate(needle).y;
  while (
    y > 0 &&
    !rows[y].text.trim().startsWith("$ ") &&
    rows[y - 1].text.trimEnd().endsWith("\\")
  ) {
    y--;
  }
  const lines = [rows[y].text.trim()];
  while (lines.at(-1)?.endsWith("\\") && rows[y + lines.length]) {
    lines.push(rows[y + lines.length].text.trim());
  }
  const header = lines.join("\n");
  assert(lines[0].startsWith("$ ") && header.endsWith(` ${caret}`), header);
  assert(!/[✓✗]/u.test(header), "command headers use only $ for status");
  terminal.assertColour(lines[0], colours[tone]);
}
function assertOutputPadding(padding: number) {
  assert.equal(terminal.locate("✓ Explored 2 files").x, padding);
  assert.equal(terminal.locate("✓ Edited ").x, padding);
  // While the commands run, Pi's working spinner and a space come before the label.
  const label = runningCommands(terminal.screen);
  const command = label ?? "✓ Ran 2 commands";
  assert.equal(terminal.locate(command).x - (label ? 2 : 0), padding);
}
async function expandEditGroup() {
  terminal.click("Edited 2 files");
  await terminal.waitFor(
    (s) => s.includes("edited.txt") && s.includes("edited-other.txt"),
    "expand edit group into file rows",
  );
}
// Pi's settings hint names the confirm keys and space, "enter/space to change" by default.
const settingsHint = /space to change/iu;
async function setOutputPadding(padding: number) {
  terminal.send("/settings\r");
  await terminal.waitFor((s) => settingsHint.test(s), "open settings");
  // The dialog takes the editor's place, and its box with it: the labels stay, on one line
  // where the footer was.
  const footer = terminal.snapshot.rows.findLast((row) => row.text.trim())?.text ?? "";
  assert(footer.includes("fixture") && !footer.includes("╰"), `labels below a dialog: ${footer}`);
  terminal.send("output padding");
  await terminal.waitFor((s) => /Output padding\s+[01]/u.test(s), "find output padding");
  terminal.send("\r");
  await terminal.waitFor(
    (s) => new RegExp(`Output padding\\s+${padding}\\b`, "u").test(s),
    `set output padding to ${padding}`,
  );
  terminal.send("\x1b");
  await terminal.waitFor(
    (s) => !settingsHint.test(s) && s.includes("Explored 2 files"),
    "close settings",
  );
  assertOutputPadding(padding);
}
const scriptHeader = "Read 1 file, ran 1 command, edited 1 file (+1 −1), wrote 1 file (+1)";
async function expandScript() {
  terminal.click(scriptHeader);
  await terminal.waitFor(
    (s) =>
      s.includes("Script: read 1 file, ran 1 command, edited 1 file") &&
      s.includes("after-script.txt"),
    "expand the run containing the script",
  );
  terminal.click("Script: read 1 file");
  await terminal.waitFor(
    (s) =>
      s.includes("JavaScript, 5 lines") &&
      s.includes("printf SCRIPT_COMMAND") &&
      s.includes("scripted.txt +1 −1") &&
      /SCRIPT_RESULT SCRIPT_COMMAND\s*\n\s*Took \d+\.\ds/u.test(s) &&
      !s.includes("Script completed"),
    "a script lists its calls, then its output and recorded execution time",
  );
}
async function owners(label: string, count = 1) {
  terminal.send(`\x15/fixture-owners ${label}\r`);
  const marker = `OWNERS_${label}_H${count}_I1_T1_R${count === 0 ? 1 : 0}`;
  await terminal.waitFor((s) => s.includes(marker), marker);
}
async function replace(command: string, reason: string) {
  const ready = join(root, "runtime-ready.json");
  const previous = readFileSync(ready, "utf8");
  const mark = terminal.mark();
  terminal.send(`\x15/${command}\r`);
  await terminal.waitFor(() => {
    const current = readFileSync(ready, "utf8");
    return current !== previous && JSON.parse(current).reason === reason && terminal.mark() > mark;
  }, command);
}
try {
  terminal = await HeadlessTerminal.start(process.execPath, args, {
    cwd: root,
    env,
    artifacts: root,
    // Tall enough to show every expanded row at once, multi-line command headers included.
    rows: 84,
  });
  running = terminal;
  await terminal.waitFor((s) => s.includes("Fixture ready"), "startup");
  assert.equal(renderedArchive().size, 0, "archived messages are not rendered eagerly");
  const beforeEcho = readFileSync(fixture, "utf8");
  writeFileSync(join(snippets, "review.md"), "ECHO_EDITOR_DRAFT\nLiteral $1 stays\n");
  writeFileSync(join(snippets, "plan.md"), "ECHO_PLAN\n");
  terminal.send("ECHO_AFTER\x01ECHO_BEFORE @@rev");
  await terminal.waitFor(
    (s) => s.includes("@@rev") && s.includes("→ review"),
    "inline snippet completion inside a draft",
  );
  terminal.send("\t");
  await terminal.waitFor(
    (s) => s.includes("ECHO_BEFORE ECHO_EDITOR_DRAFT") && s.includes("ECHO_AFTER"),
    "first inline snippet preserves surrounding draft",
  );
  terminal.send("@@pl");
  await terminal.waitFor((s) => s.includes("→ plan"), "second inline snippet completion");
  terminal.send("\r");
  await terminal.waitFor(
    (s) => s.includes("ECHO_PLAN") && !s.includes("@@pl"),
    "Enter inserts a second snippet without submitting",
  );
  terminal.send("ECHO_CURSOR ");
  await terminal.waitFor(
    (s) => s.includes("ECHO_CURSOR ECHO_AFTER") && s.includes("Literal $1 stays"),
    "cursor follows the inserted snippets, before the original suffix",
  );
  // Clear all four lines without arming Pi's double-Ctrl+C exit.
  terminal.send(`\x05${"\x15".repeat(7)}`);
  await terminal.waitFor((s) => !s.includes("ECHO_EDITOR_DRAFT"), "clear combined unsent draft");
  assert.equal(readFileSync(fixture, "utf8"), beforeEcho, "echo never submits to the model");
  terminal.send("Run the fixture\r");
  // The second read's arguments are still streaming: it belongs to its group at once. While
  // Pi works, a call in progress shows Pi's working spinner.
  // It counts the read in progress, and the one that has finished.
  let screen = await terminal.waitFor(
    (s) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Exploring 1 file \(1 finished\) ▸/u.test(s),
    "a loading call joins its group, spinning",
  );
  assert(!/[…⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Read/u.test(screen), "no loading call outside its group");
  writeFileSync(join(root, "release-pending"), "release");
  screen = await terminal.waitFor(
    (s) =>
      s.includes("Explored 2 files") &&
      runningCommands(s) !== undefined &&
      s.includes("Edited 2 files (+3 −2)"),
    "live groups and completed edits",
  );
  assert(!screen.includes("VIM_BUSY_TARGET") && !screen.includes("READ_B_RESULT"));
  terminal.assertColour("✓", colours.green);
  // Group summaries: grey brackets (the caret's colour) around plain counts.
  const edits = terminal.locate("Edited 2 files (+3 −2)");
  const fg = (x: number) => edits.row.cells.find((cell) => cell.x === x)?.style.foreground;
  const open = edits.x + "Edited 2 files ".length;
  const caret = edits.row.cells.findLast((cell) => cell.text === "▸")?.style.foreground;
  assert.deepEqual(fg(open), caret, "grey summary brackets");
  assert.deepEqual(fg(open + 1), edits.cell.style.foreground, "plain summary counts");
  assert.notDeepEqual(fg(open), fg(open + 1));
  assert(!terminal.locate("+3").cell.style.underline, "diff counts are not underlined");
  assert(!screen.includes("edited.txt") && !screen.includes("edited-other.txt"));
  for (const label of [
    "Explored 2 files",
    "Edited 2 files",
    runningCommands(screen) ?? RUNNING[0],
  ]) {
    const row = terminal.locate(label).row;
    assert(row.text.trimEnd().endsWith(" ▸"), "tool carets trail the header text");
    assert(!row.cells.findLast((cell) => cell.text === "▸")?.style.underline);
  }
  assert(
    !terminal.rawSince().includes("mirage:file:"),
    "private filename links must not reach the terminal",
  );

  terminal.send("ESC_LAYOUT_DRAFT");
  await terminal.waitFor((s) => s.includes("ESC_LAYOUT_DRAFT"), "draft before interrupt hint");
  const hintAnchor = {
    draft: terminal.locate("ESC_LAYOUT_DRAFT").y,
    transcript: terminal.locate("Explored 2 files").y,
  };
  // The editor's box: its top border above the draft, with the model on its right; three rows of
  // text; the bottom border, where the working status is.
  const { rows: boxRows } = terminal.snapshot;
  const boxTop = boxRows[hintAnchor.draft - 1].text.trim();
  assert(boxTop.startsWith("╭") && boxTop.endsWith("─╮"), boxTop);
  assert(boxTop.includes("fixture"), "the model is on the top border");
  const boxBottom = boxRows[hintAnchor.draft + 3].text.trim();
  assert(boxBottom.startsWith("╰─") && boxBottom.endsWith("─╯"), boxBottom);
  terminal.send("\x1b");
  await terminal.waitFor((s) => s.includes("Press Esc again"), "interrupt hint in editor border");
  assert.equal(terminal.locate("Press Esc again").y, hintAnchor.draft + 3);
  assert.equal(terminal.locate("ESC_LAYOUT_DRAFT").y, hintAnchor.draft);
  assert.equal(terminal.locate("Explored 2 files").y, hintAnchor.transcript);
  await terminal.waitFor((s) => !s.includes("Press Esc again"), "interrupt hint expires in place");
  assert.equal(terminal.locate("ESC_LAYOUT_DRAFT").y, hintAnchor.draft);
  assert.equal(terminal.locate("Explored 2 files").y, hintAnchor.transcript);
  terminal.send("\x15");
  await terminal.waitFor((s) => !s.includes("ESC_LAYOUT_DRAFT"), "clear layout test draft");

  assertOutputPadding(1);
  await setOutputPadding(0);
  await setOutputPadding(1); // Changes while a tool is running do not rebuild its rows.
  const liveAnchor = terminal.locate("Explored 2 files").y;
  terminal.send(TOP);
  await terminal.waitFor(
    () => renderedArchive().size === 43,
    "page history while tools are running",
  );
  assert.equal(terminal.locate("Explored 2 files").y, liveAnchor);
  assert(
    runningCommands(terminal.screen) !== undefined,
    "paging does not disturb live pending tools",
  );

  terminal.click("Explored 2 files");
  await terminal.waitFor((s) => s.includes(filename) && s.includes("b.txt"), "expand read group");
  terminal.assertColour(filename, colours.blue);
  assert(terminal.locate("語.ts").cell.style.underline, "grouped Unicode filenames are underlined");
  terminal.send("BUSY_DRAFT_KEEP_ME");
  terminal.click("語.ts", true); // Select by terminal cells, not UTF-16 string offsets.
  await terminal.waitFor(
    (s) => s.includes("VIM_BUSY_TARGET") && !s.includes("LIVE_WORK_STARTED"),
    "Vim opens while Pi is busy",
  );
  assert(
    !existsSync(join(root, "background-done")),
    "background command remains gated until Vim is ready",
  );
  writeFileSync(join(root, "update-draft"), "change draft while Vim owns the terminal");
  writeFileSync(gate, "release");
  // File completion does not produce PTY output while Vim owns the terminal.
  const deadline = Date.now() + 15_000;
  while (!existsSync(join(root, "draft-updated")) && Date.now() < deadline) {
    await delay(25);
  }
  assert(existsSync(join(root, "background-done")), "Pi finishes while Vim remains open");
  assert(existsSync(join(root, "draft-updated")), "background work updates the current draft");
  assert(
    terminal.screen.includes("VIM_BUSY_TARGET") && !terminal.screen.includes("BACKGROUND_FINISHED"),
  );
  terminal.send("Go// VIM_SAVED_WHILE_BUSY\x1b:wq\r");
  screen = await terminal.waitFor(
    (s) => s.includes("BACKGROUND_FINISHED") && s.includes("BUSY_DRAFT_UPDATED_WHILE_VIM_OPEN"),
    "return to Pi preserves the newer draft and background results",
  );
  assert(readFileSync(join(root, filename), "utf8").includes("VIM_SAVED_WHILE_BUSY"));
  assert.equal(readFileSync(join(root, "scripted.txt"), "utf8"), "two\n", "the script ran");
  assert(screen.includes(scriptHeader), "a script's calls count in its run's summary");
  assert(!screen.includes("SCRIPT_RESULT"), "script output starts hidden");
  await expandScript();
  assert(
    terminal.locate("scripted.txt").cell.style.underline,
    "filenames inside scripts are links",
  );
  terminal.assertColour("scripted.txt", colours.blue);
  assertCommandHeader("printf SCRIPT_COMMAND", "green");
  terminal.click("printf SCRIPT_COMMAND");
  await terminal.waitFor(
    (s) => /^\s*SCRIPT_COMMAND\s*$/mu.test(s),
    "a call inside a script expands to its live output",
  );
  terminal.click("printf SCRIPT_COMMAND");
  terminal.click(scriptHeader);
  await terminal.waitFor((s) => !s.includes("SCRIPT_RESULT"), "collapse script group");
  const mixedHeader = "Wrote 1 file (+1), viewed 1 image, ran 1 command";
  assert(
    screen.includes(mixedHeader),
    "mixed tool types share one summary across hidden reasoning",
  );
  assert(!screen.includes("FIXTURE_REASONING") && !screen.includes("Thinking..."));
  const beforeThinkingToggle = readFileSync(fixture, "utf8");
  terminal.send("\x14");
  await terminal.waitFor(
    (s) => s.includes("FIXTURE_REASONING") && !s.includes(mixedHeader),
    "visible thinking separates groups",
  );
  terminal.send("\x14");
  await terminal.waitFor(
    (s) => !s.includes("FIXTURE_REASONING") && s.includes(mixedHeader),
    "hidden thinking regroups without placeholders",
  );
  assert(!terminal.screen.includes("Thinking..."));
  assert.equal(
    readFileSync(fixture, "utf8"),
    beforeThinkingToggle,
    "thinking toggles do not edit saved messages",
  );
  assert(!shown(terminal.rawSince()), "grouped images start hidden");
  terminal.click(mixedHeader);
  await terminal.waitFor(
    (s) =>
      s.includes("mixed.txt") && s.includes("Viewed picture.png") && s.includes("MIXED_COMMAND"),
    "mixed group expands into individual calls, including the image",
  );
  assert(terminal.locate("mixed.txt").row.text.trimEnd().endsWith(" +1 ▸"), "writes count lines");
  assert(terminal.locate("mixed.txt").cell.style.underline, "clickable filenames are underlined");
  // An image is viewed, and is not a file to open in an editor: named, not linked.
  assert(!terminal.locate("picture.png").cell.style.underline, "an image's name is not a link");
  assert(terminal.locate("picture.png").row.text.trimEnd().endsWith(" ▸"));
  let mark = terminal.mark();
  terminal.click("picture.png");
  await terminal.waitFor(
    () => shown(terminal.rawSince(mark)),
    "expand a grouped image: Kitty transmission",
  );
  mark = terminal.mark();
  terminal.click("picture.png");
  await terminal.waitFor(
    () => terminal.rawSince(mark).includes("\x1b_Ga=d"),
    "collapse a grouped image: Kitty deletion",
  );
  terminal.click(mixedHeader);
  await terminal.waitFor((s) => !s.includes("mixed.txt"), "mixed group collapses");
  assert(screen.includes("Ran 2 commands") && !screen.includes("ERROR_BODY_MARKER"));
  assert(!screen.includes("failed"), "no failure count in summaries");
  assert(!screen.includes("DISPLAY_FIXTURE_ERROR"), "closed groups hide failed calls");
  assertSummary("Ran 2 commands", "green"); // Red only when every call failed.
  terminal.click("Ran 2 commands");
  await terminal.waitFor((s) => s.includes("DISPLAY_FIXTURE_PREFIX"), "expand command group");
  assertSummary("Ran 2 commands", "green", "▾");
  assertCommandHeader("DISPLAY_FIXTURE_PREFIX", "green");
  assertCommandHeader("DISPLAY_FIXTURE_ERROR", "red");
  // Its steps on their own lines, with how it failed at the end.
  screen = terminal.screen;
  assert(
    /\$ printf '%s\\n' "\$DISPLAY_FIXTURE_ERROR" >&2; \\\n\s+exit 1 \(exit code: 1\) ▸/u.test(
      screen,
    ),
    screen,
  );
  terminal.click("DISPLAY_FIXTURE_ERROR");
  await terminal.waitFor(
    (s) =>
      s.includes("ERROR_BODY_MARKER") &&
      s.includes("Command exited with code 1") &&
      /Took \d+\.\ds/u.test(s),
    "expand error, ending with its recorded execution time",
  );
  terminal.assertColour("ERROR_BODY_MARKER", colours.red);
  terminal.click("DISPLAY_FIXTURE_ERROR");
  await terminal.waitFor((s) => !s.includes("ERROR_BODY_MARKER"), "collapse error");
  terminal.click("Ran 2 commands");
  await terminal.waitFor(
    (s) => !s.includes("DISPLAY_FIXTURE_PREFIX") && !s.includes("DISPLAY_FIXTURE_ERROR"),
    "collapse command group, including its failed call",
  );
  await expandEditGroup();
  assert(terminal.locate("edited.txt").cell.style.underline);
  assert(terminal.locate("edited-other.txt").row.text.includes("+2 −1 ▸"));
  terminal.assertColour("+2 −1", colours.green); // Rows keep coloured counts.
  terminal.assertColour("−1 ▸", colours.red);
  assert(!terminal.screen.includes("-1 before"), "file rows start with closed diffs");
  terminal.click("edited.txt");
  await terminal.waitFor(
    (s) => s.includes("-1 before") && s.includes("+1 after"),
    "expand one grouped numbered diff",
  );
  assert(!terminal.screen.includes("before-second"), "other diffs stay independently closed");
  terminal.assertColour("-1 before", colours.red);
  terminal.assertColour("+1 after", colours.green);
  assert(
    terminal.locate("before").cell.style.inverse && terminal.locate("after").cell.style.inverse,
    "word changes retain inverse highlighting",
  );
  terminal.click("edited.txt");
  await terminal.waitFor((s) => !s.includes("-1 before"), "collapse diff");
  terminal.click("Edited 2 files");
  await terminal.waitFor((s) => !s.includes("edited.txt"), "collapse edit group");

  mark = terminal.mark();
  terminal.send("\x0f");
  screen = await terminal.waitFor(
    (s) =>
      s.includes("READ_B_RESULT") &&
      s.includes("-1 before") &&
      s.includes("-1 before-second") &&
      s.includes("+2 extra") &&
      s.includes("STREAM_TWO") &&
      s.includes("ERROR_BODY_MARKER") &&
      shown(terminal.rawSince(mark)),
    "Ctrl+O expands text and images",
  );
  assert(screen.includes("prefix-kept/shell-kept"));
  mark = terminal.mark();
  terminal.send("\x0f");
  await terminal.waitFor(
    (s) =>
      !s.includes("READ_B_RESULT") &&
      !s.includes("-1 before") &&
      !s.includes("ERROR_BODY_MARKER") &&
      terminal.rawSince(mark).includes("\x1b_Ga=d"),
    "Ctrl+O collapses text and images",
  );
  assert(!terminal.screen.includes("DISPLAY_FIXTURE_ERROR"), "failed calls collapse too");
  terminal.send("\x15"); // Clear the already-verified draft without arming double-Ctrl+C exit.
  await setOutputPadding(0);
  await setOutputPadding(1); // Idle changes rebuild the transcript; keep the same padding.
  terminal.send("BUSY_DRAFT_KEEP_ME");

  mark = terminal.mark();
  terminal.resize(120, 60);
  await terminal.waitFor(
    (s) =>
      terminal.mark() > mark && s.includes("Ran 2 commands") && s.includes("BACKGROUND_FINISHED"),
    "resize",
  );
  terminal.send("\x03/reload\r");
  screen = await terminal.waitFor((s) => s.includes("Reloaded"), "reload");
  assert(screen.includes("Explored 2 files") && !screen.includes("ERROR_BODY_MARKER"));
  assert(screen.includes(mixedHeader) && !screen.includes("Thinking..."));
  assertOutputPadding(1);
  assert(screen.includes("Edited 2 files (+3 −2)") && !screen.includes("edited.txt"));
  assert(screen.includes(scriptHeader), "reload rebuilds script groups from saved calls");
  await expandEditGroup();
  terminal.click("edited.txt", true);
  await terminal.waitFor(
    (s) => s.includes("after") && !s.includes("BACKGROUND_FINISHED"),
    "Vim after reload",
  );
  terminal.send(":q\r");
  await terminal.waitFor((s) => s.includes("BACKGROUND_FINISHED"), "return after reload");
  // A Markdown link to a text file opens in Vim at the line it names, as a filename does, not
  // in the system's opener.
  terminal.click("LINK_TARGET", true);
  await terminal.waitFor(
    (s) =>
      s.includes("LINKED_LINE_200") &&
      !s.includes("LINKED_LINE_001") &&
      !s.includes("BACKGROUND_FINISHED"),
    "Vim at a Markdown link's line",
  );
  terminal.send(":q\r");
  await terminal.waitFor((s) => s.includes("BACKGROUND_FINISHED"), "return from a Markdown link");
  // The editor Interupt guards after a reload keeps the session's prompt history.
  const prompts = (s: string) => s.split("Run the fixture").length - 1;
  const promptsShown = prompts(terminal.screen);
  terminal.send("\x1b[A");
  await terminal.waitFor(
    (s) => prompts(s) === promptsShown + 1,
    "Up recalls a prompt after reload",
  );
  terminal.send("\x1b[B");
  await terminal.waitFor((s) => prompts(s) === promptsShown, "Down returns to the empty draft");
  await delay(500);
  // Idle, Pi and the extensions run nothing: no timer, no redraw. `ps` counts CPU time in
  // hundredths of a second, so the budget is five of them in ten seconds: half a percent.
  const before = cpuSeconds(terminal.pid);
  await delay(IDLE_SECONDS * 1000);
  const cpu = cpuSeconds(terminal.pid) - before;
  assert(
    cpu < IDLE_CPU_SECONDS + 0.005,
    `Excess Pi idle CPU: ${cpu.toFixed(2)}s in ${IDLE_SECONDS}s, over ${IDLE_CPU_SECONDS}s`,
  );
  terminal.save();
  await terminal.close();
  running = undefined;
  writeFileSync(join(root, "history-rendered"), "");

  terminal = await HeadlessTerminal.start(process.execPath, args, {
    cwd: root,
    env,
    artifacts: root,
    name: "resume",
  });
  running = terminal;
  screen = await terminal.waitFor(
    (s) => s.includes("BACKGROUND_FINISHED") && s.includes("Ran 2 commands"),
    "resume saved session",
  );
  assert(screen.includes("Explored 2 files") && !screen.includes("ERROR_BODY_MARKER"));
  assert(screen.includes("Edited 2 files (+3 −2)") && !screen.includes("edited.txt"));
  assert(screen.includes(mixedHeader) && !screen.includes("Thinking..."));
  assert(!shown(terminal.rawSince()), "resumed images start hidden");
  assert(screen.includes(scriptHeader), "store() entries do not split a resumed run");
  await expandScript();
  terminal.click("b.txt");
  await terminal.waitFor(
    (s) => s.includes("Output not kept in session."),
    "resumed calls inside scripts explain their missing output",
  );
  terminal.click("b.txt");
  terminal.click(scriptHeader);
  await terminal.waitFor((s) => !s.includes("SCRIPT_RESULT"), "collapse resumed script group");
  assertOutputPadding(1);
  terminal.click(mixedHeader);
  await terminal.waitFor((s) => s.includes("picture.png"), "resumed mixed group expands");
  terminal.click("picture.png");
  await terminal.waitFor(() => shown(terminal.rawSince()), "resumed image expands");
  terminal.click("Ran 2 commands");
  await terminal.waitFor((s) => s.includes("DISPLAY_FIXTURE_ERROR"), "resumed command group");
  terminal.click("DISPLAY_FIXTURE_ERROR");
  await terminal.waitFor(
    (s) => s.includes("ERROR_BODY_MARKER") && /Took \d+\.\ds/u.test(s),
    "resumed error expands with its saved execution time",
  );
  terminal.click("DISPLAY_FIXTURE_ERROR");
  await terminal.waitFor((s) => !s.includes("ERROR_BODY_MARKER"), "resumed error collapses");
  terminal.click("Ran 2 commands");
  terminal.click(mixedHeader);
  await terminal.waitFor(
    (s) => !s.includes("DISPLAY_FIXTURE_ERROR") && !s.includes("picture.png"),
    "collapse before paging",
  );
  assert.equal(renderedArchive().size, 0, "reload/resume still leave archives unrendered");
  terminal.send("/fixture-state before\r");
  await terminal.waitFor(
    (s) => s.includes("HISTORY_STATE_BEFORE"),
    "session snapshot before paging",
  );
  const persistedBeforePaging = readFileSync(fixture, "utf8");
  terminal.send("HISTORY_DRAFT_KEEP");
  await terminal.waitFor((s) => s.includes("HISTORY_DRAFT_KEEP"), "paging draft");
  const anchorY = terminal.locate("Fixture ready").y;
  terminal.send(TOP);
  await terminal.waitFor(() => renderedArchive().size === 43, "first older batch");
  assert.equal(terminal.locate("Fixture ready").y, anchorY, "prepend keeps the viewport anchor");
  assert(renderedArchive().has("ARCHIVE_078") && !renderedArchive().has("ARCHIVE_073"));
  mark = terminal.mark();
  terminal.resize(120, 68);
  await terminal.waitFor(() => terminal.mark() > mark, "resize a paged transcript");
  assert.equal(renderedArchive().size, 43, "resize must not fetch another batch");
  terminal.send("\x1b[5~");
  await terminal.waitFor((s) => s.includes("ARCHIVE_"), "scroll within the loaded batch");
  assert.equal(renderedArchive().size, 43, "one Page Up does not reach the new top");
  terminal.send(TOP);
  await terminal.waitFor(
    (s) => renderedArchive().size === 91 && s.includes(seamHeader),
    "second batch joins the run split by the page boundary",
  );
  assert(!terminal.screen.includes("echo ARCHIVED_SEAM"), "the seam call moved into its group");
  // Ctrl+Home showed the seam call at the top; its merged header keeps that place.
  // The message just before it, from the new page, must remain above the viewport.
  assert(terminal.locate(seamHeader).y <= 2, "the merged group stays at the previous top");
  assert(!terminal.screen.includes("ARCHIVE_073"), "the viewport did not jump into older rows");
  terminal.click(seamHeader);
  await terminal.waitFor(
    (s) => s.includes("seam.txt") && s.includes("echo ARCHIVED_SEAM"),
    "calls from both pages expand under one header",
  );
  terminal.click(seamHeader);
  await terminal.waitFor((s) => !s.includes("seam.txt"), "seam group collapses");
  assert(
    terminal.screen.includes("Explored 2 files, viewed 1 image"),
    "historical images group with their reads",
  );
  assert(!terminal.screen.includes("ARCHIVED_READ_RESULT"), "historical results start collapsed");
  assert.equal(terminal.locate("✓ Explored 2 files").x, 1, "history also honors output padding");
  terminal.click("Explored 2 files, viewed 1 image");
  await terminal.waitFor((s) => s.includes("archived.txt"), "historical filenames expand");
  assert(terminal.locate("archived.txt").cell.style.underline);
  assert.equal(terminal.locate("archived.txt").row.text.indexOf("✓"), 3);
  terminal.click("archived.txt", true);
  await terminal.waitFor((s) => s.includes("ARCHIVED_VIM_TARGET"), "historical filename opens Vim");
  terminal.send(":q\r");
  await terminal.waitFor(
    (s) => s.includes(seamHeader) && s.includes("HISTORY_DRAFT_KEEP"),
    "return to the historical viewport and draft",
  );
  mark = terminal.mark();
  terminal.send("\x0f");
  await terminal.waitFor(
    (s) => s.includes("ARCHIVED_READ_RESULT") && shown(terminal.rawSince(mark)),
    "Ctrl+O expands historical bodies and image",
  );
  terminal.send("\x0f");
  await terminal.waitFor(
    (s) => !s.includes("ARCHIVED_READ_RESULT"),
    "Ctrl+O collapses historical bodies",
  );
  terminal.send(TOP);
  await terminal.waitFor(
    (s) => renderedArchive().size === 117 && s.includes("ARCHIVE_026"),
    "final older batch",
  );
  terminal.send(TOP);
  await terminal.waitFor((s) => s.includes("ARCHIVE_000"), "beginning of the session");
  terminal.send(`${TOP}\x1b[5~\x1b[<64;10;10M`);
  await delay(150);
  assert.equal(
    renderedArchive().size,
    117,
    "exhaustion never duplicates or drains further entries",
  );
  assert.equal(
    readFileSync(fixture, "utf8"),
    persistedBeforePaging,
    "paging never writes session history",
  );
  terminal.send(BOTTOM);
  await terminal.waitFor(
    (s) => s.includes("BACKGROUND_FINISHED") && s.includes("HISTORY_DRAFT_KEEP"),
    "return to live messages",
  );
  assert(
    terminal.screen.includes("Explored 2 files") &&
      !terminal.screen.includes("ARCHIVED_READ_RESULT"),
  );
  terminal.send("\x03/fixture-state after\r");
  await terminal.waitFor((s) => s.includes("HISTORY_STATE_AFTER"), "session snapshot after paging");
  assert.equal(
    readFileSync(join(root, "after.state.json"), "utf8"),
    readFileSync(join(root, "before.state.json"), "utf8"),
    "model context and branch are unchanged",
  );
  terminal.send(TOP);
  await terminal.waitFor((s) => s.includes("ARCHIVE_000"), "loaded pages remain accessible");
  terminal.send(BOTTOM);
  await terminal.waitFor(
    (s) => s.includes("BACKGROUND_FINISHED"),
    "live view before lifecycle checks",
  );
  await owners("INITIAL");
  terminal.send("/fixture-replace\r");
  await terminal.waitFor(
    (s) => s.includes("REPLACEMENT_ARMED"),
    "arm replacement while Vim is open",
  );
  await expandEditGroup();
  terminal.click("edited.txt", true);
  await terminal.waitFor(
    (s) => s.includes("after") && !s.includes("REPLACEMENT_ARMED"),
    "Vim before replacement",
  );
  const vimPid = Number(readFileSync(join(root, "vim-pid"), "utf8"));
  writeFileSync(join(root, "replace-now"), "replace");
  await terminal.waitFor(
    (s) => s.includes("REPLACEMENT_SESSION_DRAFT"),
    "replacement draft and terminal survive editor shutdown",
  );
  assert.throws(() => process.kill(vimPid, 0), { code: "ESRCH" });
  await owners("VIM_REPLACEMENT");
  for (let i = 0; i < 2; i++) {
    await replace("new", "new");
    await owners(`NEW_${i}`);
  }
  await replace("fixture-resume", "resume");
  await owners("RESUME");
  await replace("fixture-fork", "fork");
  await owners("FORK");
  await replace("reload", "reload");
  await owners("RELOAD");
  terminal.send("@@pl");
  await terminal.waitFor((s) => s.includes("→ plan"), "inline snippets after reload");
  terminal.send("\t");
  await terminal.waitFor((s) => s.includes("ECHO_PLAN"), "inline insertion after reload");
  terminal.send("\x15\x15");
  await terminal.waitFor((s) => !s.includes("ECHO_PLAN"), "clear reloaded snippet draft");
  await replace("fixture-disable-history", "reload");
  await owners("DISABLED", 0);
  assert(!/Row not drawn|could not be drawn/u.test(terminal.rawSince()), "every row was drawn");
  terminal.save();
  console.log(
    `PASS: xterm.js VT + real Pi/Vim; inline snippet composition without submission, groups, codemode scripts live/reloaded/resumed, output padding, Unicode clicks, Markdown file links in Vim, colours/underlines, interrupt hint without layout shifts, gated background work, newer/replacement drafts, saves, images, errors, Ctrl+O, resize, new/resume/fork/reload ownership and disable cleanup, bounded top paging/anchors, archived Vim/images, unchanged context. Pi idle CPU ${cpu.toFixed(2)}s/${IDLE_SECONDS}s. Artifacts: ${root}`,
  );
} catch (error) {
  running?.save();
  console.error(`Terminal test failed. Artifacts: ${root}`);
  throw error;
} finally {
  writeFileSync(gate, "release");
  await running?.close();
}
