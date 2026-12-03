// Jobs: the background runs in progress in this Pi. A job is what the host holds of a run to
// follow it, send it messages, and stop it. When it ends, what it used goes into the session, and
// its answer to the outbox.
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatCost, formatDuration } from "../shared/format.ts";
import { Steady } from "../shared/steady.ts";
import { reasonOf, respond } from "./answer.ts";
import { type Delivery, emptyProgress, type Listed, live, summary } from "./details.ts";
import type { Outbox } from "./outbox.ts";
import {
  addUsage,
  Channel,
  emptyUsage,
  type Invocation,
  type Outcome,
  type Progress,
  type Request,
  run as runComrade,
} from "./run.ts";
import { alive, dropRuns, follow, launched, quietly, saveRun, updateRun } from "./runs.ts";
import type { Session } from "./session.ts";
import type { StatusComrade } from "./status.ts";
import type { Transcripts } from "./transcripts.ts";
import type { Ledger } from "./usage.ts";
import { activityText, nowDoing, type Running, taskLine } from "./view.ts";
import { clip, oneLine, summary as workSummary } from "./work.ts";

/** How many background comrades may run at once, to bound cost: a whole number of at least 1. */
export const MAX_BACKGROUND = "PI_COMRADE_MAX_BACKGROUND";
/** The limit when `MAX_BACKGROUND` is unset or invalid. */
const DEFAULT_LIMIT = 4;

/** How many background comrades may run at once, and why the value given was not used, if so. */
export function backgroundLimit(value = process.env[MAX_BACKGROUND]): {
  limit: number;
  invalid?: string;
} {
  const given = value?.trim();
  if (!given) {
    return { limit: DEFAULT_LIMIT };
  }
  const limit = /^\d+$/u.test(given) ? Number(given) : Number.NaN;
  if (Number.isSafeInteger(limit) && limit >= 1) {
    return { limit };
  }
  return {
    limit: DEFAULT_LIMIT,
    invalid: `${MAX_BACKGROUND} is "${value}", not a whole number of at least 1, so at most ${DEFAULT_LIMIT} background comrades run at once.`,
  };
}

/** Says that the limit's worth of background comrades run: "4 background comrades are". */
export const atLimit = (limit: number) =>
  limit === 1 ? "1 background comrade is" : `${limit} background comrades are`;

/**
 * Set, to any value, by a client of RPC mode that keeps Pi open while its background runs go on,
 * and reads how many go on from the comrade status (status.ts).
 */
export const HOLD = "PI_COMRADE_HOLD";

/** Whether this Pi's client keeps it open while its background runs go on. */
export const held = (mode: string) => mode === "rpc" && Boolean(process.env[HOLD]);

/**
 * Whether a background run can outlive the turn that starts it. Print and JSON modes exit when
 * the agent settles, before a later message could arrive. In RPC mode, `agent_settled` tells the
 * client that Pi does nothing more by itself, so only a client that holds Pi open waits for one.
 */
export function canRunInBackground(mode: string): boolean {
  return mode === "tui" || held(mode);
}
/**
 * How long leaving a session waits for its comrades to stop: past the SIGKILL that ends them and
 * the second their output is then read for, with time to spare.
 */
const STOP_MS = 8000;
/** How long jobs parked for a /reload wait for the reloaded extension before being stopped. */
const ADOPT_MS = 10_000;

/** A foreground comrade at work: what sends it a message, and what the status says of it. */
export interface ForegroundRun {
  channel: Channel;
  title?: string;
  /** Its task's first line. */
  task: string;
  request: Request;
  started: number;
  progress: Progress;
}

/** `provider/id`, with `:thinking` when set: the model a run asked for. */
export const modelOf = (request: Pick<Request, "provider" | "model" | "thinking">) =>
  request.thinking
    ? `${request.provider}/${request.model}:${request.thinking}`
    : `${request.provider}/${request.model}`;

/** A run's title, or its task's first line when it has none. */
const titleOf = (request: Request, task: string) =>
  request.face?.title ?? taskLine(task).slice(0, 60);

/** What a run is doing now, as the agent reads it. */
const doingNow = (request: Request, progress: Progress, started: number) =>
  activityText(live(request, progress, started)) ||
  workSummary(progress.work.tallies) ||
  "no calls yet";

export interface Job {
  id: number;
  /** The start row's tool call. Absent in resumed jobs and jobs adopted from older versions. */
  toolCallId?: string;
  /** The run its answer ends. Absent in jobs adopted from older versions. */
  run?: string;
  /** Steers sent to it. Absent in jobs adopted from older versions. */
  channel?: Channel;
  /** The id of the session it runs for. Absent in jobs from older versions until adopted. */
  sessionId?: string;
  task: string;
  request: Request;
  started: number;
  progress: Progress;
  controller: AbortController;
  stoppedBy?: "user" | "agent";
  /** Settles once the comrade has exited and its result has been handled. */
  done: Promise<void>;
  /** A resumed run: when the run it resumes started. */
  from?: number;
  /**
   * It ended without a Pi of its own, as a resumed run whose interrupted run's Pi answered: what
   * its outcome used, that run used, and that run is counted.
   */
  withoutPi?: boolean;
  outcome?: Outcome;
  /** Delivers the answer. Unset while the job waits across a /reload for the new extension. */
  owner?: (job: Job, outcome: Outcome) => void;
}

/**
 * What a job does before its comrade's Pi starts, in place of starting it at once. It calls
 * `launch` with the request to run once the run can start, or resolves with how the job ended
 * without a run. `signal` aborts when the job is stopped.
 */
export type FirstStep = (
  launch: (request: Request) => Promise<Outcome>,
  signal: AbortSignal,
) => Promise<Outcome>;

/**
 * Background comrades outlive /reload: the outgoing extension leaves its running jobs here,
 * keyed by session id, and the reloaded one adopts them. Bump the key if `Job` changes.
 */
const PARKED = Symbol.for("comrade.parked-jobs.v1");
/**
 * What the background runs this Pi process has hosted have used: those that ended, and those
 * still going, which outlive /reload. It never goes down. Bump the key if its shape changes.
 */
const HOSTED = Symbol.for("comrade.hosted-usage.v1");
const global = globalThis as {
  [PARKED]?: Map<string, Job[]>;
  [HOSTED]?: { ended: Usage; going: Set<Job> };
};
global[PARKED] ??= new Map();
const parked = global[PARKED];
global[HOSTED] ??= { ended: emptyUsage(), going: new Set() };
const hosted = global[HOSTED];

/** A job's run has ended: what it used moves to the runs that ended. */
const retire = (job: Job, usage: Usage) => {
  if (hosted.going.delete(job)) {
    addUsage(hosted.ended, usage);
  }
};

/** What every background run this Pi process has hosted has used, those going included. */
export function hostedUsage(): Usage {
  const total = structuredClone(hosted.ended);
  for (const job of hosted.going) {
    addUsage(total, job.progress.usage);
  }
  return total;
}

export interface BackgroundDeps {
  pi: ExtensionAPI;
  session: Session;
  /** The Pi to run, resolved again for each run. */
  resolve: () => Invocation;
  outbox: Outbox;
  transcripts: Transcripts;
  /** Records what each run used in the session. */
  ledger: Ledger;
  refreshWidget: () => void;
  /** A background run's Pi wrote a record: it is still at work. */
  heard: () => void;
  /** How many background comrades may run at once. */
  limit: number;
}

export type Background = ReturnType<typeof createBackground>;

export function createBackground(deps: BackgroundDeps) {
  const { session, outbox, transcripts, refreshWidget } = deps;
  /** By comrade: a comrade runs once at a time. */
  const jobs = new Map<number, Job>();

  /** The runs in progress, as a listing keeps them: each as its start row shows it now. */
  const listed = (): Listed[] =>
    [...jobs.values()].map((job) => ({
      // What it was doing too, for a listing that later says how its runs stood.
      details: {
        ...live(job.request, job.progress, job.started),
        id: job.id,
        task: job.task,
        background: true,
      },
      ...(job.run ? { run: job.run } : {}),
      ...(job.toolCallId ? { row: job.toolCallId } : {}),
    }));

  /** What the agent and `/comrades` read: a line per job, then their cost together. */
  const listing = () => {
    const lines = [...jobs.values()].map((job) =>
      [
        `#${job.id}`,
        titleOf(job.request, job.task),
        modelOf(job.request),
        // Counted from Pi's turn starts, as the row counts them.
        `turn ${job.progress.activity.turn ?? job.progress.turns + 1}`,
        doingNow(job.request, job.progress, job.started),
        formatCost(job.progress.usage.cost.total),
        formatDuration(Date.now() - job.started),
      ].join(" · "),
    );
    // A run's cost joins the session's totals only once it ends, so the listing adds up those
    // still running.
    if (lines.length > 1) {
      const total = [...jobs.values()].reduce((sum, job) => sum + job.progress.usage.cost.total, 0);
      lines.push(`${lines.length} running · ${formatCost(total)} so far`);
    }
    // Runs that have ended, whose answers the session does not hold yet. An agent told only of
    // runs in progress would take such an answer for lost, and ask for it again.
    for (const run of outbox.answered.values()) {
      lines.push(
        [
          `#${run.id}`,
          run.title.slice(0, 60),
          `${run.ended ?? "finished"}, its answer on its way as a [comrade #${run.id} …] message`,
          formatCost(run.cost),
          formatDuration(run.elapsedMs),
        ].join(" · "),
      );
    }
    return lines.join("\n");
  };

  /** What a codemode script reads of the jobs, in place of the listing. */
  const running = () =>
    [...jobs.values()].map((job) => ({
      number: job.id,
      title: titleOf(job.request, job.task),
      doing: doingNow(job.request, job.progress, job.started),
      cost: job.progress.usage.cost.total,
      seconds: Math.round((Date.now() - job.started) / 100) / 10,
    }));

  /** What a codemode script reads of the runs whose answers are on their way, as the listing. */
  const ended = () =>
    [...outbox.answered.values()].map((run) => ({
      number: run.id,
      title: run.title.slice(0, 60),
      ending: run.ended ?? "finished",
      cost: run.cost,
      seconds: Math.round(run.elapsedMs / 100) / 10,
    }));

  /**
   * What the status lists: the runs at work, foreground ones too, and those whose answer is on its
   * way, by number. A comrade's earlier run, answered, comes before its next.
   */
  const comrades = (foreground: ReadonlyMap<number, ForegroundRun>): StatusComrade[] => {
    const now = Date.now();
    const at = (
      id: number,
      request: Request,
      task: string,
      progress: Progress,
      started: number,
      background: boolean,
    ): StatusComrade => ({
      number: id,
      title: titleOf(request, task),
      doing: clip(oneLine(doingNow(request, progress, started)), 120),
      model: modelOf(request),
      seconds: Math.max(0, Math.floor((now - started) / 1000)),
      cost: progress.usage.cost.total,
      state: "running",
      background,
      // Its Pi's process, once started, until it exits, which it may do a moment before the run ends.
      ...(progress.pid !== undefined && alive(progress.pid) ? { pid: progress.pid } : {}),
    });
    const answered = [...outbox.answered.values()].map(
      (run): StatusComrade => ({
        number: run.id,
        title: run.title.slice(0, 60),
        doing: run.ended ?? "finished",
        model: run.model ?? "",
        seconds: Math.floor(run.elapsedMs / 1000),
        cost: run.cost,
        state: "answered",
        background: true,
      }),
    );
    const working = [
      ...[...jobs.values()].map((job) =>
        at(job.id, job.request, job.task, job.progress, job.started, true),
      ),
      ...[...foreground].map(([id, run]) =>
        at(id, run.request, run.task, run.progress, run.started, false),
      ),
    ];
    return [...answered, ...working].sort((a, b) => a.number - b.number);
  };

  /** What each job's widget line says it is doing, held steady as its row's line is. */
  const steady = new WeakMap<Job, Steady>();
  const doing = (job: Job) => {
    const line = steady.get(job) ?? new Steady();
    steady.set(job, line);
    return line.show(...nowDoing(live(job.request, job.progress, job.started)));
  };

  /** The widget's lines for the jobs at work, in comrade order. */
  const working = (): Running[] =>
    [...jobs.values()]
      .sort((a, b) => a.id - b.id)
      .map((job) => ({
        id: job.id,
        title: job.request.face?.title ?? taskLine(job.task),
        doing: doing(job),
        cost: job.progress.usage.cost.total,
        elapsedMs: Date.now() - job.started,
      }));

  /**
   * What a job's run used joins its session's totals, once, however it ended: answered, failed,
   * stopped, or interrupted as its session was left. A run that took over a call that stopped
   * waiting is counted whole, since that call's result carried none of it.
   */
  const spend = (job: Job, usage: Usage) => {
    if (job.withoutPi || job.sessionId !== session.id) {
      return;
    }
    // Jobs adopted from older versions name no run: each ends once, so any key of its own does.
    deps.ledger.record(job.id, job.run ?? `${job.id}@${job.started}`, usage, job.request);
  };

  /** A job's run has ended: what it used is counted, and its answer saved, then sent. */
  function finish(job: Job, outcome: Outcome) {
    // Left with its session, or ending only once another session has started: its answer is not
    // this one's. It stays in its run record, which its own session reads when it next starts.
    const away = !session.ui || job.sessionId !== session.id;
    if (jobs.get(job.id) === job) {
      jobs.delete(job.id);
    }
    spend(job, outcome.usage);
    const conversation = job.request.session;
    const run = job.run;
    // The agent's own comrades call reports the stop, and the session records it there.
    if (job.stoppedBy === "agent") {
      if (run) {
        quietly(() => dropRuns(conversation, new Set([run])));
      }
      return refreshWidget();
    }
    // Leaving the session interrupted it: the session resumes it from its run record when it
    // next starts.
    if (away && outcome.aborted && !job.stoppedBy && !outcome.timedOut) {
      return refreshWidget();
    }
    const base = {
      ...summary(job.request, outcome),
      stopReason: outcome.stopReason,
      exitCode: outcome.exitCode,
      ...(outcome.timedOut ? { timedOut: true } : {}),
      id: job.id,
      task: job.task,
      durationMs: Date.now() - job.started,
      // What it did is its conversation from then: from the run it resumes, if any.
      started: job.from ?? job.started,
      ended: Date.now(),
      ...(run ? { run } : {}),
      // A resumed run's answer names the start row that showed it.
      ...(job.toolCallId && job.toolCallId !== run ? { row: job.toolCallId } : {}),
    };
    // A resumed run's answer reads both runs from its conversation; memory holds only its own.
    if (run && job.from === undefined) {
      transcripts.track(run, outcome.messages, false);
    } else if (run) {
      transcripts.forget(run);
    }
    const reason = job.stoppedBy ? undefined : reasonOf(outcome, job.request);
    let delivery: Delivery;
    let body: string;
    let wake = true;
    if (job.stoppedBy === "user") {
      // The user stopped it: tell the agent without starting a turn.
      delivery = { ...base, status: "stopped" };
      body = "Stopped by the user.";
      wake = false;
    } else {
      const reply = respond(job.request, outcome, base, base.durationMs, job.id);
      delivery = {
        ...base,
        status: reply.isError ? "failed" : "finished",
        answer: reply.file,
        ...(reason ? { reason } : {}),
      };
      body = reply.text;
    }
    // Saved before it is sent: Pi holds a message that arrives while the agent works in memory
    // until its current calls end, so the session's next start delivers one Pi exits with first
    // from here.
    if (run) {
      const usage = job.withoutPi ? emptyUsage() : outcome.usage;
      quietly(() =>
        updateRun<Delivery>(conversation, run, {
          phase: "done",
          answer: { delivery, body },
          usage,
        }),
      );
    }
    if (away) {
      return refreshWidget();
    }
    if (run) {
      outbox.sent(run, conversation);
    }
    outbox.deliver(delivery, body, wake);
    // Until the session holds its answer, its line stays in the widget, saying so.
    if (run && job.stoppedBy !== "user") {
      outbox.answered.set(run, {
        id: job.id,
        title: job.request.face?.title ?? job.task,
        model: modelOf(job.request),
        doing: `${delivery.status} · answer queued`,
        cost: outcome.usage.cost.total,
        elapsedMs: base.durationMs,
        ended: delivery.status === "failed" ? "failed" : "finished",
      });
    }
    outbox.confirm();
    refreshWidget();
  }

  /** What a job's run comes to: its answer is delivered once it ends. */
  const ending = (job: Job, ran: Promise<Outcome>) =>
    ran
      .then((outcome) => {
        job.outcome = outcome;
        retire(job, outcome.usage);
        job.owner?.(job, outcome);
      })
      .catch((error: unknown) => {
        retire(job, job.progress.usage);
        spend(job, job.progress.usage);
        jobs.delete(job.id);
        refreshWidget();
        session.ui?.notify(
          `comrade #${job.id}: ${error instanceof Error ? error.message : error}`,
          "error",
        );
      });

  /**
   * Starts a background run. `task` is the task line it shows. With `first`, the job counts, holds
   * its slot, and takes steers from now on, and its comrade's Pi starts when `first` launches it.
   */
  function start(
    request: Request,
    id: number,
    run: string,
    toolCallId?: string,
    task?: string,
    first?: FirstStep,
  ): Job {
    const progress = emptyProgress();
    const started = Date.now();
    const job: Job = {
      id,
      toolCallId,
      run,
      channel: new Channel(),
      sessionId: session.id,
      task: task ?? taskLine(request.task),
      request,
      started,
      progress,
      controller: new AbortController(),
      done: Promise.resolve(),
      owner: finish,
    };
    jobs.set(job.id, job);
    hosted.going.add(job);
    refreshWidget();
    let ran = false;
    /** Starts its comrade's Pi. Its run record says what it sends, and that this Pi runs it. */
    const launch = (next: Request) => {
      ran = true;
      job.request = next;
      quietly(() => saveRun<Delivery>(next.session, launched(next, run, true, started)));
      const watch = follow(next.session, run);
      return runComrade(
        deps.resolve(),
        next,
        job.controller.signal,
        (update) => {
          watch(update);
          transcripts.track(run, update.messages, true);
          job.progress = update;
        },
        job.channel,
        deps.heard,
      );
    };
    if (!first) {
      job.done = ending(job, launch(request));
      return job;
    }
    // Its run record says that this Pi runs it from now on, so no other Pi takes it meanwhile.
    quietly(() => saveRun<Delivery>(request.session, launched(request, run, true, started)));
    job.done = ending(
      job,
      first(launch, job.controller.signal).finally(() => {
        // A job that ends without a Pi of its own takes no steer, so those held for that Pi are
        // refused. It used nothing here either, whatever its conversation shows it used before.
        job.channel?.close();
        if (!ran) {
          job.withoutPi = true;
          hosted.going.delete(job);
        }
      }),
    );
    return job;
  }

  /**
   * Takes over a foreground run that its call no longer waits for: from now on it is a job, run
   * `run` of its start row. Whoever follows its progress keeps `progress` current.
   */
  function takeOver(
    run: Pick<Job, "id" | "task" | "request" | "started" | "progress" | "controller"> & {
      run: string;
      channel: Channel;
      ran: Promise<Outcome>;
    },
  ): Job {
    const job: Job = {
      id: run.id,
      toolCallId: run.run,
      run: run.run,
      channel: run.channel,
      sessionId: session.id,
      task: run.task,
      request: run.request,
      started: run.started,
      progress: run.progress,
      controller: run.controller,
      done: Promise.resolve(),
      owner: finish,
    };
    jobs.set(job.id, job);
    hosted.going.add(job);
    // A background run: the session resumes it if Pi exits during it.
    quietly(() => updateRun(run.request.session, run.run, { background: true }));
    job.done = ending(job, run.ran);
    refreshWidget();
    return job;
  }

  /** Takes over the jobs a /reload of this session parked. They keep running meanwhile. */
  const adopt = (sessionId: string, reloaded: boolean): Job[] => {
    const adopted = reloaded ? (parked.get(sessionId) ?? []) : [];
    parked.delete(sessionId);
    for (const job of adopted) {
      jobs.set(job.id, job);
      // Counted from here, should the extension that started it not have counted it.
      if (!job.outcome) {
        hosted.going.add(job);
      }
      job.owner = finish;
      // Parked under this session's id, which a /reload keeps.
      job.sessionId ??= sessionId;
    }
    return adopted;
  };

  /** Leaves the jobs running across a /reload, for the reloaded extension to adopt. */
  const park = (sessionId: string) => {
    const left = [...jobs.values()];
    for (const job of left) {
      job.owner = undefined;
    }
    parked.set(sessionId, left);
    // If the reloaded extension never adopts them, for example because it failed to load,
    // stop them rather than let them run unseen.
    setTimeout(() => {
      if (parked.get(sessionId) !== left) {
        return;
      }
      parked.delete(sessionId);
      for (const job of left) {
        job.controller.abort();
      }
    }, ADOPT_MS).unref();
    jobs.clear();
  };

  /**
   * Stops every job as its session is left. Stopped, each comrade's Pi records the calls it cut
   * off. The session resumes them when it next starts, perhaps at once in this Pi, so the
   * old ones must be gone by then.
   */
  const stop = async () => {
    const stopping = [...jobs.values()];
    for (const job of stopping) {
      job.controller.abort();
    }
    jobs.clear();
    await Promise.race([
      Promise.all(stopping.map((job) => job.done)),
      new Promise((wake) => setTimeout(wake, STOP_MS).unref()),
    ]);
  };

  return {
    jobs,
    limit: deps.limit,
    listed,
    listing,
    running,
    ended,
    comrades,
    working,
    start,
    takeOver,
    finish,
    adopt,
    park,
    stop,
  };
}
