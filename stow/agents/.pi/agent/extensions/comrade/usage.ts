// What comrade runs cost the caller's session. Each background run's tokens and cost go into the
// session once, as a usage entry that Pi's footer, /session, and session stats count, keyed by the
// run in its note. A foreground run needs none: Pi counts the usage its call's result carries.
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { spent } from "./resume.ts";
import { emptyUsage, type Request } from "./run.ts";
import { quietly, type RunRecord } from "./runs.ts";

/** The kind of the usage entries Comrade adds. */
export const KIND = "comrade";

/** The model a run's usage is put under, as Pi's `/session` lists usage by model. */
export type Billed = Pick<Request, "provider" | "model">;

/** The note of run `run` of comrade #id: it names the comrade, and holds the run's key. */
export const noteOf = (id: number, run: string) => `comrade #${id} · run ${run}`;

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Usage with every count a number, from what may be read back from a file: a part missing or of
 * another type counts 0. Pi adds each count to its totals as it is.
 */
export function cleanUsage(saved: unknown): Usage {
  const usage = emptyUsage();
  if (typeof saved !== "object" || saved === null) {
    return usage;
  }
  const parts = saved as Record<string, unknown>;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
    usage[key] = count(parts[key]);
  }
  const cost = (typeof parts.cost === "object" && parts.cost !== null ? parts.cost : {}) as Record<
    string,
    unknown
  >;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
    usage.cost[key] = count(cost[key]);
  }
  return usage;
}

/** Whether a run used nothing: no request reached a model, so there is nothing to count. */
const nothing = (usage: Usage) =>
  usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0 && usage.cost.total === 0;

/**
 * The model saved run details name: the one asked for, or in details saved before that was kept,
 * the one the comrade reported using.
 */
export function billedIn(details: { requested?: Billed; model?: string }): Billed {
  if (details.requested) {
    return details.requested;
  }
  const named = details.model ?? "";
  const slash = named.indexOf("/");
  return slash > 0
    ? { provider: named.slice(0, slash), model: named.slice(slash + 1) }
    : { provider: KIND, model: named || "unknown" };
}

export type Ledger = ReturnType<typeof createLedger>;

/** Records runs' usage in the session open now, each run once. */
export function createLedger(pi: ExtensionAPI) {
  /** The open session's entries, on every branch, as Pi counts them. Unset once it has ended. */
  let entries: (() => SessionEntry[]) | undefined;

  /** Whether the session holds a usage entry with this note, on any branch. */
  const holds = (note: string) =>
    (entries?.() ?? []).some(
      (entry) => entry.type === "usage" && entry.kind === KIND && entry.note === note,
    );

  /** Records what run `run` of comrade #id used, unless the session holds it already. */
  const record = (id: number, run: string, usage: unknown, billed: Billed) => {
    if (!entries) {
      return;
    }
    const used = cleanUsage(usage);
    const note = noteOf(id, run);
    if (nothing(used) || holds(note)) {
      return;
    }
    // Pi refuses once the session has been replaced: the session's next start counts the run.
    quietly(() =>
      pi.appendUsage({
        kind: KIND,
        provider: billed.provider,
        model: billed.model,
        usage: used,
        note,
      }),
    );
  };

  /**
   * Records what interrupted background runs of comrade #id used, as its conversation shows it,
   * before their run records go: a run the session holds is not counted again. Each run's
   * replies are those from its start until the next of these runs started.
   */
  const recover = (
    id: number,
    conversation: string,
    interrupted: readonly RunRecord[],
    billed: Billed,
  ) => {
    if (!entries) {
      return;
    }
    const runs = interrupted
      .filter((saved) => saved.background && saved.phase !== "done")
      .sort((a, b) => a.started - b.started);
    for (const [index, saved] of runs.entries()) {
      if (!holds(noteOf(id, saved.run))) {
        record(id, saved.run, spent(conversation, saved.started, runs[index + 1]?.started), billed);
      }
    }
  };

  return {
    /** A session starts: runs are recorded in it until it has ended. */
    open(read: () => SessionEntry[]) {
      entries = read;
    },
    /** The session has ended, its runs stopped: what ends later is its next start's to count. */
    close() {
      entries = undefined;
    },
    record,
    recover,
  };
}
