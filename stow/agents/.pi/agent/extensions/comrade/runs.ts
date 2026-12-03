// What the caller knows of each comrade run, saved beside the comrade's conversation as it goes
// (`comrade-3.jsonl` keeps `comrade-3.runs.json`). It says which Pi runs it, so no other Pi
// resumes it meanwhile; whether its task has reached the comrade, so one that never did is
// sent again rather than told to resume; what it sends, to send it again; and, once it ends,
// its answer and what it used, until the caller's session holds the answer. Pi holds a message
// that arrives during a turn in memory until the turn ends, so an answer Pi exits with first is
// delivered from here.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Usage } from "@earendil-works/pi-ai";
import type { Progress, Request } from "./run.ts";

export interface RunRecord<D = unknown> {
  /** The run: its start row's tool call id, or a resumed run's own. */
  run: string;
  /** A background run, which the session resumes if Pi exits during it. */
  background: boolean;
  /** The Pi running it. */
  owner: number;
  /** The comrade's own Pi, once started. */
  child?: number;
  /** When this run started. */
  started: number;
  /** When this run record last changed: when the run was interrupted, if it was. */
  at: number;
  /** `starting`: its task may not have reached the comrade. `asked`: Pi saved it. `done`: ended. */
  phase: "starting" | "asked" | "done";
  /** What it sends, to send again if it never reached the comrade. */
  task: string;
  files: string[];
  output?: string;
  timeoutMs?: number;
  /** Once done, a background run's answer for the caller's session. */
  answer?: { delivery: D; body: string };
  /**
   * Once done, what a background run used of its own, which the caller's session counts once.
   * Absent in records saved before it was kept, whose answer's delivery says it.
   */
  usage?: Usage;
}

/** Saves a run record. One that cannot be saved costs only reconciling the run later, never the run. */
export function quietly(save: () => void): void {
  try {
    save();
  } catch {
    // The run goes on without it.
  }
}

/** A run record as it starts, run by this Pi. */
export const launched = (request: Request, run: string, background: boolean, started: number) => ({
  run,
  background,
  owner: process.pid,
  started,
  phase: "starting" as const,
  task: request.task,
  files: request.files,
  ...(request.output ? { output: request.output } : {}),
  ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
});

/** Saves what a run's progress shows of it: its comrade's Pi, and its task reaching it. */
export const follow = (session: string, run: string) => {
  let child: number | undefined;
  let asked = false;
  return (progress: Progress) => {
    if (progress.pid !== undefined && progress.pid !== child) {
      child = progress.pid;
      quietly(() => updateRun(session, run, { child }));
    }
    if (progress.asked && !asked) {
      asked = true;
      quietly(() => updateRun(session, run, { phase: "asked" }));
    }
  };
};

/** `comrade-3.jsonl` keeps its runs in `comrade-3.runs.json`. */
export const runsFile = (session: string) => `${session.replace(/\.jsonl$/u, "")}.runs.json`;

const PHASES: readonly unknown[] = ["starting", "asked", "done"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const optional = (value: unknown, type: "string" | "number") =>
  value === undefined || typeof value === type;

/** Whether a run record has every field that is read from it, each of the type it is read as. */
const isRunRecord = (value: unknown): value is RunRecord =>
  isObject(value) &&
  typeof value.run === "string" &&
  typeof value.background === "boolean" &&
  typeof value.owner === "number" &&
  optional(value.child, "number") &&
  typeof value.started === "number" &&
  typeof value.at === "number" &&
  PHASES.includes(value.phase) &&
  typeof value.task === "string" &&
  Array.isArray(value.files) &&
  value.files.every((file) => typeof file === "string") &&
  optional(value.output, "string") &&
  optional(value.timeoutMs, "number") &&
  (value.answer === undefined ||
    (isObject(value.answer) &&
      isObject(value.answer.delivery) &&
      typeof value.answer.body === "string")) &&
  (value.usage === undefined || isObject(value.usage));

/** The comrade's runs. A missing or damaged file holds none, and a damaged run record is skipped. */
export function readRuns<D>(session: string): RunRecord<D>[] {
  try {
    const runs = JSON.parse(readFileSync(runsFile(session), "utf8"));
    return Array.isArray(runs) ? (runs.filter(isRunRecord) as RunRecord<D>[]) : [];
  } catch {
    return [];
  }
}

/** Replaces the file whole, so a reader never sees half of it. With no runs left, no file. */
function writeRuns<D>(session: string, runs: RunRecord<D>[]): void {
  const file = runsFile(session);
  if (!runs.length) {
    rmSync(file, { force: true });
    return;
  }
  const partial = `${file}.${process.pid}.tmp`;
  writeFileSync(partial, JSON.stringify(runs), { mode: 0o600 });
  renameSync(partial, file);
}

/** Saves a run record, replacing any of the same run, stamped with the time. */
export function saveRun<D>(session: string, record: Omit<RunRecord<D>, "at">): void {
  const runs = readRuns<D>(session).filter((saved) => saved.run !== record.run);
  writeRuns(session, [...runs, { ...record, at: Date.now() }]);
}

/** Changes a saved run record, stamped with the time. A run with none stays without. */
export function updateRun<D>(session: string, run: string, change: Partial<RunRecord<D>>): void {
  const runs = readRuns<D>(session);
  const index = runs.findIndex((record) => record.run === run);
  if (index < 0) {
    return;
  }
  runs[index] = { ...runs[index], ...change, run, at: Date.now() };
  writeRuns(session, runs);
}

/** Drops the run records of these runs. */
export function dropRuns(session: string, runs: ReadonlySet<string>): void {
  const all = readRuns(session);
  const left = all.filter((record) => !runs.has(record.run));
  if (left.length !== all.length) {
    writeRuns(session, left);
  }
}

/** Whether process `pid` exists. EPERM: it does, but is not ours to signal. */
export function alive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether another Pi runs it now: its host is alive and not this Pi, and its comrade's Pi,
 * once started, is alive too, so a process id reused since does not hold it forever.
 */
export const elsewhere = (record: RunRecord) =>
  record.phase !== "done" &&
  record.owner !== process.pid &&
  alive(record.owner) &&
  (record.child === undefined || alive(record.child));

/**
 * Whether its comrade's Pi still runs though no live Pi hosts it: its host has exited, or it is
 * this Pi, which no longer follows it. Such a comrade is shutting down, as one does once it
 * notices its host is gone, or one that a session left did not stop in time.
 */
export const outlived = (record: RunRecord) =>
  record.phase !== "done" &&
  (record.owner === process.pid || !alive(record.owner)) &&
  alive(record.child);

/** How often a process that is waited for is looked at. */
const EXIT_CHECK_MS = 100;
/**
 * How long a process is waited for at most: past a comrade's two seconds to notice that its host
 * is gone, and the time it may take to shut down.
 */
export const EXIT_WAIT_MS = 15_000;

/**
 * Waits for these processes to exit. True once none of them exists. False when one still does
 * after EXIT_WAIT_MS, or once `signal` aborts. None is ever signalled: its id may have been
 * reused since.
 */
export function exited(pids: readonly number[], signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waited = 0;
    const settle = (gone: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve(gone);
    };
    const stop = () => settle(false);
    const check = () => {
      if (!pids.some(alive)) {
        return settle(true);
      }
      if (waited >= EXIT_WAIT_MS) {
        return settle(false);
      }
      waited += EXIT_CHECK_MS;
      timer = setTimeout(check, EXIT_CHECK_MS);
      // Never hold Pi open on exit just to finish the wait.
      timer.unref();
    };
    if (signal.aborted) {
      return resolve(false);
    }
    signal.addEventListener("abort", stop, { once: true });
    check();
  });
}

/** When the conversation was last written, or never. */
export function modified(file: string): number {
  return statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}
