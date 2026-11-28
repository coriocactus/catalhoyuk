import {
  AssistantMessageComponent,
  InteractiveMode,
  type SessionEntry,
  type SessionManager,
  type SettingsManager,
  sessionEntryToContextMessages,
  ToolExecutionComponent,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, type ScrollView, type TUI } from "@earendil-works/pi-tui";
import { HISTORY_PAGE, type HistoryPage, type HistoryRenderState } from "../shared/history.ts";
import { installPatch } from "../shared/patch.ts";
import type { TranscriptView } from "../shared/transcript.ts";
import { captureViewportAnchor } from "./anchors.ts";
import {
  type Checkpoint,
  drawnAbove,
  HistoryCursor,
  historyBoundary,
  historyGap,
  leftOutCheckpoint,
  PAGE_SIZE,
  recentEntries,
} from "./model.ts";
import { attachTopPaging } from "./scroll.ts";

type Renderers = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;
type RenderEntries = (
  this: NativeHost,
  entries: SessionEntry[],
  options?: { updateFooter?: boolean; populateHistory?: boolean },
) => void;

// The ONLY private Pi boundary. Reuse native message/tool rendering against an
// isolated receiver: no calls in progress, editor history, footer, or agent writes.
export interface NativeHost {
  renderSessionEntries: RenderEntries;
  chatContainer: Container;
  documentContainer: Container;
  pendingTools: Map<string, ToolExecutionComponent>;
  transcriptScrollView: ScrollView;
  sessionManager: Pick<
    SessionManager,
    "getEntry" | "getCwd" | "getSessionId" | "buildContextEntries"
  >;
  settingsManager: Pick<SettingsManager, "getShowImages" | "getImageWidthCells">;
  ui: TUI;
  toolOutputExpanded: boolean;
  hideThinkingBlock: boolean;
  hiddenThinkingLabel: string;
  outputPad: number;
  getRegisteredToolDefinition: (name: string) => Renderers | undefined;
  getUserMessageText: (message: unknown) => string;
  editor: { addToHistory?: (text: string) => void };
}

function renderersForPage(
  definition: Renderers | undefined,
  page: HistoryPage,
): Renderers | undefined {
  if (!definition) {
    return undefined;
  }
  const call = definition.renderCall;
  const result = definition.renderResult;
  return {
    ...definition, // Preserve native-image ownership symbols and renderShell.
    ...(call
      ? {
          renderCall(...args: Parameters<NonNullable<Renderers["renderCall"]>>) {
            (args[2].state as HistoryRenderState)[HISTORY_PAGE] = page;
            return call(args[0], args[1], args[2]);
          },
        }
      : {}),
    ...(result
      ? {
          renderResult(...args: Parameters<NonNullable<Renderers["renderResult"]>>) {
            (args[3].state as HistoryRenderState)[HISTORY_PAGE] = page;
            return result(args[0], args[1], args[2], args[3]);
          },
        }
      : {}),
  };
}

/**
 * Pi puts a blank line above a user message only when the transcript already has rows. Rearview
 * builds a page, and the entries drawn first, in an empty container, though history Pi draws may
 * sit above them: a row that draws nothing stands for it while Pi builds.
 */
function belowHistory(container: Container, drawn: boolean, build: () => void): void {
  if (!drawn || container.children.length > 0) {
    build();
    return;
  }

  const standIn: Component = { render: () => [], invalidate() {} };
  container.addChild(standIn);
  try {
    build();
  } finally {
    container.removeChild(standIn);
  }
}

export function renderHistoryPage(
  host: NativeHost,
  entries: SessionEntry[],
  render: RenderEntries,
  scope?: object,
): Container {
  const page: HistoryPage = { entries, cwd: host.sessionManager.getCwd(), scope };
  const receiver: NativeHost = Object.create(host);
  receiver.chatContainer = new Container();
  receiver.pendingTools = new Map();
  receiver.getRegisteredToolDefinition = (name) =>
    renderersForPage(host.getRegisteredToolDefinition(name), page);
  const lookup = (id: string) => host.sessionManager.getEntry(id);
  // No populateHistory/updateFooter flags.
  belowHistory(receiver.chatContainer, drawnAbove(entries[0], lookup), () =>
    render.call(receiver, entries),
  );
  return receiver.chatContainer;
}

function expand(component: Component, value: boolean): void {
  if ("setExpanded" in component && typeof component.setExpanded === "function") {
    component.setExpanded(value);
  }
}

function pad(component: Component, value: number): void {
  if ("setOutputPad" in component && typeof component.setOutputPad === "function") {
    component.setOutputPad(value);
  }
}

class HistoryPages extends Container {
  private readonly host: NativeHost;

  constructor(host: NativeHost) {
    super();
    this.host = host;
  }
  override render(width: number): readonly string[] {
    return this.host.ui.mode === "fullscreen" ? super.render(width) : [];
  }
  setExpanded(value: boolean): void {
    for (const page of this.children as Container[]) {
      for (const child of page.children) {
        expand(child, value);
      }
    }
  }
  /** Pi passes Output padding changes to each child of the transcript, including this one. */
  setOutputPad(value: number): void {
    for (const page of this.children as Container[]) {
      for (const child of page.children) {
        pad(child, value);
      }
    }
  }
}

export class HistoryController {
  private readonly pages: HistoryPages;
  private readonly pageEntries = new Map<Container, readonly SessionEntry[]>();
  private scope: object = {};
  private readonly display?: (view: TranscriptView) => void;
  private padding = 0;
  private readonly filler: Component;
  private readonly topPaging: ReturnType<typeof attachTopPaging>;
  private cursor?: HistoryCursor;
  private boundaryKey?: string;
  private sessionId?: string;
  private boundary: string | null = null;
  private firstDisplayed?: string;
  private generation = 0;
  private busy = false;
  private closed = false;
  private failed = false;
  private presentation = "";
  private contextEntries: SessionEntry[] = [];
  /** The latest compaction, when the last selection left its summary for a page of a new view. */
  private leftOut: Checkpoint | undefined;
  private readonly host: NativeHost;
  private readonly render: RenderEntries;
  private readonly report: (error: unknown) => void;
  private readonly size: number;

  constructor(
    host: NativeHost,
    render: RenderEntries,
    report: (error: unknown) => void,
    size = PAGE_SIZE,
    display?: (view: TranscriptView) => void,
  ) {
    this.host = host;
    this.display = display;
    this.render = render;
    this.report = report;
    this.size = size;
    this.pages = new HistoryPages(host);
    this.filler = {
      render: () => (host.ui.mode === "fullscreen" ? new Array(this.padding).fill("") : []),
      invalidate() {},
    };
    this.topPaging = attachTopPaging(host.transcriptScrollView, {
      active: () => !this.closed && host.ui.mode === "fullscreen",
      width: () => host.ui.terminal.columns,
      load: () => this.requestOlder(),
      settled: () => {
        this.busy = false;
      },
      end: () => {
        if (this.padding) {
          this.padding = 0;
          host.ui.requestRender();
        }
      },
    });
  }

  select(entries: SessionEntry[]): SessionEntry[] {
    this.leftOut = undefined;
    if (
      this.host.ui.mode !== "fullscreen" ||
      (this.sessionId === this.host.sessionManager.getSessionId() &&
        this.boundaryKey &&
        !this.firstDisplayed)
    ) {
      return entries;
    }
    const keepFrom =
      this.sessionId === this.host.sessionManager.getSessionId() ? this.firstDisplayed : undefined;
    const selected = recentEntries(entries, this.size, keepFrom);
    const checkpoint = leftOutCheckpoint(entries, selected);
    // Only a new view leaves the summary to its pages. A compaction since the view started stays
    // above the latest entries, as before, since the entry it kept first may be drawn already.
    if (checkpoint && keepFrom && checkpoint.entry.id !== this.cursor?.checkpoint?.entry.id) {
      return [checkpoint.entry, ...selected];
    }
    this.leftOut = checkpoint;
    return selected;
  }

  present(entries: SessionEntry[]): void {
    const boundary = historyBoundary(entries);
    const key = JSON.stringify([this.host.sessionManager.getSessionId(), entries[0]?.id, boundary]);
    let gap: SessionEntry[] | undefined;
    if (key !== this.boundaryKey) {
      gap =
        this.boundaryKey && this.sessionId === this.host.sessionManager.getSessionId()
          ? historyGap(
              boundary,
              this.boundary,
              (id) => this.host.sessionManager.getEntry(id),
              new Set(entries.map((entry) => entry.id)),
              this.cursor?.checkpoint?.entry.id,
            )
          : undefined;
      if (!gap) {
        this.scope = {};
        this.pages.clear();
        this.pageEntries.clear();
      }
    }
    this.display?.({
      sessionId: this.host.sessionManager.getSessionId(),
      cwd: this.host.sessionManager.getCwd(),
      entries,
      expanded: this.host.toolOutputExpanded,
      scope: this.scope,
      history: [
        ...this.pages.children.flatMap((page) => this.pageEntries.get(page as Container) ?? []),
        ...(gap ?? []),
      ],
    });
  }

  refresh(entries: SessionEntry[]): void {
    if (this.closed) {
      return;
    }
    const boundary = historyBoundary(entries);
    const sessionId = this.host.sessionManager.getSessionId();
    const key = JSON.stringify([sessionId, entries[0]?.id, boundary]);
    this.contextEntries = entries;
    if (this.boundaryKey !== key) {
      this.generation++;
      this.busy = false;
      this.failed = false;
      this.padding = 0;
      this.topPaging.reset();
      const visible = new Set(entries.map((entry) => entry.id));
      const lookup = (id: string) => this.host.sessionManager.getEntry(id);
      const gap =
        this.boundaryKey && this.sessionId === sessionId
          ? historyGap(boundary, this.boundary, lookup, visible, this.cursor?.checkpoint?.entry.id)
          : undefined;
      if (gap) {
        if (gap.length) {
          this.pages.addChild(this.renderPage(gap));
        }
      } else {
        this.pages.clear();
        this.pageEntries.clear();
        this.cursor = new HistoryCursor(boundary, lookup, visible, this.leftOut);
      }
      this.boundaryKey = key;
      this.boundary = boundary;
      this.sessionId = sessionId;
    }
    this.firstDisplayed = (entries[0]?.type === "compaction" ? entries[1] : entries[0])?.id;
    // Pi clears the transcript on compaction, tree navigation, and display rebuilds.
    if (
      (this.cursor?.next || this.pages.children.length) &&
      !this.host.chatContainer.children.includes(this.pages)
    ) {
      this.host.chatContainer.children.unshift(this.pages);
    }
    if (!this.host.documentContainer.children.includes(this.filler)) {
      this.host.documentContainer.addChild(this.filler);
    }
    this.synchronize();
  }

  synchronize(): void {
    if (this.closed) {
      return;
    }
    const host = this.host;
    const show = host.settingsManager.getShowImages();
    const width = host.settingsManager.getImageWidthCells();
    const signature = JSON.stringify([
      host.hideThinkingBlock,
      host.hiddenThinkingLabel,
      host.outputPad,
      show,
      width,
    ]);
    if (signature === this.presentation) {
      return;
    }
    this.presentation = signature;
    for (const page of this.pages.children as Container[]) {
      for (const child of page.children) {
        if (child instanceof AssistantMessageComponent) {
          child.setHideThinkingBlock(host.hideThinkingBlock);
          child.setHiddenThinkingLabel(host.hiddenThinkingLabel);
        }
        pad(child, host.outputPad);
        if (child instanceof ToolExecutionComponent) {
          child.setShowImages(show);
          child.setImageWidthCells(width);
        }
      }
    }
    this.host.ui.requestRender();
  }

  private requestOlder(): void {
    if (this.closed || this.failed || this.busy || !this.cursor?.next) {
      return;
    }
    this.busy = true;
    const generation = this.generation;
    // Coalesce wheel reports/Home repeats. Never construct history during layout.
    queueMicrotask(() => {
      if (this.closed || generation !== this.generation) {
        return;
      }
      if (this.host.ui.mode !== "fullscreen" || this.host.transcriptScrollView.scrollTop !== 0) {
        this.busy = false;
        return;
      }
      try {
        const cursor = this.cursor;
        const prepared = cursor?.prepare(this.size);
        if (!prepared || !cursor) {
          this.busy = false;
          return;
        }
        const scroll = this.host.transcriptScrollView;
        const width = scroll.getContentWidth(this.host.ui.terminal.columns);
        const anchor = captureViewportAnchor(
          () => this.components(),
          // Header, resources, and filler are direct document children; transcript rows are not.
          (component) => !this.host.documentContainer.children.includes(component),
          scroll.scrollTop,
          width,
        );
        const change: TranscriptView = {
          sessionId: this.host.sessionManager.getSessionId(),
          cwd: this.host.sessionManager.getCwd(),
          entries: prepared.entries,
          expanded: this.host.toolOutputExpanded,
          scope: this.scope,
          prepend: true,
        };
        let page: Container | undefined;
        try {
          this.display?.(change);
          page = this.renderPage(prepared.entries);
          if (this.closed || generation !== this.generation || cursor !== this.cursor) {
            change.transaction?.rollback();
            this.pageEntries.delete(page);
            return;
          }
          cursor.commit(prepared);
          change.transaction?.commit();
          this.pages.children.unshift(page);
        } catch (error) {
          change.transaction?.rollback();
          if (page) {
            this.pageEntries.delete(page);
          }
          throw error;
        }
        // Preserve blank space below short transcripts, even when merging a
        // group removed an old header and the new page added no net rows.
        const afterHeight = this.host.documentContainer.render(width).length;
        const added = anchor?.(width) ?? page.render(width).length;
        this.padding += Math.max(
          0,
          Math.max(0, scroll.scrollTop + added) + scroll.viewportHeight - afterHeight,
        );
        this.topPaging.anchor(anchor ?? page);
        this.host.ui.requestRender();
      } catch (error) {
        this.busy = false;
        this.failed = true;
        this.report(error);
      }
    });
  }

  private components(): Component[] {
    return this.host.documentContainer.children.flatMap((child) =>
      child === this.host.chatContainer
        ? this.host.chatContainer.children.flatMap((entry) =>
            entry === this.pages
              ? this.pages.children.flatMap((page) => (page as Container).children)
              : [entry],
          )
        : [child],
    );
  }

  private renderPage(source: readonly SessionEntry[]): Container {
    const entries = [...source];
    const calls = new Set<string>();
    const results = new Set<string>();
    for (const entry of entries) {
      if (entry.type !== "message") {
        continue;
      }
      if (entry.message.role === "assistant") {
        for (const block of entry.message.content ?? []) {
          if (block.type === "toolCall") {
            calls.add(block.id);
          }
        }
      }
      if (entry.message.role === "toolResult") {
        results.add(entry.message.toolCallId);
      }
    }
    // Old compactions can retain a result but omit its call. Complete the saved
    // call without moving/duplicating drawn rows or executing anything.
    for (const entry of this.contextEntries) {
      if (
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        calls.has(entry.message.toolCallId) &&
        !results.has(entry.message.toolCallId)
      ) {
        entries.push(entry);
      }
    }
    const page = renderHistoryPage(this.host, entries, this.render, this.scope);
    this.pageEntries.set(page, source);
    return page;
  }

  dispose(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.generation++;
    this.topPaging.dispose();
    this.host.chatContainer.removeChild(this.pages);
    this.host.documentContainer.removeChild(this.filler);
    this.pages.clear();
    this.pageEntries.clear();
  }
}

interface Owner {
  report: (error: unknown) => void;
  size: number;
  display?: (view: TranscriptView) => void;
}
type Controllers = Map<NativeHost, { owner: Owner; controller: HistoryController }>;

export function installHistoryAdapter(
  report: Owner["report"],
  size = PAGE_SIZE,
  display?: Owner["display"],
): { synchronize: () => void; reset: () => void; dispose: () => void } {
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new Error("History page size must be a positive integer.");
  }
  const owner: Owner = { report, size, display };
  const patch = installPatch<Owner, Controllers>({
    key: "rearview.patch.v2",
    name: "rearview's adapter",
    sites: [{ target: InteractiveMode.prototype, name: "renderSessionEntries" }],
    owner,
    build(originals, owners) {
      const original: RenderEntries = originals[0];
      const controllers: Controllers = new Map();
      const disabled = new WeakSet<NativeHost>();
      const wrapped: RenderEntries = function (entries, options) {
        const owner = [...owners].at(-1);
        if (!owner || disabled.has(this)) {
          return original.call(this, entries, options);
        }
        let selected = entries;
        let visible: typeof entries;
        let fallback: Error | undefined;
        const prompts: string[] = [];
        let current = controllers.get(this);
        try {
          if (!current) {
            if (
              !this.transcriptScrollView ||
              !(this.chatContainer instanceof Container) ||
              !(this.documentContainer instanceof Container) ||
              !(this.pendingTools instanceof Map) ||
              typeof this.ui?.requestRender !== "function" ||
              !Number.isFinite(this.ui?.terminal?.columns) ||
              typeof this.sessionManager?.buildContextEntries !== "function" ||
              typeof this.sessionManager?.getEntry !== "function" ||
              typeof this.sessionManager?.getSessionId !== "function" ||
              typeof this.sessionManager?.getCwd !== "function" ||
              typeof this.settingsManager?.getShowImages !== "function" ||
              typeof this.settingsManager?.getImageWidthCells !== "function" ||
              typeof this.getRegisteredToolDefinition !== "function" ||
              typeof this.getUserMessageText !== "function" ||
              typeof this.editor?.addToHistory !== "function"
            ) {
              throw new Error("Pi's transcript layout changed.");
            }
            current = {
              owner,
              controller: new HistoryController(
                this,
                original,
                owner.report,
                owner.size,
                owner.display,
              ),
            };
            controllers.set(this, current);
          }
          visible = current.controller.select(this.sessionManager.buildContextEntries());
          const ids = new Set(visible.map((entry) => entry.id));
          selected = entries.filter((entry) => ids.has(entry.id));
          current.controller.present(visible);
          // Keep native Up-arrow prompt history complete even when its old rows are
          // not constructed, reading messages as Pi does. Paging itself never adds prompts
          // to editor history.
          if (options?.populateHistory) {
            for (const entry of entries) {
              if (ids.has(entry.id)) {
                continue;
              }
              for (const message of sessionEntryToContextMessages(entry)) {
                const text = message.role === "user" ? this.getUserMessageText(message) : "";
                if (text) {
                  prompts.push(text);
                }
              }
            }
          }
        } catch (error) {
          // The native render adds every prompt.
          prompts.length = 0;
          selected = entries;
          visible = entries;
          current?.controller.dispose();
          controllers.delete(this);
          current = undefined;
          disabled.add(this);
          fallback = new Error(
            `Pi ${VERSION}: history paging disabled; using the native transcript. ${error instanceof Error ? error.message : String(error)} Run npm run verify in ~/.pi/agent/extensions.`,
          );
        }
        for (const text of prompts) {
          this.editor.addToHistory?.(text);
        }
        // Native errors must still propagate. Pages load only in fullscreen, so only there does
        // Pi build as if the history above were drawn.
        const lookup = (id: string) => this.sessionManager.getEntry(id);
        const below =
          Boolean(current) && this.ui.mode === "fullscreen" && drawnAbove(selected[0], lookup);
        try {
          belowHistory(this.chatContainer, below, () => original.call(this, selected, options));
        } finally {
          // After the native rows, so that the warning follows the transcript even when Pi
          // draws it after session_start, as at startup.
          if (fallback) {
            owner.report(fallback);
          }
        }
        try {
          current?.controller.refresh(visible);
        } catch (error) {
          owner.report(error);
        }
      };
      return { methods: [wrapped], state: controllers };
    },
  });
  const controllers = patch.record.state;
  let closed = false;
  const reset = () => {
    for (const [host, value] of controllers) {
      if (value.owner === owner) {
        value.controller.dispose();
        controllers.delete(host);
      }
    }
  };
  return {
    reset,
    synchronize() {
      if (closed) {
        return;
      }
      for (const value of controllers.values()) {
        if (value.owner === owner) {
          value.controller.synchronize();
        }
      }
    },
    dispose() {
      if (closed) {
        return;
      }
      closed = true;
      reset();
      patch.release();
    },
  };
}
