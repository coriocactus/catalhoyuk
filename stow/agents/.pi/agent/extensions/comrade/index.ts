// Comrade: a tool that hands a task to a fresh Pi process and returns its answer. This file
// wires the parts together and listens to Pi's session events. The parts:
//
//   tool.ts         the comrade tool: its parameters, what running it does
//   rows.ts         what each of a comrade's rows shows, listings too; view.ts is how a row looks
//   background.ts   jobs: the background runs in progress in this Pi
//   status.ts       the comrade status, which a client that holds Pi open reads
//   outbox.ts       delivering a background run's answer into the session, at least once
//   usage.ts        what each background run used, in the session's totals once
//   reconcile.ts    at session start, what becomes of background runs that never answered
//   transcripts.ts  what each run did, for its row
//   widget.ts       the lines above the editor
//   run.ts          one run of a comrade's Pi; runs.ts and resume.ts are what is saved of it
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { drawingFailed } from "../shared/guard.ts";
import { Spinner } from "../shared/spinner.ts";
import {
  type Background,
  backgroundLimit,
  canRunInBackground,
  createBackground,
  type ForegroundRun,
  held,
  hostedUsage,
} from "./background.ts";
import { createNumbers } from "./conversation.ts";
import {
  type Delivery,
  LISTING,
  type Listing,
  MESSAGE,
  notRunning,
  record,
  STOP_ENTRY,
  type Stop,
} from "./details.ts";
import { createOutbox, deliveries } from "./outbox.ts";
import { currentPi, hostOf, watchHost } from "./pi.ts";
import { createReconciler, pendingRuns } from "./reconcile.ts";
import { createRows, type Rows } from "./rows.ts";
import { type Invocation, NESTED } from "./run.ts";
import { dropRuns, elsewhere, outlived, quietly, readRuns } from "./runs.ts";
import type { Session } from "./session.ts";
import { createStatus } from "./status.ts";
import { registerComrade } from "./tool.ts";
import { createTranscripts } from "./transcripts.ts";
import { createLedger } from "./usage.ts";
import { createWidget } from "./widget.ts";

export type { Delivery, Details } from "./details.ts";
export { currentPi, watchHost } from "./pi.ts";

/** `invocation` may be a function, to resolve it again for each run. */
export function register(pi: ExtensionAPI, invocation: Invocation | (() => Invocation)): void {
  const resolve = () => (typeof invocation === "function" ? invocation() : invocation);
  const session: Session = { terminal: false, home: process.cwd() };
  // Foreground comrades running now, and what sends them a message.
  const foreground = new Map<number, ForegroundRun>();
  // Foreground comrades whose call has returned: their rows stop spinning even if Pi never
  // draws them again.
  const returned = new Set<string>();
  const numbers = createNumbers();
  const transcripts = createTranscripts(pi);
  const ledger = createLedger(pi);
  // Read once: an invalid value is told at the first session's start.
  const cap = backgroundLimit();
  let invalid = cap.invalid;
  // The parts below name each other, so the two that are named first are reached through these.
  const outbox = createOutbox(pi, session, {
    redrawStartRows: (id) => rows.redrawStartRows(id),
    refreshWidget: () => refresh(),
    // An answer for the agent ends any foreground wait, which would otherwise hold it back.
    sent: () => comrade.arrived(),
  });
  const background = createBackground({
    pi,
    session,
    resolve,
    outbox,
    transcripts,
    ledger,
    refreshWidget: () => refresh(),
    heard: () => status.heard(),
    limit: cap.limit,
  });
  const { jobs } = background;
  // Never a UI message in the middle of a drawing. The session may have ended by then.
  const failed = drawingFailed((message) =>
    queueMicrotask(() => {
      try {
        session.ui?.notify(`Comrade: ${message}`, "warning");
      } catch {}
    }),
  );
  const widget = createWidget(
    session,
    () => [...background.working(), ...outbox.answered.values()],
    failed,
  );
  // A run leaves the count once the session holds its answer, as it leaves the widget.
  const status = createStatus(
    () => jobs.size + outbox.answered.size,
    hostedUsage,
    () => background.comrades(foreground),
  );
  /** The background runs, or the answers on their way, have changed. */
  const refresh = () => {
    widget.refresh();
    status.update();
  };
  // Rows still at work spin: see shared/spinner.ts. A row that stopped is redrawn once more, at
  // rest, and the timer stops when none is left.
  let outputPad = 1;
  const rows = createRows({
    session,
    background,
    foreground,
    returned,
    transcripts,
    // A background run can go on for hours after Pi has stopped: its rows rest while Pi is idle.
    spinner: new Spinner<string>(
      () => true,
      () => session.working?.() !== true,
    ),
    requestRender: () => widget.requestRender(),
    failed,
    outputPad: () => {
      try {
        outputPad = pi.getSettings().outputPad === 0 ? 0 : 1;
      } catch {
        // The session ended and Pi marked its runtime stale: rows still on screen keep the last.
      }
      return outputPad;
    },
  });
  const reconciler = createReconciler(pi, background, outbox, ledger);

  pi.on("session_start", (event, ctx) => {
    session.ui = ctx.ui;
    session.id = ctx.sessionManager.getSessionId();
    session.entries = () => ctx.sessionManager.getEntries();
    // Until the session has ended and its runs have stopped, runs are counted in it.
    ledger.open(session.entries);
    session.branch = () => ctx.sessionManager.getBranch();
    // A context gone stale, as after /resume or /reload, throws: Pi no longer works in it.
    session.working = () => {
      try {
        return ctx.isIdle?.() === false;
      } catch {
        return false;
      }
    };
    session.terminal = ctx.mode === "tui";
    session.home = ctx.cwd;
    if (invalid) {
      ctx.ui.notify(invalid, "warning");
      invalid = undefined;
    }
    if (held(ctx.mode)) {
      status.open(ctx.ui);
    }
    transcripts.started();
    rows.started();
    // Comrades started before a /reload keep running; take them over.
    const adopted = background.adopt(session.id, event?.reason === "reload");
    // Number comrades past every one this session has seen, on any branch.
    const all = ctx.sessionManager.getEntries();
    const seen = all.flatMap((entry) => record(entry)?.id ?? []);
    numbers.past([...seen, ...jobs.keys()]);
    // Run records done with: runs whose answer the session holds, and foreground runs no Pi runs.
    // One whose comrade's Pi still runs stays until that Pi has exited: it tells every Pi that the
    // comrade's conversation is in use.
    const delivered = deliveries(all);
    for (const conversation of new Set(all.flatMap((entry) => record(entry)?.session ?? []))) {
      const stale = readRuns(conversation).filter(
        (saved) =>
          delivered.has(saved.run) || (!saved.background && !elsewhere(saved) && !outlived(saved)),
      );
      if (stale.length) {
        quietly(() => dropRuns(conversation, new Set(stale.map((saved) => saved.run))));
      }
    }
    const detached = canRunInBackground(ctx.mode);
    // Each is settled before this returns: a resumed run counts, and the idle session holds its
    // message, ahead of anything the user or a client then sends.
    for (const [id, pending] of pendingRuns(ctx.sessionManager.getBranch())) {
      try {
        reconciler.reconcile(id, pending, ctx, delivered, detached);
      } catch (error) {
        ctx.ui.notify(`comrade #${id}: ${error instanceof Error ? error.message : error}`, "error");
      }
    }
    outbox.confirm();
    // Deliver what finished while the extension was reloading.
    for (const job of adopted) {
      if (job.outcome) {
        background.finish(job, job.outcome);
      }
    }
    refresh();
    // Pi drew the transcript before this ran, when start rows could not look their runs up.
    rows.redrawStartRows();
  });

  // An answer that started a turn is in the session as soon as Pi has taken it, and a stop the
  // agent made with the comrades tool once its result is: either tells a start row how its run went.
  pi.on("message_end", (event) => {
    const message = event?.message as
      | { role?: string; customType?: string; toolName?: string; details?: { stopped?: number[] } }
      | undefined;
    if (message?.role === "custom" && message.customType === MESSAGE) {
      setTimeout(outbox.confirm, 0).unref();
    }
    if (message?.role === "toolResult" && message.toolName === "comrades") {
      setTimeout(() => {
        for (const id of message.details?.stopped ?? []) {
          rows.redrawStartRows(id);
        }
      }, 0).unref();
    }
  });

  pi.on("agent_settled", (_event, ctx) => outbox.settled(ctx));

  pi.on("session_shutdown", async (event) => {
    outbox.close();
    widget.close();
    session.entries = undefined;
    session.branch = undefined;
    session.working = undefined;
    rows.ended();
    transcripts.ended();
    session.ui = undefined;
    if (event?.reason === "reload" && session.id !== undefined) {
      // The reloaded extension counts the runs it adopts.
      ledger.close();
      status.close(false);
      return background.park(session.id);
    }
    // The runs it stops are counted as they stop, before Pi lets the session go.
    await background.stop();
    ledger.close();
    status.close(true);
  });

  pi.registerCommand("comrades", {
    description:
      "Show background comrades at the end of the thread, or stop them with /comrades stop <n|all>",
    getArgumentCompletions: (prefix) => {
      const items = ["stop all", ...[...background.jobs.keys()].map((id) => `stop ${id}`)]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const [verb, target] = args.trim().split(/\s+/u).filter(Boolean);
      if (verb === "stop") {
        const ids =
          target === "all" ? [...background.jobs.keys()] : [Number(target?.replace(/^#/u, ""))];
        const stopping = ids.flatMap((id) => background.jobs.get(id) ?? []);
        if (!stopping.length) {
          const named = target && target !== "all" ? target.replace(/^#/u, "") : undefined;
          ctx.ui.notify(named ? notRunning([named]) : "No background comrades running.", "warning");
          return;
        }
        for (const job of stopping) {
          job.stoppedBy = "user";
          job.controller.abort();
        }
        ctx.ui.notify(`Stopping comrade ${stopping.map((job) => `#${job.id}`).join(", ")}`, "info");
        return;
      }
      if (verb) {
        ctx.ui.notify("Usage: /comrades [stop <n|all>]", "warning");
        return;
      }
      if (!jobs.size) {
        ctx.ui.notify("No background comrades running.", "info");
        return;
      }
      if (!session.terminal) {
        ctx.ui.notify(background.listing(), "info");
        return;
      }
      // In the terminal, their rows at the end of the thread, updated while they run. The entry is
      // the transcript's alone: Pi never sends a custom entry to the model. A listing that is
      // already the last thing in the thread shows them as it would.
      if (!rows.listingLast()) {
        pi.appendEntry<Listing>(LISTING, rows.listing(background.listed()));
      }
    },
  });

  pi.registerMessageRenderer<Delivery>(MESSAGE, rows.renderMessage);
  pi.registerEntryRenderer(LISTING, rows.renderListing);
  const comrade = registerComrade({
    pi,
    resolve,
    background,
    foreground,
    returned,
    numbers,
    transcripts,
    rows,
    status,
    ledger,
  });
  registerList(pi, background, rows);
}

/**
 * What a codemode script's comrades call resolves to: the runs in progress and those whose answers
 * are on their way, or a stop.
 */
const listValue = Type.Union([
  Type.Object({
    running: Type.Array(
      Type.Object({
        number: Type.Integer(),
        title: Type.String(),
        doing: Type.String(),
        cost: Type.Number({ description: "So far, in US dollars" }),
        seconds: Type.Number({ description: "How long it has run" }),
      }),
    ),
    ended: Type.Array(
      Type.Object({
        number: Type.Integer(),
        title: Type.String(),
        ending: Type.Unsafe<"finished" | "failed">({
          type: "string",
          enum: ["finished", "failed"],
        }),
        cost: Type.Number({ description: "In US dollars" }),
        seconds: Type.Number({ description: "How long it ran" }),
      }),
      { description: "Runs that have ended, whose answers are on their way as messages" },
    ),
  }),
  Type.Object({
    stopped: Type.Array(Type.Integer()),
    missing: Type.Array(Type.Integer(), { description: "Numbers no running comrade had" }),
  }),
]);
type ListValue = Static<typeof listValue>;

/**
 * The agent's view of its background comrades: list them, or stop some. It reads text; its row
 * shows the runs as their start rows do, from the details, which the model never reads.
 */
function registerList(pi: ExtensionAPI, background: Background, rows: Rows) {
  const { jobs } = background;
  pi.registerTool({
    name: "comrades",
    label: "Comrades",
    description:
      "List your running background comrades, or stop some of them. Without stop, it lists each " +
      "comrade's number, progress, cost so far, and task, and those that have ended whose " +
      "answers are on their way. With stop, it stops those comrades and waits for them to exit. " +
      "No message arrives for a comrade you stopped. There is no need to check on comrades: each " +
      "answer arrives by itself, between your tool calls while you work, or in a new turn if you " +
      "have finished. List them only to decide something now.",
    promptSnippet: "List or stop your background comrades",
    parameters: Type.Object({
      stop: Type.Optional(
        Type.Array(Type.Integer({ minimum: 1 }), {
          description: "Numbers of the background comrades to stop, for example [3].",
        }),
      ),
    }),
    outputSchema: listValue,
    // It reaches only this Pi's own runs, and a comrade it stops keeps its conversation.
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    renderShell: "self",
    renderCall: rows.renderListCall,
    renderResult: rows.renderListResult,

    async execute(_toolCallId, params) {
      const ids = [...new Set(params.stop ?? [])];
      if (!ids.length) {
        const value: ListValue = { running: background.running(), ended: background.ended() };
        return {
          content: [
            { type: "text", text: background.listing() || "No background comrades are running." },
          ],
          details: rows.listing(background.listed()),
          structuredContent: value,
        };
      }
      // As they stood before they stopped: their rows say how they ended.
      const listed = background.listed().filter((item) => ids.includes(item.details.id));
      const stopping = ids.flatMap((id) => jobs.get(id) ?? []);
      for (const job of stopping) {
        job.stoppedBy = "agent";
        job.controller.abort();
      }
      // No message arrives for them, so the session records the stop, or its next start would
      // resume them. The call's row would record it too, but a call from a script leaves none.
      if (stopping.length) {
        const stop: Stop = { stopped: stopping.map((job) => job.id) };
        quietly(() => pi.appendEntry<Stop>(STOP_ENTRY, stop));
      }
      await Promise.all(stopping.map((job) => job.done));
      const missing = ids.filter((id) => !stopping.some((job) => job.id === id));
      const value: ListValue = { stopped: stopping.map((job) => job.id), missing };
      const report = [
        stopping.length ? `Stopped comrade ${stopping.map((job) => `#${job.id}`).join(", ")}.` : "",
        missing.length ? notRunning(missing) : "",
      ];
      return {
        content: [{ type: "text", text: report.filter(Boolean).join(" ") }],
        details: { stopped: stopping.map((job) => job.id), listed, missing },
        structuredContent: value,
        isError: stopping.length === 0,
      };
    },
  });
}
export default function (pi: ExtensionAPI) {
  // A PI_COMRADE whose host is not running came from something a comrade left running, such as
  // a tmux server: this Pi is an ordinary one.
  const host = hostOf(process.env[NESTED]);
  // A comrade offers no comrade of its own, and stops once its host is gone. It watches from
  // its session's start, not as the extension loads: Pi can load extensions and start no session.
  if (host !== undefined) {
    let unwatch = () => {};
    pi.on("session_start", () => {
      unwatch();
      unwatch = watchHost(host);
    });
    pi.on("session_shutdown", () => unwatch());
    return;
  }
  register(pi, () => currentPi());
}
