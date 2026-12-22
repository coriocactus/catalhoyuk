import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Component, ScrollView } from "@earendil-works/pi-tui";
import type { TranscriptView } from "../../shared/transcript.ts";
import { fake, fakePi } from "../../test/fake-pi.ts";
import { core, load, loadFuture, tui } from "../../test/pi.ts";
import { assistant, nativeRenderEntries, text, tick, transcript } from "../../test/transcript.ts";

const { HistoryCursor, historyBoundary } = await load<typeof import("../model.ts")>(
  "../model.ts",
  import.meta.url,
);
const { attachTopPaging } = await load<typeof import("../scroll.ts")>(
  "../scroll.ts",
  import.meta.url,
);
const { captureViewportAnchor } = await load<typeof import("../anchors.ts")>(
  "../anchors.ts",
  import.meta.url,
);
const { installHistoryAdapter } = await load<typeof import("../native.ts")>(
  "../native.ts",
  import.meta.url,
);
const { default: installHistory } = await load<typeof import("../index.ts")>(
  "../index.ts",
  import.meta.url,
);

const PATCH = Symbol.for("rearview.patch.v2");
const patch = () =>
  (core.InteractiveMode.prototype as unknown as { [PATCH]?: { owners: Set<unknown> } })[PATCH];
const renderedEntries = () =>
  (core.InteractiveMode.prototype as unknown as { renderSessionEntries: unknown })
    .renderSessionEntries;
const page = (lines: number, fill = "older"): Component => ({
  render: () => new Array(lines).fill(fill),
  invalidate() {},
});
const messageText = (entry: SessionEntry | undefined) => {
  assert(entry?.type === "message" && entry.message.role === "assistant");
  const part = entry.message.content[0];
  assert(part?.type === "text");
  return part.text;
};
const count = (value: string, pattern: RegExp) => value.match(pattern)?.length ?? 0;

test("ancestor pages are demand-driven, bounded, chronological, and transactional", () => {
  const f = transcript(1000);
  const entries = f.sm.buildContextEntries();
  let reads = 0;
  const cursor = new HistoryCursor(
    historyBoundary(entries),
    (id) => {
      reads++;
      return f.sm.getEntry(id);
    },
    new Set(entries.map((e) => e.id)),
  );
  const before = JSON.stringify(f.sm.getEntries());
  assert.equal(reads, 0);
  const first = cursor.prepare(10);
  assert(first);
  assert.equal(reads, 10);
  assert.equal(messageText(first.entries[0]), "OLD_990");
  assert.equal(messageText(first.entries.at(-1)), "OLD_999");
  assert.equal(cursor.prepare(10)?.from, first.from, "failed rendering can retry the same page");
  cursor.commit(first);
  const next = cursor.prepare(10);
  assert.equal(messageText(next?.entries.at(-1)), "OLD_989");
  assert.throws(() => cursor.commit(first), /Stale/u);
  assert.equal(JSON.stringify(f.sm.getEntries()), before);
  assert.equal(historyBoundary([]), null);
  assert.equal(historyBoundary([entries[0]]), entries[0].parentId);
});

test("tool calls are not split from their results, and corrupt parent chains fail visibly", () => {
  const sm = core.SessionManager.inMemory(process.cwd());
  sm.appendMessage(
    assistant("", [
      { type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "b", name: "read", arguments: { path: "b" } },
    ]),
  );
  for (const id of ["a", "b"]) {
    sm.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: id }],
      isError: false,
      timestamp: 1,
    });
  }
  const cursor = new HistoryCursor(sm.getLeafId(), (id) => sm.getEntry(id), new Set());
  const batch = cursor.prepare(1);
  assert(batch);
  assert.equal(batch.entries.length, 3);
  cursor.commit(batch);
  assert.equal(cursor.prepare(1), undefined);
  assert.throws(
    () => new HistoryCursor("missing", () => undefined, new Set()).prepare(),
    /Missing/u,
  );
  const cycle = { id: "cycle", parentId: "cycle", type: "model_change" } as SessionEntry;
  assert.throws(() => new HistoryCursor("cycle", () => cycle, new Set()).prepare(), /Cycle/u);
});

test("top-scroll hooks ignore paints, preserve anchors across resize/appends, and restore methods", () => {
  const scroll = new tui.ScrollView(new tui.Container(), { follow: "end" });
  scroll.updateLayout(100, 20, () => {});
  const original = scroll.scrollBy;
  let loads = 0;
  let width = 100;
  let active = true;
  const hook = attachTopPaging(scroll, {
    active: () => active,
    width: () => width,
    load: () => loads++,
    settled() {},
    end() {},
  });
  scroll.updateLayout(100, 20, () => {});
  assert.equal(loads, 0);
  scroll.scrollToStart();
  assert.equal(loads, 1);
  hook.anchor({ render: () => new Array(width < 100 ? 12 : 6).fill("older"), invalidate() {} });
  scroll.updateLayout(300, 20, () => {}); // Tail grew too, but only the prepend counts.
  assert.equal(scroll.scrollTop, 6);
  width = 80;
  scroll.updateLayout(350, 20, () => {});
  assert.equal(scroll.scrollTop, 12);
  assert.equal(loads, 1);
  scroll.scrollToEnd();
  scroll.updateLayout(350, 20, () => {});
  assert.equal(scroll.scrollTop, 330);
  active = false;
  scroll.scrollToStart();
  assert.equal(loads, 1);
  hook.dispose();
  assert.equal(scroll.scrollBy, original);
  assert(!Object.hasOwn(scroll, "scrollBy"));
});

test("viewport anchors skip Pi's header, measure chat-relative, and survive chat rebuilds", () => {
  let headerLines = 3;
  let chat = [page(2, "a"), page(4, "b")];
  const header = { render: () => new Array(headerLines).fill("header"), invalidate() {} };
  const components = () => [header, ...chat];
  const anchorable = (component: Component) => component !== header;
  // The top line is inside the header: anchor the first chat row, not the header.
  const measure = captureViewportAnchor(components, anchorable, 1, 100);
  assert(measure);
  const [a, b] = chat;
  chat = [page(5, "older"), a, b];
  assert.equal(measure(100), 5, "the prepended rows push the anchor down");
  headerLines = 1; // Pi rewrapped its header at the new width; chat offsets are unchanged.
  assert.equal(measure(80), 5);
  chat = [page(5, "older"), page(2, "rebuilt a"), page(4, "rebuilt b")];
  assert.equal(measure(100), 5, "a rebuilt chat keeps the last measured offset");
  const inside = captureViewportAnchor(components, anchorable, 7, 100);
  assert(inside);
  chat = [page(3, "newest"), ...chat];
  assert.equal(inside(100), 3, "a line inside a component keeps its offset");
  assert.equal(
    captureViewportAnchor(() => [header], anchorable, 0, 100),
    undefined,
  );
});

test("scroll input between prepend construction and layout is rebased, ordered and coalesced", () => {
  const cases: [string, (scroll: ScrollView) => void, number][] = [
    ["wheel", (s) => assert.equal(s.scrollBy(-1), 0), 29],
    [
      "several wheels",
      (s) => {
        s.scrollBy(-1);
        s.scrollBy(-2);
        s.scrollBy(1);
      },
      28,
    ],
    [
      "clamp each move",
      (s) => {
        s.scrollBy(-100);
        s.scrollBy(2);
      },
      2,
    ],
    ["page up", (s) => s.scrollBy(-20), 10],
    ["page down", (s) => s.scrollBy(20), 50],
    [
      "absolute old-layout position",
      (s) => {
        s.scrollTo(10);
        s.scrollBy(-2);
      },
      38,
    ],
    [
      "coalesced Home",
      (s) => {
        s.scrollToStart();
        s.scrollToStart();
      },
      30,
    ],
    ["explicit End", (s) => s.scrollToEnd(), 110],
  ];
  for (const [name, inputs, expected] of cases) {
    const scroll = new tui.ScrollView(new tui.Container(), { follow: "end" });
    scroll.updateLayout(100, 20, () => {});
    let loads = 0;
    let settled = 0;
    const hook = attachTopPaging(scroll, {
      active: () => true,
      width: () => 100,
      load: () => loads++,
      settled: () => settled++,
      end() {},
    });
    try {
      scroll.scrollToStart();
      hook.anchor(page(30));
      inputs(scroll);
      scroll.updateLayout(130, 20, () => {});
      assert.equal(scroll.scrollTop, expected, name);
      scroll.updateLayout(130, 20, () => {});
      assert.equal(scroll.scrollTop, expected, `${name}: no duplicate compensation`);
      assert.equal(settled, 1);
      assert.equal(loads, 1, `${name}: no second page during the first prepend`);
    } finally {
      hook.dispose();
    }
  }
  const scroll = new tui.ScrollView(new tui.Container(), { follow: "end" });
  scroll.updateLayout(100, 20, () => {});
  let width = 100;
  const hook = attachTopPaging(scroll, {
    active: () => true,
    width: () => width,
    load() {},
    settled() {},
    end() {},
  });
  try {
    scroll.scrollToStart();
    hook.anchor({
      render: () => new Array(width === 100 ? 30 : 44).fill("older"),
      invalidate() {},
    });
    scroll.scrollBy(-1);
    width = 80;
    scroll.updateLayout(900, 20, () => {}); // Resize AND streaming tail growth.
    assert.equal(scroll.scrollTop, 43);
    hook.anchor(page(30, "cancelled"));
    scroll.scrollBy(-1);
    hook.reset();
    scroll.updateLayout(900, 20, () => {});
    assert.equal(scroll.scrollTop, 43, "reset cancels deferred input as well as the anchor");
  } finally {
    hook.dispose();
  }
});

test("an incompatible history API falls back to the full native transcript with one warning", () => {
  const f = transcript(0);
  const notices: string[] = [];
  f.host.sessionManager = core.SessionManager.inMemory(process.cwd());
  for (let i = 0; i < 70; i++) {
    f.host.sessionManager.appendMessage(assistant(`FALLBACK_${i}`));
  }
  const entries = f.host.sessionManager.buildContextEntries();
  const before = JSON.stringify(entries);
  (f.scroll as { getContentWidth?: unknown }).getContentWidth = undefined;
  const adapter = installHistoryAdapter((error) => notices.push((error as Error).message), 5);
  try {
    for (let i = 0; i < 2; i++) {
      f.chat.clear();
      f.host.renderSessionEntries(entries);
      assert.equal(count(text(f.chat), /FALLBACK_/gu), 70);
    }
    assert.equal(notices.length, 1);
    assert.match(
      notices[0],
      /history paging disabled; using the native transcript.*scroll API changed/u,
    );
    assert.equal(JSON.stringify(f.host.sessionManager.buildContextEntries()), before);
    assert(!Object.hasOwn(f.scroll, "scrollBy"), "failed capability checks leave no partial hooks");
  } finally {
    adapter.dispose();
  }
});

test("a future Pi version still installs the adapter: capability checks, not a version allowlist", async () => {
  const history = await loadFuture<typeof import("../native.ts")>("../native.ts", import.meta.url);
  const adapter = history.installHistoryAdapter((error) => assert.fail(String(error)));
  assert.equal(patch()?.owners.size, 1);
  adapter.dispose();
  assert.equal(patch(), undefined);
  assert.equal(renderedEntries(), nativeRenderEntries);
});

test("every outgoing history runtime releases its owner, pending input and scroll hooks", async () => {
  for (const reason of ["new", "new", "resume", "fork", "reload", "quit"]) {
    const pi = fakePi();
    installHistory(pi.api);
    const f = transcript(70);
    const originalScroll = f.scroll.scrollBy;
    let onInput: ((data: string) => unknown) | undefined;
    let unsubscribed = 0;
    const ctx = fake<ExtensionContext>({
      mode: "tui",
      ui: {
        notify: (message) => assert.fail(message),
        onTerminalInput(handler) {
          onInput = handler;
          return () => unsubscribed++;
        },
      },
    });
    try {
      // Reconstruction happens BEFORE the new runtime's session_start.
      assert.equal(patch()?.owners.size, 1);
      f.host.renderSessionEntries(f.sm.buildContextEntries());
      f.layout();
      pi.emit("session_start", {}, ctx);
      f.scroll.scrollToStart();
      onInput?.("");
      pi.emit("session_shutdown", { reason });
      pi.emit("session_shutdown", { reason }); // Idempotent disposal.
      assert.equal(patch(), undefined);
      assert.equal(renderedEntries(), nativeRenderEntries);
      assert.equal(f.scroll.scrollBy, originalScroll);
      assert.equal(unsubscribed, 1);
      await tick();
      assert(!text(f.document).includes("OLD_"), "shutdown cancels queued page construction");
    } finally {
      pi.emit("session_shutdown", { reason: "quit" });
    }
  }
  // No replacement factory (extension disabled): nothing remains patched.
  const disabled = transcript();
  disabled.host.renderSessionEntries(disabled.sm.buildContextEntries());
  assert.equal(patch(), undefined);
});

test("native adapter loads one page per trip to top, retains anchors and leaves context untouched", async () => {
  const errors: unknown[] = [];
  const adapter = installHistoryAdapter((error) => errors.push(error), 10);
  const f = transcript(35);
  const leaf = f.sm.getLeafId();
  assert(leaf);
  f.sm.branch(f.sm.getEntries()[10].id);
  f.sm.appendMessage(assistant("OFF_BRANCH_MESSAGE"));
  f.sm.branch(leaf);
  try {
    f.host.renderSessionEntries(f.sm.buildContextEntries());
    f.layout();
    const context = JSON.stringify(f.sm.buildSessionContext());
    const branch = f.sm.getLeafId();
    const session = JSON.stringify(f.sm.getEntries());
    const pending = f.host.pendingTools;
    assert(!text(f.document).includes("OLD_"));
    const initialAnchor =
      f.document
        .render(100)
        .map(tui.stripTerminalSequences)
        .findIndex((line) => line.includes("CURRENT_ANCHOR")) - f.scroll.scrollTop;
    // Duplicate wheel/Home signals before the paint must not fetch a second page.
    f.scroll.scrollToStart();
    f.layout(); // An unrelated paint must not release the in-flight load guard.
    f.scroll.scrollToStart();
    await tick();
    f.scroll.scrollBy(-1); // Page exists, but its prepend has not been laid out yet.
    f.layout();
    const lines = f.document.render(100).map(tui.stripTerminalSequences);
    assert.equal(lines.filter((line) => line.includes("OLD_")).length, 10);
    assert(lines.some((line) => line.includes("OLD_025")));
    const anchor = lines.findIndex((line) => line.includes("CURRENT_ANCHOR")) - f.scroll.scrollTop;
    assert.equal(
      anchor,
      initialAnchor + 1,
      "short transcripts preserve the anchor plus the intervening one-row scroll",
    );
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert.equal(count(text(f.document), /OLD_/gu), 20);
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert.equal(count(text(f.document), /OLD_/gu), 35);
    assert(!text(f.document).includes("OFF_BRANCH_MESSAGE"), "follow ancestors, not JSONL order");
    const exhausted = text(f.document);
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert.equal(text(f.document), exhausted);
    assert.equal(JSON.stringify(f.sm.buildSessionContext()), context);
    assert.equal(JSON.stringify(f.sm.getEntries()), session);
    assert.equal(f.sm.getLeafId(), branch);
    assert.equal(f.host.pendingTools, pending);
    assert.equal(f.historyAdds, 0);
    assert.deepEqual(errors, []);
  } finally {
    adapter.dispose();
  }
  assert.equal(renderedEntries(), nativeRenderEntries);
  assert(!text(f.document).includes("OLD_"));
});

test("shutdown/branch changes cancel work; compaction retains already loaded history", async () => {
  const adapter = installHistoryAdapter((error) => {
    throw error;
  }, 5);
  const f = transcript(20);
  f.host.renderSessionEntries(f.sm.buildContextEntries());
  f.layout();
  f.scroll.scrollToStart();
  adapter.dispose();
  await tick();
  f.layout();
  assert(!text(f.document).includes("OLD_"));
  const next = installHistoryAdapter((error) => {
    throw error;
  }, 5);
  try {
    f.chat.clear();
    f.host.renderSessionEntries(f.sm.buildContextEntries());
    f.layout();
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert(text(f.document).includes("OLD_"));
    const kept = f.sm.appendMessage(assistant("NEW_CONTEXT"));
    f.sm.appendCompaction("NEW_CHECKPOINT", kept, 20_000);
    f.chat.clear();
    f.host.renderSessionEntries(f.sm.buildContextEntries());
    f.layout();
    assert.equal(count(text(f.document), /OLD_/gu), 5, "compaction retains the loaded page");
    assert(
      text(f.document).includes("CURRENT_ANCHOR"),
      "evicted displayed messages remain accessible",
    );
    assert(text(f.document).includes("NEW_CONTEXT"));
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert.equal(count(text(f.document), /OLD_/gu), 10, "older cursor survives compaction");
    next.reset();
    f.chat.clear();
    f.host.renderSessionEntries(f.sm.buildContextEntries());
    f.layout();
    assert(!text(f.document).includes("OLD_"), "branch navigation starts a new view");
  } finally {
    next.dispose();
  }
});

test("uncompacted sessions start bounded without clipping prompt history or growing live messages", async () => {
  const f = transcript(0);
  const sm = core.SessionManager.inMemory(process.cwd());
  const errors: unknown[] = [];
  const presented: TranscriptView[] = [];
  f.host.sessionManager = sm;
  for (let i = 0; i < 40; i++) {
    sm.appendMessage({ role: "user", content: `PROMPT_${i}`, timestamp: 1 });
    sm.appendMessage(assistant(`REPLY_${i}`));
  }
  const adapter = installHistoryAdapter(
    (error) => errors.push(error),
    10,
    (view) => presented.push(view),
  );
  try {
    const before = JSON.stringify(sm.buildSessionContext());
    f.host.renderSessionEntries(sm.buildContextEntries(), { populateHistory: true });
    f.layout();
    assert.equal(count(text(f.document), /REPLY_/gu), 5);
    assert(!text(f.document).includes("REPLY_34"));
    assert.equal(f.historyAdds, 40, "all original prompt history is retained");
    assert.equal(presented.at(-1)?.entries.length, 10);
    f.scroll.scrollToStart();
    await tick();
    f.layout();
    assert.equal(count(text(f.document), /REPLY_/gu), 10);
    assert.equal(f.historyAdds, 40, "paging does not duplicate input history");
    assert.equal(JSON.stringify(sm.buildSessionContext()), before);
    for (let i = 40; i < 44; i++) {
      sm.appendMessage(assistant(`REPLY_${i}`));
    }
    f.chat.clear();
    f.host.renderSessionEntries(sm.buildContextEntries());
    f.layout();
    assert.equal(
      count(text(f.document), /REPLY_/gu),
      14,
      "rebuilds retain loaded pages and new live messages",
    );
    assert.deepEqual(errors, []);
  } finally {
    adapter.dispose();
  }
});

test("a transcript paged in full draws Pi's own lines, with every blank line above a prompt", async () => {
  const sm = core.SessionManager.inMemory(process.cwd());
  // A session starts with settings and the system prompt, which draw nothing.
  sm.appendModelChange("openai", "fixture");
  sm.appendThinkingLevelChange("high");
  sm.appendMessage({ role: "system", content: "SYSTEM", timestamp: 1 });
  for (let i = 0; i < 6; i++) {
    sm.appendMessage({ role: "user", content: `PROMPT_${i}`, timestamp: 1 });
    sm.appendMessage(assistant(`REPLY_${i}`));
    // A system prompt that changed between turns sits between a reply and the next prompt.
    if (i % 2) {
      sm.appendMessage({ role: "system", content: "", sections: { rules: "RULES" }, timestamp: 1 });
    }
  }
  const native = transcript(0);
  native.host.sessionManager = sm;
  native.host.renderSessionEntries(sm.buildContextEntries());
  // Every page size puts a page boundary somewhere else, including right above a prompt.
  for (let size = 1; size <= 6; size++) {
    const f = transcript(0);
    const adapter = installHistoryAdapter((error) => {
      throw error;
    }, size);
    f.host.sessionManager = sm;
    try {
      f.host.renderSessionEntries(sm.buildContextEntries());
      // One trip to the top per page, though a page of settings draws nothing.
      for (const _ of sm.getEntries()) {
        f.layout();
        f.scroll.scrollToStart();
        await tick();
      }
      assert.equal(text(f.chat), text(native.chat), `page size ${size}`);
    } finally {
      adapter.dispose();
    }
  }
});

test("a compacted transcript paged in full draws its summary above the entries it kept", async () => {
  const sm = core.SessionManager.inMemory(process.cwd());
  const turn = (name: string) => {
    const id = sm.appendMessage({ role: "user", content: `${name}_PROMPT`, timestamp: 1 });
    sm.appendMessage(assistant(`${name}_REPLY`));
    return id;
  };
  for (let i = 0; i < 3; i++) {
    turn(`SUMMARIZED_${i}`);
  }
  const kept = turn("KEPT_0");
  for (let i = 1; i < 4; i++) {
    turn(`KEPT_${i}`);
  }
  sm.appendCompaction("CHECKPOINT", kept, 1000);
  for (let i = 0; i < 2; i++) {
    turn(`AFTER_${i}`);
  }
  const context = sm.buildContextEntries();
  const [checkpoint] = context;
  assert(checkpoint?.type === "compaction");
  // Pi draws the summary above the first entry the compaction kept. Paged in full, the summarized
  // entries come above it.
  const order = sm.getBranch().filter((entry) => entry !== checkpoint);
  order.splice(
    order.findIndex((entry) => entry.id === kept),
    0,
    checkpoint,
  );
  const drawn = (entries: SessionEntry[]) => {
    const native = transcript(0);
    native.host.sessionManager = sm;
    native.host.renderSessionEntries(entries);
    return text(native.chat);
  };
  const full = drawn(order);
  const own = drawn(context);
  assert(full.endsWith(own), "Pi's own rows end the transcript");
  for (let size = 1; size <= order.length; size++) {
    const f = transcript(0);
    const views: TranscriptView[] = [];
    const adapter = installHistoryAdapter(
      (error) => {
        throw error;
      },
      size,
      (view) => views.push(view),
    );
    f.host.sessionManager = sm;
    try {
      f.host.renderSessionEntries(context);
      // Unpaged, the transcript starts with the summary when it reaches the first kept entry, as
      // Pi's own does.
      if (size >= context.length - 1) {
        assert.equal(text(f.chat), own, `page size ${size}`);
      } else {
        assert(!text(f.chat).includes("Compacted from"), `page size ${size}`);
      }
      for (let trip = 0; trip < sm.getEntries().length; trip++) {
        f.layout();
        f.scroll.scrollToStart();
        await tick();
        // A rebuild while paging keeps the summary for the page that draws it.
        if (trip === 1) {
          f.chat.clear();
          f.host.renderSessionEntries(sm.buildContextEntries());
        }
      }
      assert.equal(text(f.chat), full, `page size ${size}`);
      // What mirage reads matches what is drawn: pages, oldest first, then the latest entries.
      const pages = views.filter((view) => view.prepend).reverse();
      const latest = views.filter((view) => !view.prepend).at(-1);
      assert.deepEqual(
        [...pages.flatMap((view) => view.entries), ...(latest?.entries ?? [])].map(({ id }) => id),
        order.map(({ id }) => id),
        `page size ${size}`,
      );
    } finally {
      adapter.dispose();
    }
  }
});

test("a compaction since the transcript was built stays drawn through a rebuild", () => {
  const f = transcript(0);
  const sm = core.SessionManager.inMemory(process.cwd());
  const adapter = installHistoryAdapter((error) => {
    throw error;
  }, 4);
  f.host.sessionManager = sm;
  for (let i = 0; i < 12; i++) {
    sm.appendMessage(assistant(`REPLY_${i}`));
  }
  try {
    f.host.renderSessionEntries(sm.buildContextEntries());
    // The compaction keeps more than the transcript draws: its first kept entry is in history.
    sm.appendCompaction("CHECKPOINT", sm.getEntries()[4].id, 1000);
    f.chat.clear();
    f.host.renderSessionEntries(sm.buildContextEntries());
    assert.equal(count(text(f.chat), /Compacted from/gu), 1);
    assert.equal(count(text(f.chat), /REPLY_/gu), 4);
  } finally {
    adapter.dispose();
  }
});

test("a compaction that evicts the latest entries leaves the earlier summary to its page", async () => {
  const f = transcript(0);
  const sm = core.SessionManager.inMemory(process.cwd());
  const adapter = installHistoryAdapter((error) => {
    throw error;
  }, 3);
  f.host.sessionManager = sm;
  for (let i = 0; i < 2; i++) {
    sm.appendMessage(assistant(`SUMMARIZED_${i}`));
  }
  const kept = sm.appendMessage(assistant("KEPT_0"));
  for (let i = 1; i < 6; i++) {
    sm.appendMessage(assistant(`KEPT_${i}`));
  }
  sm.appendCompaction("FIRST", kept, 1000);
  const labels = () =>
    text(f.chat)
      .split("\n")
      .map((line) => line.trim().replace(/^Compacted from.*/u, "SUMMARY"))
      .filter((line) => /^(?:SUMMARIZED|KEPT|LATER)_\d$|^SUMMARY$/u.test(line));
  try {
    f.host.renderSessionEntries(sm.buildContextEntries());
    assert.deepEqual(labels(), ["KEPT_3", "KEPT_4", "KEPT_5"]);
    // A second compaction keeps only what follows: Pi draws again what it kept, then its summary.
    const later = sm.appendMessage(assistant("LATER_0"));
    sm.appendCompaction("SECOND", later, 1000);
    f.chat.clear();
    f.host.renderSessionEntries(sm.buildContextEntries().slice(1));
    for (const _ of sm.getEntries()) {
      f.layout();
      f.scroll.scrollToStart();
      await tick();
    }
    assert.deepEqual(labels(), [
      "SUMMARIZED_0",
      "SUMMARIZED_1",
      "SUMMARY",
      ...Array.from({ length: 6 }, (_, i) => `KEPT_${i}`),
      "LATER_0",
    ]);
  } finally {
    adapter.dispose();
  }
});

test("Pi's notice of a live compaction sits below the older pages, above what it kept", async () => {
  const f = transcript(0);
  const sm = core.SessionManager.inMemory(process.cwd());
  const adapter = installHistoryAdapter((error) => {
    throw error;
  }, 4);
  f.host.sessionManager = sm;
  for (let i = 0; i < 8; i++) {
    sm.appendMessage(assistant(`OLD_${i}`));
  }
  const kept = sm.appendMessage(assistant("KEPT_0"));
  sm.appendMessage(assistant("KEPT_1"));
  const labels = () =>
    text(f.chat)
      .split("\n")
      .map((line) => line.trim().replace("[earlier messages compacted]", "NOTICE"))
      .filter((line) => /^(?:OLD|KEPT)_\d$|^NOTICE$/u.test(line));
  try {
    f.host.renderSessionEntries(sm.buildContextEntries());
    assert.deepEqual(labels(), ["OLD_6", "OLD_7", "KEPT_0", "KEPT_1"]);
    sm.appendCompaction("SUMMARY", kept, 1000);
    f.chat.clear();
    f.host.renderKeptEntriesBelowNotice(sm.buildContextEntries().slice(1), 1000);
    assert.deepEqual(labels(), ["OLD_6", "OLD_7", "NOTICE", "KEPT_0", "KEPT_1"]);
    for (const _ of sm.getEntries()) {
      f.layout();
      f.scroll.scrollToStart();
      await tick();
    }
    assert.deepEqual(labels(), [
      ...Array.from({ length: 8 }, (_, i) => `OLD_${i}`),
      "NOTICE",
      "KEPT_0",
      "KEPT_1",
    ]);
  } finally {
    adapter.dispose();
  }
});
