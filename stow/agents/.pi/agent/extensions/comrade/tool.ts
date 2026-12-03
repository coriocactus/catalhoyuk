// The comrade tool as the calling model sees it: its parameters, what running it does, and how a
// steer reaches a comrade already at work. Its rows are rows.ts.
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  formatSize,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { reasonOf, respond, type ScriptValue, scripted, scriptValue } from "./answer.ts";
import {
  atLimit,
  type Background,
  canRunInBackground,
  type ForegroundRun,
  HOLD,
  type Job,
} from "./background.ts";
import { conversation, type Numbers, sessionFile } from "./conversation.ts";
import {
  type Details,
  emptyProgress,
  live,
  START_ENTRY,
  type Start,
  type Steer,
  summary,
} from "./details.ts";
import {
  cleanTitle,
  modelDescription,
  prepare,
  THINKING,
  type Thinking,
  TIMEOUT_MAX,
  toolsDescription,
} from "./request.ts";
import { interruption, interruptionNote } from "./resume.ts";
import type { Rows } from "./rows.ts";
import {
  Channel,
  type Invocation,
  type Outcome,
  type Progress,
  type Request,
  run as runComrade,
} from "./run.ts";
import {
  dropRuns,
  elsewhere,
  follow,
  launched,
  outlived,
  quietly,
  readRuns,
  saveRun,
} from "./runs.ts";
import type { Transcripts } from "./transcripts.ts";
import type { Ledger } from "./usage.ts";
import { type Face, taskLine } from "./view.ts";

/**
 * comrade's parameters, whose model description names the models enabled in this session, and
 * whose tools description names the default tools active in it.
 */
const parameters = (models: string, tools: string) =>
  Type.Object({
    title: Type.String({
      description:
        '3-6 words naming the job, like a commit subject, such as "Review parser error paths". ' +
        "The user sees it on the comrade's row. With to, repeat the comrade's title, or give " +
        "another to rename it.",
    }),
    task: Type.String({
      description:
        "Complete, self-contained instructions: every path, constraint, and the answer format " +
        "you need. With to, only your next message to that comrade.",
    }),
    to: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "Send comrade #N task as your next message, and return at once. It keeps its earlier " +
          "tasks, files, model, thinking, tools, cwd, and what it read and answered. While #N " +
          "runs, task reaches it before its next model request, and nothing else may be given. " +
          "Once #N has ended, it continues in the background, and its answer arrives as a " +
          "[comrade #N …] message.",
      }),
    ),
    model: Type.Optional(Type.String({ description: models })),
    // Pi's StringEnum schema (a plain string enum, which every provider accepts), typed for TypeBox.
    thinking: Type.Optional(
      Type.Unsafe<Thinking>({
        type: "string",
        enum: [...THINKING],
        description: "Default: your thinking level, or the comrade's with to.",
      }),
    ),
    tools: Type.Optional(Type.Array(Type.String(), { description: tools })),
    files: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Files to attach, text or images, as <file name=...> blocks after the task. Paths " +
          "resolve from the working directory.",
      }),
    ),
    output: Type.Optional(
      Type.String({
        description:
          "Write the whole answer to this file and return only its first lines and the path.",
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        description:
          "Directory the comrade runs in. Default: the working directory. With to, the comrade's own, " +
          "which cannot change.",
      }),
    ),
    timeout: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: TIMEOUT_MAX,
        description:
          "Seconds before the comrade is stopped, for a hard stop only: leave it unset for " +
          "open-ended work, which can take hours. The result then says so and gives any text it " +
          "had, and the comrade can be continued with to.",
      }),
    ),
    wait: Type.Optional(
      Type.Boolean({
        description:
          "Wait for the answer and return it, showing the comrade's progress. A message for you " +
          "still ends the wait. Default: return at once, and the answer arrives later as a " +
          "[comrade #N …] message. A message with to always returns at once.",
      }),
    ),
  });

export interface ToolDeps {
  pi: ExtensionAPI;
  /** The Pi to run, resolved again for each run. */
  resolve: () => Invocation;
  background: Background;
  /** Foreground comrades running now, and what sends them a message. */
  foreground: Map<number, ForegroundRun>;
  /** Foreground comrades whose call has returned: their rows stop spinning. */
  returned: Set<string>;
  /** The comrade status, which lists foreground runs too. */
  status: { heard: () => void; update: () => void };
  numbers: Numbers;
  transcripts: Transcripts;
  rows: Rows;
  /** Records what interrupted runs used, as a message continues their comrade. */
  ledger: Ledger;
}

/** Whether a message waits for the agent behind the calls it is making, as Pi says. */
function pending(ctx: ExtensionContext): boolean {
  try {
    return ctx.hasPendingMessages();
  } catch {
    return false;
  }
}

/**
 * Registers the comrade tool, and keeps its description in step with the session. `arrived` tells
 * the tool that a message for the agent has gone out.
 */
export function registerComrade(deps: ToolDeps): { arrived: () => void } {
  const { pi, background, foreground, returned, numbers, transcripts, rows, status, ledger } = deps;

  /** What ends each foreground wait in progress once a message for the agent arrives. */
  const waits = new Set<() => void>();
  const arrived = () => {
    for (const wake of [...waits]) {
      wake();
    }
  };
  // A message from the user, or one a client or an extension sends as the user, while the agent
  // works. Pi gives it to the agent between its calls, so no call should wait for a comrade then.
  pi.on("input", (event) => {
    if (event?.streamingBehavior) {
      arrived();
    }
  });

  /**
   * How a comrade's row names it: its title, then its model and thinking level, and what it may
   * do, each only when not the caller's own, as they are when it is called.
   */
  const faceOf = (
    request: Pick<Request, "provider" | "model" | "thinking">,
    ctx: Pick<ExtensionContext, "model" | "thinkingLevel">,
    title?: string,
  ): Face => {
    const caller = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const otherModel = caller !== `${request.provider}/${request.model}`;
    const otherThinking = request.thinking !== (ctx.thinkingLevel ?? pi.getThinkingLevel());
    const chip = otherModel
      ? `${request.model}${otherThinking ? `:${request.thinking}` : ""}`
      : otherThinking
        ? `${request.thinking} thinking`
        : undefined;
    return { ...(title ? { title } : {}), ...(chip ? { chip } : {}) };
  };

  /**
   * A steer for comrade #id. Pi gives it to the comrade once its current tool
   * calls finish, before its next model request, and its answer comes as it would have.
   */
  async function steer(
    id: number,
    params: { task: string } & Partial<Record<string, unknown>>,
    signal?: AbortSignal,
  ) {
    if (!params.task.trim()) {
      throw new Error("comrade needs a task.");
    }
    const given = ["model", "thinking", "tools", "files", "output", "cwd", "timeout"].filter(
      (key) => params[key] !== undefined,
    );
    if (given.length) {
      throw new Error(
        `Comrade #${id} is running, so a steer to it can carry only task. Wait for its answer to change its ${given.join(", ")}.`,
      );
    }
    const job = background.jobs.get(id);
    const channel = foreground.get(id)?.channel ?? job?.channel;
    const title = foreground.get(id)?.title ?? job?.request.face?.title;
    if (!channel) {
      throw new Error(
        `Comrade #${id} cannot be steered: it started before comrades could be. Wait for its answer.`,
      );
    }
    if (!channel.open) {
      throw new Error(
        `Comrade #${id} has just finished, so your message did not reach it. Its answer is on its way: continue it with to: ${id} once it arrives.`,
      );
    }
    // Esc ends the wait, not the message: it may still reach the comrade.
    const stopped = new Promise<"stopped">((wake) => {
      if (signal?.aborted) {
        wake("stopped");
      }
      signal?.addEventListener("abort", () => wake("stopped"), { once: true });
    });
    let outcome: "stopped" | undefined;
    try {
      outcome = await Promise.race([channel.steer(params.task).then(() => undefined), stopped]);
    } catch (error) {
      throw new Error(
        `Comrade #${id} did not take your message: ${error instanceof Error ? error.message : error}.`,
        { cause: error },
      );
    }
    if (outcome === "stopped") {
      throw new Error(
        `Stopped waiting for comrade #${id} to take your message. It may still reach it.`,
      );
    }
    const arrives = job
      ? `Its answer will arrive as a [comrade #${id} …] message, as before.`
      : "Its answer returns from the call that started it.";
    const details: Steer = { id, steered: true, ...(title ? { title } : {}) };
    const value: ScriptValue = { number: id, steered: true };
    return {
      content: [
        {
          type: "text" as const,
          text: `Sent to comrade #${id}. It reads your message once its current tool calls finish, before its next model request. ${arrives}`,
        },
      ],
      details,
      structuredContent: value,
    };
  }

  /**
   * Records in the session that a run starts, with what a later run needs to continue the
   * comrade or resume it. The call's row would record it too, but a call from a codemode script
   * leaves only the script's result. A run goes on without the entry if it cannot be saved.
   */
  const recordStart = (details: Details & { id: number }, run: string) =>
    quietly(() => pi.appendEntry<Start>(START_ENTRY, { ...details, run }));

  let models = modelDescription();
  let tools = toolsDescription();
  const tool = defineTool({
    name: "comrade",
    label: "Comrade",
    description:
      "Hand a task to a fresh pi process, a comrade, which sees nothing of this conversation. " +
      "The call returns at once, and the comrade's final answer arrives later as a " +
      "[comrade #N …] message. With wait, the call returns the answer instead, and waiting " +
      "calls in one message run in parallel. A message for you ends the wait, and the comrade " +
      "goes on in the background. Every comrade is " +
      "numbered #N and keeps its conversation: send it a message with to: N, which returns at " +
      "once. While it runs, the message steers it. Once it has ended, it continues in the " +
      "background. " +
      `Answers over ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} are truncated ` +
      "and saved in full to a file. Every result ends with a run line: #N, model, turns, calls, " +
      "tokens, cost, duration, and why it stopped.",
    promptSnippet:
      "Delegate a self-contained task to a fresh pi agent and get its answer, or continue one",
    promptGuidelines: [
      "A comrade sees none of this conversation: put every path, constraint, and the expected answer format in its task.",
      "To follow up with a comrade (a correction, a question, the next step), call comrade with to: N and only your new message. The call returns at once. While the comrade runs, the message reaches it before its next model request, so a running comrade can be redirected rather than waited for. Once it has ended, it continues in the background, and its answer arrives as a [comrade #N …] message. Start a new comrade for unrelated work, or once the conversation has grown long: each follow-up resends all of it.",
      "A comrade's answer arrives later as a [comrade #N …] message: never guess it. When you have nothing left to do, end your reply: the answer starts a new turn when it arrives. With wait: true, the call shows the comrade's progress and returns its answer, and waiting calls in one message run in parallel. A message for you still ends the wait, and the comrade goes on in the background.",
      'comrade is read-only by default. Add "edit" and "write" when it must change files, or "bash" to run commands.',
      "When a comrade needs more than a few files, pass them in files with tools: []. When its answer feeds a file or a build, set output and ask for the exact text, with no fences or commentary.",
      "A result whose first line starts [Comrade's answer is partial or [Comrade timed out is not a finished answer.",
    ],
    parameters: parameters(models, tools),
    // Scripts read the run as fields; the model reads the text.
    outputSchema: scriptValue,
    // Given edit, write, or bash, a comrade can do anything they can, and it reaches a model
    // provider's API: the cautious hints, which Pi also assumes of a tool that declares none.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    // Flat, as mirage draws its rows: no box behind it.
    renderShell: "self",
    renderCall: rows.renderCall,
    renderResult: rows.renderResult,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const to = params.to;
      if (to !== undefined && (foreground.has(to) || background.jobs.has(to))) {
        return steer(to, params, signal);
      }
      const previous = to === undefined ? undefined : conversation(to, ctx);
      // A new comrade is named by its caller; one continued keeps its name unless given another.
      const title = cleanTitle(params.title) ?? previous?.title;
      const prepared = prepare(params, ctx, pi, previous);
      if (previous) {
        const runs = readRuns(previous.session);
        const busy = runs.find(elsewhere);
        if (busy) {
          throw new Error(
            `Comrade #${to} is running in another Pi (process ${busy.owner}). Wait for its answer there, or start a new comrade.`,
          );
        }
        // The Pi of an interrupted run of it still runs, as one does for a moment after its host
        // crashes: a run started now would be a second Pi at work in its conversation.
        const leaving = runs.find(outlived);
        if (leaving) {
          throw new Error(
            `The Pi of comrade #${to}'s interrupted run (process ${leaving.child}) is still running. Send your message again once that process has exited, or start a new comrade.`,
          );
        }
        // Runs of it interrupted and never resumed end here: this run continues its conversation.
        // What they used is counted first.
        const stale = runs.filter((saved) => saved.phase !== "done");
        ledger.recover(previous.id, previous.session, stale, previous);
        if (stale.length) {
          quietly(() => dropRuns(previous.session, new Set(stale.map((saved) => saved.run))));
        }
      }
      // A comrade whose last run was interrupted first reads which calls may or may not have run.
      const cut = previous ? interruption(previous.session) : undefined;
      if (cut) {
        prepared.task = `${interruptionNote(cut)}\n\n${prepared.task}`;
      }
      const detached = canRunInBackground(ctx.mode);
      // A call hands its comrade over unless it asks to wait. A message to a comrade always does.
      const handOff = !params.wait || previous !== undefined;
      const inBackground = handOff && detached;
      if (inBackground && background.jobs.size >= background.limit) {
        throw new Error(
          `${atLimit(background.limit)} already running. Wait for one to finish, or stop one with the comrades tool.${previous ? "" : " Or start this one with wait: true."}`,
        );
      }
      const id = to ?? numbers.reserve(ctx);
      const request: Request = {
        ...prepared,
        session: previous?.session ?? sessionFile(ctx, id),
        ...(previous ? { followUp: true } : {}),
        face: faceOf(prepared, ctx, title),
      };
      if (inBackground) {
        const job = background.start(request, id, toolCallId, toolCallId, taskLine(params.task));
        const details = {
          ...summary(request, job.progress),
          id: job.id,
          task: job.task,
          background: true,
          started: job.started,
        };
        recordStart(details, toolCallId);
        const value: ScriptValue = { number: job.id, background: true };
        return {
          content: [
            {
              type: "text",
              text: `Comrade #${job.id} ${previous ? "continues with your message" : "started"} in the background. Its answer will arrive as a [comrade #${job.id} …] message, between your tool calls while you work or in a new turn if you have finished, so there is no need to check on it. Stop it with the comrades tool if you no longer need it.`,
            },
          ],
          details,
          structuredContent: value,
        };
      }

      const began = Date.now();
      // Its run record says this Pi runs it, so no other Pi continues it meanwhile. Its result is
      // in the session once the call returns, so the run record goes then.
      quietly(() => saveRun(request.session, launched(request, toolCallId, false, began)));
      recordStart({ ...summary(request, emptyProgress()), id, started: began }, toolCallId);
      const watch = follow(request.session, toolCallId);
      const channel = new Channel();
      // Aborting the call, as Esc or a client's abort does, ends the wait, not the comrade: where
      // the comrade can go on without its call, it goes on as a background run, which the comrades
      // tool stops. Elsewhere, or when the call was aborted before it started, it stops the comrade.
      const controller = new AbortController();
      const stop = () => controller.abort();
      if (signal?.aborted) {
        stop();
      } else if (!detached) {
        signal?.addEventListener("abort", stop, { once: true });
      }
      const running: ForegroundRun = {
        channel,
        title: request.face?.title,
        task: taskLine(params.task),
        request,
        started: began,
        progress: emptyProgress(),
      };
      /** The background run it became, once its call stopped waiting. */
      let job: Job | undefined;
      const update = (progress: Progress) => {
        running.progress = progress;
        watch(progress);
        transcripts.track(toolCallId, progress.messages, true);
        if (job) {
          job.progress = progress;
          return;
        }
        onUpdate?.({
          content: [{ type: "text", text: progress.text }],
          details: { ...live(request, progress, began), id },
        });
      };
      foreground.set(id, running);
      status.update();
      // Show the row, and the model it will use, before the comrade has started.
      update(emptyProgress());
      const ran = runComrade(
        deps.resolve(),
        request,
        controller.signal,
        update,
        channel,
        status.heard,
      );
      // Where the comrade can go on without its call, a message for the agent ends the wait, so
      // the agent reads it at once rather than after the comrade's answer: one that arrives now,
      // or one already waiting behind this call. So does an abort.
      let wake: (() => void) | undefined;
      let aborted: (() => void) | undefined;
      const interrupted = new Promise<"message" | "aborted">((resolve) => {
        if (detached && !controller.signal.aborted) {
          aborted = () => resolve("aborted");
          signal?.addEventListener("abort", aborted, { once: true });
          wake = () => resolve("message");
          waits.add(wake);
          if (pending(ctx)) {
            wake();
          }
        }
      });
      /** The call returns, and the comrade goes on as a background run: why, as the agent reads it. */
      const handOver = (why: string) => {
        foreground.delete(id);
        returned.add(toolCallId);
        job = background.takeOver({
          id,
          run: toolCallId,
          task: running.task,
          request,
          started: began,
          progress: running.progress,
          controller,
          channel,
          ran,
        });
        const details = {
          ...summary(request, running.progress),
          id,
          task: job.task,
          background: true,
          started: began,
        };
        recordStart(details, toolCallId);
        const value: ScriptValue = { number: id, background: true };
        return {
          content: [
            {
              type: "text" as const,
              text: `${why}, so comrade #${id} goes on in the background. Its answer will arrive as a [comrade #${id} …] message, between your tool calls while you work or in a new turn if you have finished, so there is no need to check on it. Stop it with the comrades tool if you no longer need it.`,
            },
          ],
          details,
          structuredContent: value,
        };
      };
      let outcome: Outcome;
      try {
        const first = await Promise.race([ran, interrupted]);
        if (first === "message") {
          return handOver("A message for you arrived");
        }
        if (first === "aborted") {
          return handOver("The call was interrupted");
        }
        outcome = first;
      } finally {
        if (wake) {
          waits.delete(wake);
        }
        if (aborted) {
          signal?.removeEventListener("abort", aborted);
        }
        signal?.removeEventListener("abort", stop);
        if (!job) {
          foreground.delete(id);
          status.update();
          returned.add(toolCallId);
          quietly(() => dropRuns(request.session, new Set([toolCallId])));
        }
      }
      transcripts.track(toolCallId, outcome.messages, false);
      const details: Details = {
        ...summary(request, outcome),
        started: began,
        ended: Date.now(),
        id,
        stopReason: outcome.stopReason,
        exitCode: outcome.exitCode,
        ...(outcome.aborted && !outcome.timedOut ? { stopped: true } : {}),
        ...(outcome.timedOut ? { timedOut: true } : {}),
      };
      const reason = reasonOf(outcome, request);
      if (reason) {
        details.reason = reason;
      }
      const durationMs = Date.now() - began;
      const reply = respond(request, outcome, details, durationMs, id);
      const structuredContent = scripted(id, outcome, reply, reason, durationMs);
      if (reply.isError) {
        return {
          content: [{ type: "text", text: reply.text }],
          details: { ...details, answer: reply.file },
          structuredContent,
          usage: outcome.usage,
          isError: true,
        };
      }
      const why =
        ctx.mode === "rpc"
          ? `this Pi's client does not set ${HOLD} to keep it open while background comrades run`
          : "background comrades need an interactive session";
      // Where no later answer could arrive, every call waits, and one that did not ask to says so.
      const note = params.wait ? "" : `(Ran in the foreground: ${why}.)\n\n`;
      return {
        content: [{ type: "text", text: note + reply.text }],
        details: { ...details, answer: reply.file },
        structuredContent,
        usage: outcome.usage,
      };
    },
  });
  pi.registerTool(tool);
  // Name the enabled models and the default tools once the session is known, and again whenever
  // /scoped-models or the active tools change them. Only a change re-registers, so the declared
  // tools stay byte-identical.
  const describe = (_event: unknown, ctx: ExtensionContext) => {
    const nextModels = modelDescription(ctx);
    const nextTools = toolsDescription(pi.getActiveTools());
    if (nextModels === models && nextTools === tools) {
      return;
    }
    models = nextModels;
    tools = nextTools;
    pi.registerTool({ ...tool, parameters: parameters(models, tools) });
  };
  pi.on("session_start", describe);
  pi.on("before_agent_start", describe);
  return { arrived };
}
