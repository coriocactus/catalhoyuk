// The comrade status: what a client that holds Pi open reads, in RPC mode under PI_COMRADE_HOLD.
// It says how many background runs the client waits for, what each comrade this Pi hosts is doing,
// and what every background run this Pi has hosted has used as it goes, since a background run's
// cost joins the session's totals only once the run ends, and Pi's messages never carry it.
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** The status's key. Its text is a `Status`, as JSON. */
const STATUS = "comrade";
/** How often progress alone sends the status, at most. */
const PROGRESS_MS = 5000;

export interface Status {
  /** Background runs not ended, and those ended whose answer the session does not hold yet. */
  running: number;
  /**
   * Tokens, and cost in US dollars, of every background run this Pi has hosted. Pi's session stats
   * count each of these runs too, once it ends, as a usage entry.
   */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
  /** Each comrade run this Pi hosts now, by number, until the session holds its answer. */
  comrades: StatusComrade[];
}

/** One comrade run in the status. */
export interface StatusComrade {
  number: number;
  /** Its title, or its task's first line when it has none. */
  title: string;
  /** One line: what it is doing now, as the comrades tool lists it, or how it ended. */
  doing: string;
  /** `provider/id`, with `:thinking` when set. */
  model: string;
  /** Whole seconds it has run. */
  seconds: number;
  /** US dollars so far. */
  cost: number;
  /** `answered`: it has ended, and its answer is on its way to the session. */
  state: "running" | "answered";
  background: boolean;
  /** Its own Pi's process ID while that process runs. Absent before it starts and once it ends. */
  pid?: number;
}

/** `running`, `usage`, and `comrades`: the runs as they are now. */
export function createStatus(
  running: () => number,
  usage: () => Usage,
  comrades: () => StatusComrade[],
) {
  /** The client's UI, while a session is open in a Pi it holds open. */
  let ui: ExtensionUIContext | undefined;
  /** What was sent last. Nothing is sent until a run is counted or listed. */
  let count = 0;
  let last: string | undefined;
  let sentAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const now = (): Status => {
    const total = usage();
    return {
      running: running(),
      usage: {
        input: total.input,
        output: total.output,
        cacheRead: total.cacheRead,
        cacheWrite: total.cacheWrite,
        cost: total.cost.total,
      },
      comrades: comrades(),
    };
  };

  const send = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!ui) {
      return;
    }
    const status = now();
    count = status.running;
    last = JSON.stringify(status);
    sentAt = Date.now();
    ui.setStatus(STATUS, last);
  };

  /** A run's Pi wrote something: the status goes within five seconds, and never more often. */
  const heard = () => {
    if (!ui || timer) {
      return;
    }
    const wait = sentAt + PROGRESS_MS - Date.now();
    if (wait <= 0) {
      return send();
    }
    timer = setTimeout(send, wait);
    timer.unref();
  };

  /** Whether the status has changed since it was last sent: its count, its usage, or its list. */
  const changed = (status: Status) =>
    status.running !== count ||
    (last === undefined ? status.comrades.length > 0 : JSON.stringify(status) !== last);

  /** The runs may have changed: a new count goes at once, the rest as progress does. */
  const update = () => {
    if (!ui) {
      return;
    }
    const status = now();
    if (status.running !== count) {
      send();
    } else if (changed(status)) {
      heard();
    }
  };

  /** A session starts in a Pi whose client holds it open. */
  const open = (next: ExtensionUIContext) => {
    ui = next;
    update();
  };

  /** The session ends. `last`: send what has changed now, as Pi is about to exit. */
  const close = (last: boolean) => {
    if (last && ui && changed(now())) {
      send();
    }
    clearTimeout(timer);
    timer = undefined;
    ui = undefined;
  };

  return { open, heard, update, close };
}
