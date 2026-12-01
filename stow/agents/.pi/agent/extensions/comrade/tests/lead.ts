// A lead in a real Pi, for a test that drives that Pi as a client does: Comrade, whose comrades
// the stand-in runs (each playing `gated` unless its task names another scenario), and an offline
// provider whose only model plays the lead. No HTTP requests are made.
//
// The lead's replies, by what it last read:
// - `#start TASK`: a background comrade with TASK, then `Started.` once the call returns.
// - `#work GATE`: a background comrade waiting on the file GATE, then a command that creates
//   GATE and works on a while, so the comrade's answer arrives during the lead's turn.
// - anything else: `{"heard": [...]}`, the first line of every user message it has read,
//   deliveries included.
import { fileURLToPath } from "node:url";
import {
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { register } from "../index.ts";

const standIn = fileURLToPath(new URL("./stand-in.ts", import.meta.url));

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((part) => (part?.type === "text" ? [part.text] : [])).join("\n")
      : "";

/** What the lead asks for next: a call, or text. */
function reply(
  context: Context,
): { call: string; args: Record<string, string | boolean> } | string {
  const users = context.messages.filter((message) => message.role === "user");
  const last = context.messages.at(-1);
  const asked = textOf(users.at(-1)?.content);
  if (last?.role === "toolResult") {
    if (last.toolName === "comrade" && asked.startsWith("#work ")) {
      return { call: "bash", args: { command: `touch '${asked.slice(6)}' && sleep 1` } };
    }
    return "Started.";
  }
  const said = textOf(last?.content);
  if (said.startsWith("#start ") || said.startsWith("#work ")) {
    const task = said.slice(said.indexOf(" ") + 1);
    return { call: "comrade", args: { title: "Wait for the gate", task, background: true } };
  }
  return JSON.stringify({ heard: users.map((message) => textOf(message.content).split("\n")[0]) });
}

export default function (pi: ExtensionAPI) {
  register(pi, () => ({ command: process.execPath, args: [standIn, "gated"] }));
  pi.registerProvider("comrade-lead", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "unused-offline-fixture",
    api: "comrade-lead-stream",
    models: [
      {
        id: "lead",
        name: "Comrade lead",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4096,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: structuredClone(output) });
        const next = reply(context);
        const reason = typeof next === "string" ? "stop" : "toolUse";
        output.stopReason = reason;
        if (typeof next === "string") {
          output.content.push({ type: "text", text: next });
        } else {
          output.content.push({
            type: "toolCall",
            id: `lead-${Date.now()}`,
            name: next.call,
            arguments: next.args,
          });
        }
        stream.push({ type: "done", reason, message: output });
        stream.end();
      });
      return stream;
    },
  });
}
