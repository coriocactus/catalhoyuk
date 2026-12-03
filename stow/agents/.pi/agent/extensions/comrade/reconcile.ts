// Reconciling: when a session starts, deciding what becomes of each background run on its branch
// that never answered. Pi exited, or left the session, while the run went on.
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatDuration } from "../shared/format.ts";
import { respond } from "./answer.ts";
import { atLimit, type Background, type FirstStep } from "./background.ts";
import { conversationCwd, saved } from "./conversation.ts";
import {
  backgroundStart,
  type Delivery,
  emptyProgress,
  record,
  savedFace,
  startIn,
  stoppedIn,
  summary,
} from "./details.ts";
import type { deliveries, Outbox } from "./outbox.ts";
import { within } from "./request.ts";
import { type Finished, finished, interruption, interruptionNote } from "./resume.ts";
import { emptyUsage, type Outcome, type Request } from "./run.ts";
import {
  alive,
  dropRuns,
  EXIT_WAIT_MS,
  elsewhere,
  exited,
  modified,
  outlived,
  quietly,
  type RunRecord,
  readRuns,
  saveRun,
  updateRun,
} from "./runs.ts";
import { billedIn, type Ledger } from "./usage.ts";

/** How recently a background run must have been interrupted for the session to resume it. */
const RESUME_WITHIN_MS = 24 * 60 * 60_000;
/** What a resumed comrade is asked, after the note on what was interrupted. */
const RESUME_TASK =
  "Resume your task from where you stopped, and end with your final answer as before.";

/** A background run on this branch that never answered: from its start row, or its resume. */
export interface Pending {
  /** Absent in rows saved by older versions. */
  run?: string;
  /** The start row's tool call, which shows the run, and any that resumes it, while it goes. */
  row?: string;
  task: string;
  /** Its row or message: the comrade's conversation and settings. */
  details: Partial<Delivery>;
}

/**
 * The background runs on this branch that never answered, by comrade. A comrade can run in the
 * background more than once, so each run is matched in order, and by its id where both have one.
 * A run's start is its call's row, its start entry, or both: a call from a script leaves no row.
 */
export function pendingRuns(branch: SessionEntry[]): Map<number, Pending> {
  const pending = new Map<number, Pending>();
  for (const entry of branch) {
    // Comrades the agent stopped send no message; their stop is the record.
    for (const id of stoppedIn(entry)) {
      pending.delete(id);
    }
    const details = record(entry);
    if (details?.id === undefined) {
      continue;
    }
    const id = details.id;
    if (entry.type !== "custom_message") {
      if (details.steered) {
        continue;
      }
      if (backgroundStart(details)) {
        const run = startIn(entry);
        pending.set(id, { run, row: run, task: details.task ?? "", details });
      }
      // A later run in the foreground continued its conversation.
      else {
        pending.delete(id);
      }
    } else if (details.status === "resumed") {
      pending.set(id, { run: details.run, row: details.row, task: details.task ?? "", details });
    } else if (!details.run || details.run === pending.get(id)?.run) {
      pending.delete(id);
    }
  }
  return pending;
}

/** How a run ended that its comrade's Pi did not report: without one, or as its conversation shows. */
const ended = (how: Partial<Outcome>): Outcome => ({
  ...emptyProgress(),
  stderr: "",
  exitCode: null,
  aborted: false,
  timedOut: false,
  ...how,
});

/** A run as its conversation shows it finished, with its answer. */
const answered = (done: Finished): Outcome =>
  ended({
    turns: done.turns,
    calls: done.calls,
    usage: done.usage,
    text: done.text,
    ...(done.model ? { model: done.model } : {}),
    stopReason: done.stopReason,
    exitCode: 0,
  });

export function createReconciler(
  pi: ExtensionAPI,
  background: Background,
  outbox: Outbox,
  ledger: Ledger,
) {
  /**
   * Sends a saved answer again, once what its run used is counted: the Pi that saved it may have
   * exited before it could count it. A run counted already is not counted again.
   */
  const resend = (id: number, session: string, saved: RunRecord<Delivery>) => {
    const delivery = saved.answer?.delivery;
    if (delivery) {
      ledger.record(id, saved.run, saved.usage ?? delivery.usage, billedIn(delivery));
    }
    outbox.resend(session, saved, false);
  };

  const lost = (id: number, pending: Pending, why?: string) => {
    const session = pending.details.session;
    const continuable = Boolean(session && pending.details.requested && saved(session));
    const again = continuable ? ` Its conversation is saved: continue it with to: ${id}.` : "";
    // What its row says, in a line.
    const reason = why
      ? `Not resumed: ${why}.${continuable ? ` Continue it with to: ${id}.` : ""}`
      : continuable
        ? `It could not be resumed here. Continue it with to: ${id}.`
        : "Pi exited while it ran, so its answer will not arrive.";
    outbox.deliver(
      {
        model: "",
        thinking: "",
        tools: [],
        turns: 0,
        calls: 0,
        usage: emptyUsage(),
        ...savedFace(pending.details),
        id,
        task: pending.task,
        status: "lost",
        reason,
        ...(pending.run ? { run: pending.run } : {}),
        // A resumed run's start row, which this message tells how it went.
        ...(pending.row && pending.row !== pending.run ? { row: pending.row } : {}),
      },
      why
        ? `Pi exited or switched sessions while this comrade ran, and it was not resumed: ${why}.${again}`
        : continuable
          ? `Pi exited or switched sessions while this comrade ran, and it could not be resumed here.${again}`
          : "Pi exited or switched sessions while this comrade ran, so its answer will not arrive.",
      false,
    );
    const run = pending.run;
    if (session && run) {
      // What it used before it was interrupted is counted before its run record goes.
      const interrupted = readRuns(session).filter((saved) => saved.run === run);
      ledger.recover(id, session, interrupted, billedIn(pending.details));
      quietly(() => dropRuns(session, new Set([run])));
    }
  };

  /** What a background run's row or message says it ran with, and what its run record adds. */
  const requestOf = (
    details: Partial<Delivery>,
    record: RunRecord | undefined,
    ctx: ExtensionContext,
    task: string,
    files: string[],
    running = true,
  ): Request | string => {
    const { session, requested } = details;
    if (!session || !requested) {
      return "it ran before comrades kept their conversations";
    }
    // Pi runs a saved conversation in the directory its file names, whatever directory it starts
    // in, so trust is decided for that one. Its row keeps a directory only when not the caller's.
    const named = (saved(session) ? conversationCwd(session) : undefined) ?? details.cwd ?? ctx.cwd;
    // The caller's own directory keeps the caller's name for it, so the row says nothing of it.
    const cwd = within(named, ctx.cwd) && within(ctx.cwd, named) ? ctx.cwd : named;
    // Only a run that runs again needs them: an answer is delivered without either.
    if (running) {
      if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
        return `its directory ${cwd} is gone`;
      }
      const gone = files.find((file) => !statSync(file, { throwIfNoEntry: false })?.isFile());
      if (gone) {
        return `its attached file ${gone} is gone`;
      }
    }
    return {
      task,
      provider: requested.provider,
      model: requested.model,
      thinking: details.thinking || ctx.thinkingLevel || pi.getThinkingLevel(),
      // The tools it was given when it started: resuming it finishes that same run.
      tools: details.tools ?? [],
      files,
      ...(record?.output ? { output: record.output } : {}),
      ...(record?.timeoutMs === undefined ? {} : { timeoutMs: record.timeoutMs }),
      session,
      ...(saved(session) ? { followUp: true } : {}),
      resumed: true,
      face: savedFace(details),
      cwd,
      origin: ctx.cwd,
      trusted: ctx.isProjectTrusted() && within(cwd, ctx.cwd),
    };
  };

  /** Delivers the answer a run's conversation shows it gave, which never came back. */
  const answerFrom = (
    id: number,
    pending: Pending,
    record: RunRecord<Delivery>,
    done: Finished,
    ctx: ExtensionContext,
  ): string | undefined => {
    const request = requestOf(pending.details, record, ctx, record.task, record.files, false);
    if (typeof request === "string") {
      return request;
    }
    const outcome = answered(done);
    const base = {
      ...summary({ ...request, resumed: false }, outcome),
      stopReason: done.stopReason,
      exitCode: 0,
      id,
      task: pending.task,
      // Until its last message, or with none known, until its run record last changed.
      durationMs: Math.max(0, (done.ended ?? record.at) - record.started),
      run: record.run,
      ...(pending.row && pending.row !== record.run ? { row: pending.row } : {}),
      // What it did, from its conversation: from the run it resumes, if it resumes one.
      started: pending.details.from ?? record.started,
      ...(done.ended ? { ended: done.ended } : {}),
    };
    const reply = respond(request, outcome, base, base.durationMs, id);
    const delivery: Delivery = {
      ...base,
      status: reply.isError ? "failed" : "finished",
      answer: reply.file,
    };
    const answer = {
      ...record,
      phase: "done" as const,
      answer: { delivery, body: reply.text },
      usage: done.usage,
    };
    quietly(() => saveRun<Delivery>(request.session, answer));
    resend(id, request.session, { ...answer, at: Date.now() });
  };

  /**
   * Resumes a background run that Pi exited during, in its conversation, with what it ran
   * with. One whose task never reached the comrade is sent it again. One interrupted mid-run is
   * told so, and which of its calls may or may not have taken effect. Returns why it could not.
   *
   * `interrupted`: the comrade's runs that never ended, which this one carries through. The Pi
   * of one may still run, as it does for a moment after its host crashes. The job starts all the
   * same, so it counts, holds its slot, and takes steers, and its first step is to wait for that
   * Pi to exit: two Pis never work in one conversation.
   */
  const resume = (
    id: number,
    pending: Pending,
    saved: RunRecord<Delivery> | undefined,
    ctx: ExtensionContext,
    interrupted: RunRecord<Delivery>[],
  ): string | undefined => {
    const session = pending.details.session;
    const leaving = interrupted.filter(outlived);
    const again = saved?.phase === "starting";
    /** What a comrade interrupted mid-run reads, as its conversation shows that run now. */
    const note = () => {
      const cut = session ? interruption(session) : undefined;
      // With no run record, only its conversation could say where it stopped.
      return saved || cut
        ? `${interruptionNote(cut, "the Pi that started you exited")}\n\n${RESUME_TASK}`
        : undefined;
    };
    // A Pi records the calls it interrupted as it stops, so the note is built once it has exited.
    const task = again ? saved.task : leaving.length ? RESUME_TASK : note();
    if (task === undefined) {
      return "Comrade could not tell where it stopped";
    }
    const request = requestOf(pending.details, saved, ctx, task, again ? saved.files : []);
    if (typeof request === "string") {
      return request;
    }
    const run = randomUUID();
    // The run it resumes started first: its answer shows what both did.
    const from = pending.details.from ?? saved?.started ?? pending.details.started;
    const wait: FirstStep = async (launch, signal) => {
      const pids = leaving.flatMap((record) => record.child ?? []);
      if (!(await exited(pids, signal))) {
        // Stopped, or its session ended, which leaves it for that session's next start.
        return signal.aborted
          ? ended({ aborted: true })
          : ended({
              errorMessage: `Not resumed: the Pi of its interrupted run (process ${pids.find(alive) ?? pids[0]}) was still running after ${EXIT_WAIT_MS / 1000} seconds. Continue it with to: ${id} once that process has exited.`,
            });
      }
      // What they used, up to their end, is counted before their run records go.
      ledger.recover(id, request.session, leaving, request);
      quietly(() => dropRuns(request.session, new Set(leaving.map((record) => record.run))));
      if (again) {
        return launch(request);
      }
      // That Pi may have answered before it exited: the answer is in its conversation.
      const done = from === undefined ? undefined : finished(request.session, from);
      if (done) {
        return answered(done);
      }
      const noted = note();
      return noted === undefined
        ? ended({ errorMessage: "Not resumed: Comrade could not tell where it stopped." })
        : launch({ ...request, task: noted });
    };
    // The runs it carries through end here, what they used counted first. One whose Pi still runs
    // ends once that Pi has exited: until then its run record tells every Pi that the comrade's
    // conversation is in use.
    const over = interrupted.filter((record) => !leaving.includes(record));
    ledger.recover(id, request.session, over, request);
    const job = background.start(
      request,
      id,
      run,
      pending.row,
      pending.task,
      leaving.length ? wait : undefined,
    );
    if (from !== undefined) {
      job.from = from;
    }
    if (over.length) {
      quietly(() => dropRuns(request.session, new Set(over.map((record) => record.run))));
    }
    // While it waits, its run record stands for a run whose task reached the comrade: a session
    // that starts meanwhile builds the note itself, once it has waited in turn.
    if (leaving.length && !again) {
      quietly(() => updateRun(request.session, run, { phase: "asked" }));
    }
    outbox.deliver(
      {
        ...summary(request, emptyProgress()),
        id,
        task: pending.task,
        status: "resumed",
        run,
        ...(pending.row ? { row: pending.row } : {}),
        ...(from === undefined ? {} : { from }),
      },
      `Pi exited while this comrade ran, so it resumes from where it stopped. Its answer will arrive as another [comrade #${id} …] message.`,
      false,
    );
  };

  /**
   * A background run on this branch that never answered, at the session's start: delivered if it
   * had answered, left alone if another Pi runs it, resumed if it was interrupted in the last day,
   * and reported otherwise.
   */
  const reconcile = (
    id: number,
    pending: Pending,
    ctx: ExtensionContext,
    delivered: ReturnType<typeof deliveries>,
    detached: boolean,
  ) => {
    if (background.jobs.has(id)) {
      return;
    }
    const session = pending.details.session;
    const run = pending.run;
    const records = session ? readRuns<Delivery>(session) : [];
    const saved = run ? records.find((item) => item.run === run) : undefined;
    // Answered, but the session never held the answer: it is saved.
    if (session && saved?.answer) {
      return resend(id, session, saved);
    }
    // Answered on another branch: the same answer, here too.
    const there = run ? delivered.get(run) : undefined;
    if (there) {
      return outbox.redeliver(there);
    }
    // Another Pi runs it now, or a run that resumed it, as a fork's Pi does under a run of its
    // own, and its answer goes to that Pi's session.
    const busy = records.find(elsewhere);
    if (busy) {
      return ctx.ui.notify(
        `Comrade #${id} is still running in another Pi (process ${busy.owner}).`,
        "info",
      );
    }
    // Print and JSON modes end with the turn: it is left for a session that can wait for it.
    if (!detached) {
      return;
    }
    // One that ran before comrades kept conversations, or whose Pi never started, cannot.
    if (!session || !pending.details.requested || (!saved && !modified(session))) {
      return lost(id, pending);
    }
    // Its conversation shows it answered: the answer is there.
    const done = saved?.phase === "asked" ? finished(session, saved.started) : undefined;
    if (saved && done) {
      const why = answerFrom(id, pending, saved, done, ctx);
      return why ? lost(id, pending, why) : undefined;
    }
    // Interrupted long ago, resuming it could act on files changed since.
    const cutAt = Math.max(saved?.at ?? 0, modified(session));
    if (Date.now() - cutAt > RESUME_WITHIN_MS) {
      return lost(id, pending, `it stopped ${formatDuration(Date.now() - cutAt)} ago`);
    }
    // At the limit, it waits for the session's next start.
    if (background.jobs.size >= background.limit) {
      return ctx.ui.notify(
        `Comrade #${id} was not resumed: ${atLimit(background.limit)} running.`,
        "warning",
      );
    }
    const interrupted = records.filter((item) => item.phase !== "done");
    const why = resume(id, pending, saved, ctx, interrupted);
    if (why) {
      lost(id, pending, why);
    }
  };

  return { reconcile };
}
