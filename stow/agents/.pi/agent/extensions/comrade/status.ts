// The comrade status: what a client that holds Pi open reads, in RPC mode under PI_COMRADE_HOLD.
// It says how many background runs the client waits for, and what every background run this Pi
// has hosted has used, since a background run's cost is not in the session's totals.
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** The status's key. Its text is a `Status`, as JSON. */
const STATUS = "comrade";
/** How often progress alone sends the status, at most. */
const PROGRESS_MS = 5000;

export interface Status {
  /** Background runs not ended, and those ended whose answer the session does not hold yet. */
  running: number;
  /** Tokens, and cost in US dollars, of every background run this Pi has hosted. */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
}

/** `running` and `usage`: the runs as they are now. */
export function createStatus(running: () => number, usage: () => Usage) {
  /** The client's UI, while a session is open in a Pi it holds open. */
  let ui: ExtensionUIContext | undefined;
  /** What was sent last. Nothing is sent until a run is counted. */
  let count = 0;
  let used: string | undefined;
  let sentAt = 0;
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
    used = JSON.stringify(status.usage);
    sentAt = Date.now();
    ui.setStatus(STATUS, JSON.stringify(status));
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

  /** Whether the status has changed since it was last sent: its count, or its usage. */
  const changed = (status: Status) =>
    status.running !== count || (used !== undefined && JSON.stringify(status.usage) !== used);

  /** The runs may have changed: a new count goes at once, new usage as progress does. */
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
