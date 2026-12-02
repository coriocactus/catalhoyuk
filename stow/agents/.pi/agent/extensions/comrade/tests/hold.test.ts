// A lead in the installed Pi's RPC mode under a client that holds Pi open (PI_COMRADE_HOLD), read
// as that client reads it, on Pi's standard output: the comrade status against Pi's own events,
// and a restart, which closes the lead's Pi and starts another on the same session, also while
// the comrade's Pi of the interrupted run still runs.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cli, load, version } from "../../test/pi.ts";

const runs = await load<typeof import("../runs.ts")>("../runs.ts", import.meta.url);
type Status = import("../status.ts").Status;

/** One record of Pi's standard output in RPC mode, loosely typed. */
type Record = {
  type: string;
  command?: string;
  method?: string;
  statusKey?: string;
  statusText?: string;
  message?: { role?: string; customType?: string; content?: unknown };
} & { [key: string]: unknown };

const lead = fileURLToPath(new URL("./lead.ts", import.meta.url));

/** Resolves with the first run record of a conversation that `matches`, once one does. */
async function recorded(
  conversation: string,
  matches: (saved: ReturnType<typeof runs.readRuns>[number]) => boolean,
  what: string,
) {
  for (let waited = 0; waited < 10_000; waited += 10) {
    const saved = runs.readRuns(conversation).find(matches);
    if (saved) {
      return saved;
    }
    await new Promise((wake) => setTimeout(wake, 10));
  }
  assert.fail(what);
}

/** A directory for the project, Pi's own files, and the lead's session. */
function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "comrade-hold-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Pi's own files stay untouched: an empty agent directory, no network, no telemetry.
  const config = join(root, "config");
  mkdirSync(config);
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      lastChangelogVersion: version,
      quietStartup: true,
      enableInstallTelemetry: false,
    }),
  );
  const cwd = join(root, "project");
  mkdirSync(cwd);
  return { root, config, cwd, session: join(root, "lead.jsonl") };
}

/** The lead's Pi, started as a client that holds it open starts it, with its records as read. */
function startLead(t: TestContext, place: ReturnType<typeof workspace>) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: place.config,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    PI_COMRADE_HOLD: "1",
  };
  // Not a comrade of the Pi that runs these tests.
  delete env.PI_COMRADE;
  delete env.PI_COMRADE_MAX_BACKGROUND;
  const child: ChildProcess = spawn(
    process.execPath,
    [
      cli,
      "--mode",
      "rpc",
      "--no-extensions",
      "-e",
      lead,
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--provider",
      "comrade-lead",
      "--model",
      "lead",
      "--session",
      place.session,
    ],
    { cwd: place.cwd, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => child.kill("SIGKILL"));
  const records: Record[] = [];
  let stderr = "";
  let partial = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    partial += chunk;
    for (let end = partial.indexOf("\n"); end >= 0; end = partial.indexOf("\n")) {
      const line = partial.slice(0, end);
      partial = partial.slice(end + 1);
      records.push(JSON.parse(line));
    }
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  /** Resolves with the index of the `nth` record (from 1) that `matches`, once it has arrived. */
  const when = async (matches: (record: Record) => boolean, what: string, nth = 1) => {
    for (let waited = 0; waited < 20_000; waited += 10) {
      const found = records.flatMap((record, index) => (matches(record) ? [index] : []));
      if (found.length >= nth) {
        return found[nth - 1];
      }
      await new Promise((wake) => setTimeout(wake, 10));
    }
    assert.fail(`${what} never arrived. stderr: ${stderr}`);
  };
  return {
    child,
    records,
    when,
    exited,
    send: (command: object) => child.stdin?.write(`${JSON.stringify(command)}\n`),
    close: () => child.stdin?.end(),
  };
}

const isStatus = (record: Record) =>
  record.type === "extension_ui_request" &&
  record.method === "setStatus" &&
  record.statusKey === "comrade";
const statusOf = (record: Record): Status => JSON.parse(record.statusText ?? "null");
const running = (count: number) => (record: Record) =>
  isStatus(record) && statusOf(record).running === count;
const is = (type: string) => (record: Record) => record.type === type;
/** A [comrade #N …] message as Pi emits it, whose text starts with `head`. */
const comradeMessage = (head: string) => (record: Record) =>
  record.type === "message_end" &&
  record.message?.role === "custom" &&
  record.message.customType === "comrade" &&
  String(record.message.content).startsWith(head);
/** What the lead said it heard, in its last reply. */
const heard = (records: Record[]) => {
  const said = records.findLast(
    (record) => record.type === "message_end" && record.message?.role === "assistant",
  );
  const content = said?.message?.content as { type: string; text?: string }[] | undefined;
  return (JSON.parse(content?.find((part) => part.type === "text")?.text ?? "{}").heard ??
    []) as string[];
};

test("the status drops a run only once the turn its answer starts, or joins, is under way", async (t) => {
  const place = workspace(t);
  const pi = startLead(t, place);
  const statuses = () => pi.records.filter(isStatus).map(statusOf);

  // An idle lead: the answer starts a turn.
  const gate = join(place.root, "gate");
  pi.send({ type: "prompt", message: `#start ${gate}` });
  const settled = await pi.when(is("agent_settled"), "the lead settling");
  const counted = await pi.when(running(1), "a status counting the run");
  assert(counted < settled, "counted before the client could take Pi for done");
  // The status lists the run, as the client shows it.
  const listing = statusOf(pi.records[counted]);
  assert.deepEqual(
    listing.comrades.map(({ seconds, cost, doing, ...rest }) => rest),
    [
      {
        number: 1,
        title: "Wait for the gate",
        model: "comrade-lead/lead:off",
        state: "running",
        background: true,
      },
    ],
  );
  writeFileSync(gate, "");
  const dropped = await pi.when(running(0), "a status dropping the run");
  assert.deepEqual(statusOf(pi.records[dropped]).comrades, [], "it leaves the list with the count");
  const delivery = await pi.when(comradeMessage("[comrade #1 finished]"), "the answer");
  const started = await pi.when(is("agent_start"), "the answer's turn", 2);
  assert(settled < started && started < delivery && delivery < dropped, "in Pi's order");
  await pi.when(is("agent_settled"), "the answer's turn ending", 2);
  assert.match(heard(pi.records).at(-1) ?? "", /^\[comrade #1 finished\] Wait for the gate$/u);
  assert.deepEqual(
    statuses()
      .map((status) => status.running)
      .filter((count, i, all) => count !== all[i - 1]),
    [1, 0],
  );
  assert.deepEqual(statuses().at(-1)?.usage, {
    input: 100,
    output: 10,
    cacheRead: 50,
    cacheWrite: 0,
    cost: 0.011,
  });

  // A lead at work: the answer joins its turn as a steer.
  const second = join(place.root, "second");
  pi.send({ type: "prompt", message: `#work ${second}` });
  const turn = await pi.when(is("agent_start"), "the lead's turn", 3);
  const joined = await pi.when(comradeMessage("[comrade #2 finished]"), "the second answer");
  const left = await pi.when(running(0), "the second run leaving the count", 2);
  const ended = await pi.when(is("agent_settled"), "the lead's turn ending", 3);
  assert(turn < joined && joined < left && left < ended, "in Pi's order");
  assert.equal(pi.records.slice(turn + 1, ended).filter(is("agent_start")).length, 0);
  assert.match(heard(pi.records).at(-1) ?? "", /^\[comrade #2 finished\] /u);
  const usage = statuses().map((status) => status.usage.cost);
  assert.deepEqual(
    usage,
    [...usage].sort((a, b) => a - b),
    "usage never goes down",
  );
  assert.equal(usage.at(-1), 0.022);

  pi.close();
  await pi.exited;
});

test("a restart resumes an interrupted run once, before the client's first prompt", async (t) => {
  const place = workspace(t);
  const conversation = join(place.root, "lead.comrades", "comrade-1.jsonl");
  const first = startLead(t, place);
  first.send({ type: "prompt", message: "#start #scenario hang\nSurvey the parser" });
  await first.when(is("agent_settled"), "the lead settling");
  const record = await recorded(
    conversation,
    (saved) => saved.phase === "asked" && saved.child !== undefined,
    "the comrade never started",
  );

  // The client closes the lead's Pi: it stops its comrade well within the client's ten seconds
  // before SIGTERM, and the comrade's Pi records the call it cut off.
  const closing = Date.now();
  first.close();
  await first.exited;
  assert(Date.now() - closing < 10_000, "the lead exits in time");
  assert.throws(() => process.kill(record.child ?? 0, 0), /ESRCH/u, "its comrade is gone");
  assert.match(readFileSync(conversation, "utf8"), /"stopReason":"aborted"/u);
  assert.equal(first.records.filter(isStatus).map(statusOf).at(-1)?.running, 0);

  // The client starts a Pi on the same session and prompts it at once.
  const second = startLead(t, place);
  second.send({ type: "prompt", message: "Carry on" });
  const resumed = await second.when(comradeMessage("[comrade #1 resumed]"), "the resume");
  const response = await second.when(is("response"), "Pi taking the prompt");
  const turn = await second.when(is("agent_start"), "the prompt's turn");
  const counted = await second.when(running(1), "a status counting the resumed run");
  const settled = await second.when(is("agent_settled"), "the prompt's turn ending");
  assert(resumed < response && resumed < turn, "the lead reads the resume first");
  assert(counted < settled, "counted before the client could take Pi for done");
  assert.deepEqual(heard(second.records), [
    "#start #scenario hang",
    "[comrade #1 resumed] Wait for the gate",
    "Carry on",
  ]);

  // Another session start while the resumed run goes on leaves it to the Pi that runs it.
  const third = startLead(t, place);
  third.send({ type: "get_state", id: "state" });
  await third.when(is("response"), "Pi answering");
  assert.equal(third.records.filter(comradeMessage("[comrade #1 resumed]")).length, 0);
  const notices = third.records.flatMap((record) =>
    record.method === "notify" ? [(record as { message?: unknown }).message] : [],
  );
  assert.match(String(notices.at(-1)), /^Comrade #1 is still running in another Pi/u);
  assert.equal(third.records.filter(isStatus).length, 0);
  third.close();
  await third.exited;

  // The session holds one resume.
  const resumes = readFileSync(place.session, "utf8")
    .split("\n")
    .filter((line) => line.includes('"customType":"comrade"') && line.includes('"resumed"'));
  assert.equal(resumes.length, 1);
  second.close();
  await second.exited;
});

test("a restart counts a run that waits for the Pi of its interrupted run, and starts it after", async (t) => {
  const place = workspace(t);
  const conversation = join(place.root, "lead.comrades", "comrade-1.jsonl");
  const first = startLead(t, place);
  first.send({ type: "prompt", message: "#start #scenario hang\nSurvey the parser" });
  await first.when(is("agent_settled"), "the lead settling");
  const interrupted = await recorded(
    conversation,
    (saved) => saved.phase === "asked" && saved.child !== undefined,
    "the comrade never started",
  );
  first.close();
  await first.exited;
  // As after a crash of the lead's Pi: the comrade's Pi of the interrupted run still runs.
  const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => old.kill());
  runs.saveRun(conversation, { ...interrupted, child: old.pid });

  // The client starts a Pi on the same session and prompts it at once. The session's start
  // resumes the run without waiting for that Pi, so the lead reads so, and the status counts it.
  const second = startLead(t, place);
  second.send({ type: "prompt", message: "Carry on" });
  const resumed = await second.when(comradeMessage("[comrade #1 resumed]"), "the resume");
  const counted = await second.when(running(1), "a status counting the run that waits");
  const turn = await second.when(is("agent_start"), "the prompt's turn");
  const settled = await second.when(is("agent_settled"), "the prompt's turn ending");
  assert(resumed < turn, "the lead reads the resume first");
  assert(counted < settled, "counted before the client could take Pi for done");
  assert.deepEqual(heard(second.records), [
    "#start #scenario hang",
    "[comrade #1 resumed] Wait for the gate",
    "Carry on",
  ]);
  const hosted = (saved: { owner: number }) => saved.owner === second.child.pid;
  assert.deepEqual(
    statusOf(second.records[counted]).comrades.map(({ number, doing, state, pid }) => ({
      number,
      doing,
      state,
      pid,
    })),
    [{ number: 1, doing: "starting", state: "running", pid: undefined }],
    "it has no Pi of its own while that Pi runs",
  );
  assert.equal(runs.readRuns(conversation).find(hosted)?.child, undefined);

  // Its Pi starts once that Pi has exited, and takes the note.
  old.kill();
  const run = await recorded(
    conversation,
    (saved) => hosted(saved) && saved.phase === "asked" && saved.child !== undefined,
    "the resumed run never started",
  );
  assert.doesNotThrow(() => process.kill(run.child ?? 0, 0), "its Pi runs");
  assert.match(readFileSync(conversation, "utf8"), /Resume your task from where you stopped/u);
  assert.equal(second.records.filter(isStatus).map(statusOf).at(-1)?.running, 1);
  second.close();
  await second.exited;
});
