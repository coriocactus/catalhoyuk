// Markdown drawn for reading, and selection bounded to text. Code blocks lose their fence lines and
// are indented, and inline code is bold and yellow. Wrapped lines, in Markdown and in plain text,
// keep their indent, and lines end where their text ends. User messages show as typed, without
// Markdown: a green bar beside green italic text, with no background. In fullscreen, Pi's own
// selection then stops at each line's text, before any caret, and starts at its content, skipping
// margins and indents, a copy joins continuation lines back into the lines they came from, and a
// triple-click selects a whole wrapped line.
import { UserMessageComponent, VERSION } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  sliceByColumn,
  stripTerminalSequences,
  Text,
  TuiAltScreen,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { paint } from "../shared/colours.ts";
import { installPatch, isPatched, type Method } from "../shared/patch.ts";
import {
  CONTENT_END,
  CONTENT_START,
  CONTINUES_JOINED,
  CONTINUES_SPACED,
  findEnd,
  findMarker,
} from "../shared/selection.ts";

/** Lines a copy is reading, in order, while Pi's getActiveSelectionText runs. */
const READING = Symbol("prose.reading");
const DEPTH = Symbol("prose.depth");
/** Tokens whose text wraps as prose. Lists, quotes and tables wrap through them. */
const WRAPPED = new Set(["paragraph", "heading", "text"]);
/** What Pi draws before each line of a quote. */
const QUOTE_BORDER = "│ ";
/** Narrower than this, a continuation line does not hang under its line's indent. */
const MIN_ROOM = 12;
/** How far a triple-click follows a wrapped line. */
const MAX_CONTINUATION_LINES = 500;
/** A scroll view scrollbar's track and thumb, after padding at the end of a line. */
const SCROLLBAR = /\s[│┃█]$/u;
/** An escape sequence as pi-tui reads one: CSI to its final letter, OSC and APC to their end. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with ESC.
const ESCAPE = /\x1b(?:\[[^mGKHJ]*[mGKHJ]|[\]_](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\))/uy;

interface Token {
  type: string;
  text?: string;
  lang?: string;
}
interface Point {
  row: number;
  col: number;
  boundary?: boolean;
}
type Continuation = "spaced" | "joined" | undefined;
/** The parts of pi-tui's components this adapter reads, which their declarations keep private. */
interface MarkdownInternals {
  theme: MarkdownTheme;
  defaultTextStyle?: {
    color?: (text: string) => string;
    bgColor?: unknown;
    italic?: boolean;
  };
  paddingX: number;
  paddingY: number;
  blockHighlightedCode?: Map<string, string[]>;
  [DEPTH]?: number;
}
interface UserMessageInternals {
  text: string;
  children: Component[];
  outputPad: number;
  clear: () => void;
  addChild: (component: Component) => void;
}
interface TextInternals {
  text: string;
  paddingX: number;
  cachedText?: string;
  cachedWidth?: number;
  cachedLines?: string[];
}
interface ScreenInternals {
  [READING]?: Continuation[];
  getSelectionSourceLine: (point: Point) => string;
}

const continuation = (line: string): Continuation => {
  const marker = findMarker(line)?.marker;
  return marker === CONTINUES_SPACED
    ? "spaced"
    : marker === CONTINUES_JOINED
      ? "joined"
      : undefined;
};
const isImageLine = (line: string) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=");

/**
 * Splits a line where its indent of `length` characters ends, skipping escape sequences. The rest
 * of the line keeps every code to its end, and starts with the codes before it, so that its wrap
 * keeps their styles. Markers and other APC sequences mark a place, not a style: only the head
 * keeps them.
 */
function splitIndent(line: string, length: number): { head: string; body: string } {
  let codes = "";
  let at = 0;
  for (let seen = 0; seen < length && at < line.length; ) {
    ESCAPE.lastIndex = at;
    const code = ESCAPE.exec(line)?.[0];
    if (!code) {
      at++;
      seen++;
      continue;
    }
    if (!code.startsWith("\x1b_")) {
      codes += code;
    }
    at += code.length;
  }
  return { head: line.slice(0, at), body: `${codes}${line.slice(at)}` };
}

/**
 * Wraps a line to `width` after `prefix`. The first line keeps its own indent and, when
 * `mark` is set, marks where its content starts. Its continuation lines hang under that indent and mark how
 * they continue it. The prefix is layout, such as a code block's indent, so it is never copied.
 */
export function wrapLine(line: string, width: number, prefix = "", mark = true): string[] {
  // A line break inside a line, such as Markdown's soft and hard breaks or CRLF output, starts
  // a new line, never a continuation. Most lines have none, and most fit: neither is split.
  // pi-tui splits as Pi's own wrap would, starting each part with the styles still open.
  if (line.includes("\n") || line.includes("\r")) {
    return wrapTextWithAnsi(line, Number.MAX_SAFE_INTEGER).flatMap((part) =>
      wrapLine(part, width, prefix, mark),
    );
  }
  const start = mark ? CONTENT_START : "";
  const prefixWidth = prefix ? visibleWidth(prefix) : 0;
  if (!line || isImageLine(line) || prefixWidth + visibleWidth(line) <= width) {
    return [`${prefix}${start}${line}`];
  }
  const plain = stripTerminalSequences(line);
  const indent = plain.slice(0, plain.length - plain.trimStart().length);
  // The line's own indent, in columns, so wide spaces measure right.
  let own = visibleWidth(indent);
  let room = width - prefixWidth - own;
  if (room < MIN_ROOM) {
    // Too little room to hang under the indent: wrap the whole line, indent included.
    own = 0;
    room = Math.max(1, width - prefixWidth);
  }
  const hang = own;
  let head = "";
  let body = line;
  if (own && line.startsWith(indent)) {
    // No styling inside the indent, as in most output: cut by characters, not by columns.
    head = indent;
    body = line.slice(indent.length);
  } else if (own) {
    // Codes in or before the indent: cut where its characters end, so that no code is lost.
    ({ head, body } = splitIndent(line, indent.length));
  }
  const source = stripTerminalSequences(body);
  let at = 0;
  // Whether the wrap dropped a space since the last piece with text.
  let spaced = false;
  return wrapTextWithAnsi(body, room).map((piece, index) => {
    // Find the piece in the line to learn what the wrap dropped before it. The first piece keeps
    // the line's leading whitespace, where the line wraps whole. A later one can start with a
    // space too, which pi-tui keeps when it drops a no-break space before it.
    const text = stripTerminalSequences(piece);
    while (
      index &&
      at < source.length &&
      /\s/u.test(source[at] ?? "") &&
      !source.startsWith(text, at)
    ) {
      at++;
      spaced = true;
    }
    if (source.startsWith(text, at)) {
      at += text.length;
    } else {
      // Pi changed the piece, for example dropping spaces inside it: find it further on.
      const found = text ? source.indexOf(text, at) : -1;
      spaced ||= found < 0 || /\s/u.test(source.slice(at, found));
      if (found >= 0) {
        at = found + text.length;
      }
    }
    const continues = spaced ? CONTINUES_SPACED : CONTINUES_JOINED;
    // A piece of codes alone, which pi-tui can leave before a long word, passes the space on.
    if (text) {
      spaced = false;
    }
    if (!index) {
      return `${prefix}${start}${head}${piece}`;
    }
    return `${prefix}${" ".repeat(hang)}${continues}${piece}`;
  });
}

/**
 * Marks where each line of a quote starts, after its border: the border is layout. A line that is
 * already marked, such as a nested quote's, keeps its own marker, further in.
 */
function markQuote(lines: readonly string[], border: string): string[] {
  return lines.map((line) =>
    line.startsWith(border) && !findMarker(line)
      ? `${border}${CONTENT_START}${line.slice(border.length)}`
      : line,
  );
}

/** Every theme slot styles nothing, so a probe sees only the layout. */
const plainTheme = new Proxy({} as MarkdownTheme, {
  get: (_, key) =>
    key === "highlightCode" || key === "codeBlockIndent" ? undefined : (text: string) => text,
});
const trimmedLines = (lines: readonly string[]) =>
  lines.map((line) => stripTerminalSequences(line).trimEnd());

/**
 * Markdown themes with inline code and headings in the terminal's own colours: code bold, in its
 * yellow, and headings in its cyan, bold as Pi draws them. List markers take the text's colour.
 */
const restyledThemes = new WeakMap<MarkdownTheme, MarkdownTheme>();
function restyled(base: MarkdownTheme): MarkdownTheme {
  let theme = restyledThemes.get(base);
  if (!theme) {
    // Everything else the theme draws, it draws as before.
    theme = Object.assign(Object.create(base) as MarkdownTheme, {
      code: (text: string) => base.bold(paint(undefined, "yellow", text)),
      heading: (text: string) => paint(undefined, "sky", text),
      listBullet: (text: string) => text,
    });
    restyledThemes.set(base, theme);
    restyledThemes.set(theme, theme);
  }
  return theme;
}

/** A line of a user message: green italic, as typed. */
function typed(line: string): string {
  const text = line.replace(/ +$/u, "");
  return stripTerminalSequences(text) ? `\x1b[3m${paint(undefined, "moss", text)}\x1b[23m` : text;
}

/**
 * A user message as typed: its text, without Markdown, in green italic, with a green bar beside
 * each line, blank lines included, and no background. Pi puts a blank line above and below it.
 * The bar is layout: a selection starts after it.
 */
class Quoted implements Component {
  private readonly text: Text;
  private readonly pad: () => number;
  private drawn?: { source: readonly string[]; pad: number; lines: string[] };

  constructor(text: string, pad: () => number) {
    this.text = new Text(text, 0, 0);
    this.pad = pad;
  }

  render(width: number): string[] {
    const pad = Math.max(0, Math.min(this.pad(), width - 3));
    const source = this.text.render(Math.max(1, width - pad - 2));
    if (this.drawn?.source === source && this.drawn.pad === pad) {
      return this.drawn.lines;
    }
    const bar = `${" ".repeat(pad)}${paint(undefined, "moss", "┃")} `;
    const lines = source.map(
      (line) => `${bar}${findMarker(line) ? "" : CONTENT_START}${typed(line)}`,
    );
    this.drawn = { source, pad, lines };
    return lines;
  }

  invalidate(): void {
    this.drawn = undefined;
    this.text.invalidate();
  }
}

/** Pi still draws a code block as `` ```lang ``, the indented code, then `` ``` ``. */
function knownMarkdown(render: Method): boolean {
  const probe = new Markdown("```js\nx = 1\n```", 0, 0, plainTheme);
  const lines = trimmedLines(render.call(probe, 40));
  return lines[0] === "```js" && lines.includes("  x = 1") && lines.at(-1) === "```";
}

/** Pi's Text still wraps at spaces and caches its lines by text and width. */
function knownText(render: Method): boolean {
  // Pi declares Text's cache private, so its type shares no fields with this view of it. The
  // comparisons below are the check that the fields are still there.
  const probe = new Text("ab cd", 0, 0) as unknown as TextInternals;
  const lines = render.call(probe, 3);
  return (
    JSON.stringify(trimmedLines(lines)) === '["ab","cd"]' &&
    probe.cachedText === "ab cd" &&
    probe.cachedWidth === 3 &&
    probe.cachedLines === lines
  );
}

/** Pi's selection still takes column bounds per line, and copies each line as one line of text. */
function knownSelection(columns: Method, copy: Method, lineSelection: Method): boolean {
  const probe = Object.assign(Object.create(TuiAltScreen.prototype), {
    selectionAnchor: { row: 0, col: 0 },
    selectionFocus: { row: 1, col: 1 },
    previousScreen: ["ab ", "cd"],
  });
  const bounded = columns.call(
    probe,
    "abcdef",
    0,
    { start: { row: 0, col: 0 }, end: { row: 0, col: 5 } },
    2,
  );
  const line = lineSelection.call(probe, { row: 1, col: 0 });
  return (
    typeof probe.getSelectionSourceLine === "function" &&
    bounded.start === 2 &&
    bounded.end === 6 &&
    copy.call(probe) === "ab\ncd" &&
    line.start.row === 1 &&
    line.end.col === 2
  );
}

/**
 * Pi still builds a user message as one Markdown with its padding, a background, and the user's
 * text colour.
 */
function knownUser(rebuild: Method): boolean {
  const probe = new UserMessageComponent("x", plainTheme, 1) as unknown as UserMessageInternals;
  rebuild.call(probe);
  const markdown = probe.children[0] as unknown as MarkdownInternals | undefined;
  return (
    probe.children.length === 1 &&
    probe.children[0] instanceof Markdown &&
    markdown?.paddingX === 1 &&
    markdown.paddingY === 1 &&
    typeof markdown.defaultTextStyle?.bgColor === "function" &&
    typeof markdown.defaultTextStyle.color === "function" &&
    probe.text === "x"
  );
}

/** Through the patched methods: fences gone, code and wraps marked, backgrounds still full. */
function checkMarkdown(): boolean {
  const code = new Markdown("```js\nx\n```", 0, 0, plainTheme).render(20);
  const wrapped = new Markdown("aa bb cc dd ee ff gg hh", 0, 0, plainTheme).render(8);
  const filled = new Markdown("x", 0, 0, plainTheme, { bgColor: (line: string) => line }).render(
    10,
  );
  const inline = new Markdown("`x`", 0, 0, plainTheme).render(10);
  const heading = new Markdown("## y", 0, 0, plainTheme).render(10);
  return (
    !trimmedLines(code).includes("```js") &&
    code.some((line) => findMarker(line)?.marker === CONTENT_START) &&
    wrapped.some((line) => continuation(line) === "spaced") &&
    visibleWidth(filled[0] ?? "") === 10 &&
    (inline[0] ?? "").includes(paint(undefined, "yellow", "x")) &&
    (heading[0] ?? "").includes(paint(undefined, "sky", "y"))
  );
}

/**
 * Through the patched rebuild: the bar beside each line of the text. Whatever the Markdown draws:
 * its own check is the Markdown group's.
 */
function checkUser(): boolean {
  const lines = new UserMessageComponent("hi", plainTheme, 1).render(20);
  return (
    lines.length > 0 &&
    trimmedLines(lines).every((line) => line.startsWith(" ┃")) &&
    (lines[0] ?? "").includes(paint(undefined, "moss", "┃"))
  );
}

/** Through the patched render: wrapped and marked inside the margins, and still cached. */
function checkText(): boolean {
  const probe = new Text("aa bb cc dd", 1, 0);
  const lines = probe.render(8);
  return (
    JSON.stringify(trimmedLines(lines)) === '[" aa bb"," cc dd"]' &&
    continuation(lines[1] ?? "") === "spaced" &&
    probe.render(8) === lines
  );
}

/** Through the patched selection: a copy reads line by line, so it can join continuation lines. */
function checkSelection(): boolean {
  // A bare screen with only what a copy reads: the method is looked up as Pi's own code would.
  const probe: { getActiveSelectionText?: () => unknown } = Object.assign(
    Object.create(TuiAltScreen.prototype),
    {
      selectionAnchor: { row: 0, col: 0 },
      selectionFocus: { row: 1, col: 9 },
      previousScreen: [`${CONTENT_START}aa   `, `  ${CONTINUES_SPACED}bb${CONTENT_END} ▸`],
    },
  );
  return probe.getActiveSelectionText?.() === "aa bb";
}

/**
 * What prose replaces: three patches, each probed, installed, and then checked on its own, so a
 * part of Pi that changed costs only the patch that depends on it.
 */
const GROUPS: {
  /** Names the group's patch. */
  key: string;
  label: string;
  methods: { key: string; target: object; name: string }[];
  known: (originals: Method[]) => boolean;
  check: () => boolean;
}[] = [
  {
    key: "markdown",
    label: "Markdown code blocks changed. prose left Pi's own Markdown",
    methods: [
      { key: "markdown.renderToken", target: Markdown.prototype, name: "renderToken" },
      { key: "markdown.render", target: Markdown.prototype, name: "render" },
    ],
    known: ([, render]) => knownMarkdown(render),
    check: checkMarkdown,
  },
  {
    key: "text",
    label: "text wrapping changed. prose left Pi's own plain text",
    methods: [{ key: "text.render", target: Text.prototype, name: "render" }],
    known: ([render]) => knownText(render),
    check: checkText,
  },
  {
    key: "selection",
    label: "text selection changed. prose left Pi's own selection",
    methods: [
      {
        key: "screen.getSelectionColumns",
        target: TuiAltScreen.prototype,
        name: "getSelectionColumns",
      },
      {
        key: "screen.getActiveSelectionText",
        target: TuiAltScreen.prototype,
        name: "getActiveSelectionText",
      },
      { key: "screen.getLineSelection", target: TuiAltScreen.prototype, name: "getLineSelection" },
    ],
    known: ([columns, copy, line]) => knownSelection(columns, copy, line),
    check: checkSelection,
  },
  {
    key: "user",
    label: "user messages changed. prose left Pi's own user messages",
    methods: [{ key: "user.rebuild", target: UserMessageComponent.prototype, name: "rebuild" }],
    known: ([rebuild]) => knownUser(rebuild),
    check: checkUser,
  },
];

function replacement(key: string, original: Method): Method {
  switch (key) {
    case "markdown.renderToken": {
      const code = function (this: MarkdownInternals, token: Token, width: number, next?: string) {
        const source = token.text ?? "";
        let lines: string[];
        if (this.theme.highlightCode) {
          // The same per-block cache Pi's own code block uses.
          const cacheKey = `${token.lang ?? ""}\0${source}`;
          lines =
            this.blockHighlightedCode?.get(cacheKey) ??
            this.theme.highlightCode(source, token.lang);
          this.blockHighlightedCode?.set(cacheKey, lines);
        } else {
          lines = source.split("\n").map((line) => this.theme.codeBlock(line));
        }
        const indent = this.theme.codeBlockIndent ?? "  ";
        const shown = lines.flatMap((line) => wrapLine(line, width, indent));
        // Pi's own spacing after a code block.
        if (next && next !== "space") {
          shown.push("");
        }
        return shown;
      };
      return function (
        this: MarkdownInternals,
        token: Token,
        width: number,
        next?: string,
        style?: unknown,
      ) {
        const depth = this[DEPTH] ?? 0;
        this[DEPTH] = depth + 1;
        try {
          let lines: string[];
          if (token.type === "code") {
            lines = code.call(this, token, width, next);
          } else {
            lines = original.call(this, token, width, next, style);
            // Wrap leaf text here, marking continuations, before Pi's own wrapping would drop that.
            if (WRAPPED.has(token.type)) {
              lines = lines.flatMap((line) => wrapLine(line, width, "", false));
            } else if (token.type === "blockquote") {
              lines = markQuote(lines, this.theme.quoteBorder(QUOTE_BORDER));
            }
          }
          if (depth) {
            return lines;
          }
          // A whole line, list bullets included: mark where it starts.
          return lines.map((line) =>
            !line || findMarker(line) ? line : `${CONTENT_START}${line}`,
          );
        } finally {
          this[DEPTH] = depth;
        }
      };
    }
    case "markdown.render": {
      // Each Markdown's lines as last drawn, and trimmed. Pi draws again only the block that
      // changed, such as the last one of a streaming reply: a line it kept keeps its trimmed copy.
      const trimmed = new WeakMap<object, { lines: readonly string[]; result: string[] }>();
      return function (this: MarkdownInternals, width: number) {
        // Inline code and headings in the terminal's colours, through the theme every token is
        // drawn with.
        this.theme = restyled(this.theme);
        const lines: readonly string[] = original.call(this, width);
        // A background must still reach the edge, as user messages need.
        if (this.defaultTextStyle?.bgColor) {
          return lines;
        }
        const known = trimmed.get(this);
        if (known?.lines === lines) {
          return known.result;
        }
        const result = lines.map((line, index) =>
          known?.lines[index] === line
            ? known.result[index]
            : isImageLine(line)
              ? line
              : line.replace(/ +$/u, ""),
        );
        trimmed.set(this, { lines, result });
        return result;
      };
    }
    case "text.render":
      return function (this: TextInternals, width: number) {
        if (this.cachedLines && this.cachedText === this.text && this.cachedWidth === width) {
          return this.cachedLines;
        }
        const source = this.text;
        if (!source || source.trim() === "") {
          return original.call(this, width);
        }
        // Wrap each line as Pi would, but marked, so Pi's own wrapping finds nothing left to do.
        const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
        const contentWidth = Math.max(1, width - paddingX * 2);
        this.text = source
          .replace(/\t/gu, "   ")
          .split(/\r\n|\r|\n/u)
          .flatMap((line) => wrapLine(line, contentWidth))
          .join("\n");
        try {
          return original.call(this, width);
        } finally {
          this.text = source;
          // Pi caches by the text it rendered: key the cache by the text it was given.
          this.cachedText = source;
        }
      };
    case "screen.getSelectionColumns":
      return function (
        this: ScreenInternals,
        line: string,
        row: number,
        selection: unknown,
        minColumn?: number,
        maxColumn?: number,
      ) {
        const limit = maxColumn ?? visibleWidth(line);
        // Every line ends at its last character, wherever its padding or background reaches.
        let content = stripTerminalSequences(sliceByColumn(line, 0, limit, true)).trimEnd();
        // While highlighting, the line may end in the scroll view's scrollbar, after padding.
        if (maxColumn !== undefined && SCROLLBAR.test(content) && visibleWidth(content) === limit) {
          content = content.slice(0, -1).trimEnd();
        }
        // A line that marks where its content ends, before its caret, ends there.
        const ending = findEnd(line);
        const end = Math.min(
          limit,
          visibleWidth(content),
          ending === undefined ? limit : visibleWidth(line.slice(0, ending)),
        );
        const found = findMarker(line);
        const start = found
          ? Math.max(minColumn ?? 0, visibleWidth(line.slice(0, found.at)))
          : minColumn;
        this[READING]?.push(continuation(line));
        return original.call(this, line, row, selection, start, end);
      };
    case "screen.getActiveSelectionText":
      return function (this: ScreenInternals) {
        const reading: Continuation[] = [];
        this[READING] = reading;
        let copied: string | undefined;
        try {
          copied = original.call(this);
        } finally {
          delete this[READING];
        }
        if (!copied) {
          return copied;
        }
        const lines = copied.split("\n");
        // Pi copies each line it reads as one line of text. If that ever changes, copy what Pi copied.
        if (lines.length !== reading.length) {
          return copied;
        }
        const joined: string[] = [];
        for (const [index, line] of lines.entries()) {
          const continues = reading[index];
          if (!continues || !joined.length) {
            joined.push(line);
          }
          // A continuation line selected only in its indent adds nothing.
          else if (line) {
            joined[joined.length - 1] += `${continues === "spaced" ? " " : ""}${line}`;
          }
        }
        return joined.join("\n");
      };
    case "user.rebuild":
      return function (this: UserMessageInternals) {
        original.call(this);
        const [markdown] = this.children;
        if (this.children.length !== 1 || !(markdown instanceof Markdown)) {
          return;
        }
        if (typeof this.text !== "string") {
          return;
        }
        // The text as typed, in place of Pi's Markdown, its background and padding: the bar and
        // the blank lines around it take their place.
        this.clear();
        this.addChild(new Quoted(this.text, () => this.outputPad));
      };
    case "screen.getLineSelection":
      return function (this: ScreenInternals, point: Point) {
        const range = original.call(this, point);
        if (typeof this.getSelectionSourceLine !== "function") {
          return range;
        }
        // A triple-click selects the wrapped line with its continuation lines, not just the line clicked.
        const row = (at: number) => this.getSelectionSourceLine({ ...point, row: at });
        let first = point.row;
        let last = point.row;
        while (
          first > 0 &&
          point.row - first < MAX_CONTINUATION_LINES &&
          continuation(row(first))
        ) {
          first--;
        }
        while (last - point.row < MAX_CONTINUATION_LINES && continuation(row(last + 1))) {
          last++;
        }
        if (first === point.row && last === point.row) {
          return range;
        }
        return {
          start: { ...point, row: first, col: 0 },
          end: { ...point, row: last, col: visibleWidth(row(last)), boundary: true },
        };
      };
    default:
      return original;
  }
}

/** A probe's verdict. One that throws has its answer: Pi is not as expected. */
function holds(probe: () => boolean): boolean {
  try {
    return probe();
  } catch {
    return false;
  }
}

/**
 * Installs the adapter, or joins it if another session of this extension already did. A group
 * whose Pi code no longer looks as expected is left alone, with one warning. Throws when another
 * extension replaced one of prose's methods.
 */
export function installProse(report: (message: string) => void): () => void {
  const releases: (() => void)[] = [];
  const release = () => {
    for (const undo of releases.splice(0).reverse()) {
      undo();
    }
  };
  try {
    for (const group of GROUPS) {
      const key = `prose.${group.key}.patch.v2`;
      const changed = () =>
        report(`Pi ${VERSION}: ${group.label}. Run npm run verify in ~/.pi/agent/extensions.`);
      // Pi's own methods are probed before the first owner replaces them. A later owner finds
      // prose's replacements there, which the first one checked.
      if (!isPatched(key, group.methods[0].target)) {
        // Read by name, as the patch will: prose's types declare each of these methods.
        const found = group.methods.map(
          ({ target, name }) => (target as Record<string, Method | undefined>)[name],
        );
        const known =
          found.every((method) => typeof method === "function") &&
          holds(() => group.known(found as Method[]));
        if (!known) {
          changed();
          continue;
        }
      }
      const patch = installPatch<object, undefined>({
        key,
        name: "prose's adapter",
        sites: group.methods,
        owner: {},
        build: (originals) => ({
          methods: originals.map((original, index) =>
            replacement(group.methods[index].key, original),
          ),
          state: undefined,
        }),
      });
      // Pi code can pass the probes yet stop calling what prose patched. Check through the
      // patch, and put back Pi's own methods for a group that no longer works.
      if (patch.first && !holds(group.check)) {
        patch.release();
        changed();
        continue;
      }
      releases.push(patch.release);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
