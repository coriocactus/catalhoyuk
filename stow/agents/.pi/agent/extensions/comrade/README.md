# Comrade

Comrade adds two tools. `comrade` hands a self-contained task to a fresh Pi process, a comrade. The call returns at once and the answer arrives later as a message, or with `wait`, the call returns the answer. `comrades` lists the background runs in progress and stops them.

Every comrade has a number (`#N`) and keeps its conversation. The caller continues it with `to: N` instead of starting a new comrade with a new task, and the same call reaches a comrade while it runs. Either way the call returns at once: a message to a comrade hands the work over. A background run that Pi exited during is resumed when its session next starts.

One `comrade` call does what running Pi from a shell would:

```sh
pi -p --model anthropic/claude-opus-5-5 --thinking xhigh --session comrade-3.jsonl --tools read "$(cat task.md)"
```

`files` attaches files as `@file` arguments do. `output` and `timeout` do what a redirect and `timeout` would.

## Parameters

| Parameter | Default and meaning |
| --- | --- |
| `title` | 3–6 words naming the work, like a commit subject (`Review parser error paths`). It names the comrade's row, its widget line, and its delivery, on one line of at most 60 characters. The schema requires it, and Pi refuses a call without one before it runs. A blank title runs as none: its row is named by the task's first line, dim. With `to`, the comrade keeps its title unless given another. |
| `task` | Required. Complete instructions: the comrade sees nothing else of the caller's conversation. With `to`, only the next message to that comrade. |
| `to` | None, which starts a new comrade. The number of a comrade to continue: `task` becomes the next message in its conversation. While comrade #N runs, `task` is sent to it as a steer, and no other parameter may be given. Once it has ended, it continues in the background. Either way the call returns at once. See [Follow-ups](#follow-ups) and [Steers](#steers). |
| `model` | The caller's model, or with `to`, the comrade's own. Always `provider/id` as Pi lists it, such as `anthropic/claude-fable-5-2` or `openrouter/google/gemini-4-carbon`, optionally with a `:thinking` suffix. It must be a model enabled here, the set Pi's model picker offers: the session's scoped models (`enabledModels` in settings, or `--models`), or with no scope, every model with credentials. A bare, unknown, or disabled name is refused with the names to use. The caller's own model is allowed even outside the scope. The parameter's description names every enabled model, or with no scope, the caller's own as the example. Comrade registers the tool again when `/scoped-models` changes them. The comrade's Pi gets the provider and the id separately (`--provider anthropic --model claude-fable-5-2`), so it cannot resolve the name under another provider that lists the same id, such as OpenRouter. |
| `thinking` | The `:thinking` suffix of `model` if given, otherwise the caller's thinking level, or with `to`, the comrade's own. An explicit `thinking` overrides both. |
| `tools` | Read-only: `["read", "grep", "find", "ls"]`, or with `to`, the comrade's own. Add `"edit"` and `"write"` to let the comrade change files, and `"bash"` to let it run commands. `[]` gives it no tools. Names and `*` patterns must match a tool active in the caller, whose own tools are the ceiling. A pattern gives the comrade the active tools it matches, by name. A Pi started with `--tools read` cannot hand a comrade `bash`, and a tool turned off with `/tools` is off for comrades too. The ceiling covers the comrade's own tools only: `files` and `output` are read and written by the host for any caller, whatever its tools. The default leaves out any read-only tool that is not active. Pi's default tools have no `grep`, `find`, or `ls`, so there the default is `["read"]`. The parameter's description names the default as it resolves in this session, and Comrade registers the tool again when `/tools` changes it. |
| `files` | None. Files to attach, text or images. Each follows the task as a `<file name="...">` block, as Pi's `@file` arguments build them, so the comrade has them without reading them. Paths resolve from the working directory, and `~` is the home directory. A missing file or a directory is refused before the comrade starts. Prefer `files` with `tools: []` to letting the comrade read many files: a model reading on its own can loop. |
| `output` | None. Writes the whole answer to this file, creating its directory, and returns only the answer's first 20 lines, at most 50KB of them, and the path. For an answer that feeds a file or a build. A run that timed out has no answer, so nothing is written: the result gives its last text as it would without `output`, and says the file was not written. |
| `cwd` | The caller's working directory. The directory the comrade runs in, resolved from the working directory, with `~` as the home directory. It must exist. `files` and `output` still resolve from the caller's directory. With `to`, the comrade runs in its own directory, and a `cwd` naming another is refused (see [Follow-ups](#follow-ups)). The caller's project trust is passed on only for a directory inside the caller's own, as the file system resolves both: a symlink inside it to a directory elsewhere does not count. Elsewhere the comrade runs with `--no-approve`, so no project-local files load there. The row's header says `in <dir>` when the directory is not the caller's, relative to the caller's directory when inside it. |
| `timeout` | None: a comrade runs until it answers, and only `comrades` with `stop` ends it sooner, or `Esc` where it cannot go on in the background (see [Foreground runs](#foreground-runs)). Seconds before the comrade is stopped, as `comrades` stops it, at most 2,147,483 (about 24 days), the longest Node's timers hold. It is for a hard stop only, and the parameter's description tells the model to leave it unset for open-ended work. The result then says the comrade timed out and gives the text it had. The comrade can be continued with `to`. |
| `wait` | `false`: the call returns at once, and the answer arrives later as a `[comrade #N …]` delivery (see [Background runs](#background-runs)). `true`: the call waits for the answer and returns it (see [Foreground runs](#foreground-runs)). Where no later answer could be delivered, every call waits. A call with `to` never waits, whatever `wait` says. |

## How a run works

Comrade starts the same Pi release as the caller: the caller's script under the caller's runtime. If an upgrade such as `brew upgrade node` deleted that runtime mid-session, the runtime of the same name on `PATH` takes its place. The comrade's Pi runs with `--mode rpc --session <file>` in the caller's working directory, or `cwd`, with the caller's project trust (`--approve` or `--no-approve`). Context files, skills, and extensions load as usual. An extension in the comrade sees `ctx.mode` as `"rpc"`, and a dialog it opens (`select`, `confirm`, `input`, `editor`) is cancelled at once, since no one is there to answer. An explicit tool list replaces Pi's default tools, so `codemode` is off unless `tools` names it.

The task is sent as an RPC `prompt` command on the comrade's standard input, never through a shell or the command line. No argument length limit applies, and a task that starts with `@` or `-` is not taken for a file or an option. RPC mode takes no `@file` arguments, so Comrade builds what they would: the task, a blank line, then each file's `<file name="...">` block. A text file's content goes inline, without a byte-order mark. An image goes as an attachment, with an empty block naming it, and Pi converts and resizes it for the model as it does for `@file`. Empty files are skipped, as Pi skips them.

The task goes as a follow-up prompt, so work that an extension in the comrade started first takes it when it is done. Once the comrade's Pi reports `agent_settled` and has answered every message sent to it (see [Steers](#steers)), Comrade closes its standard input, which shuts that Pi down. From then on the answer stands, however that Pi exits: `timeout` and `Esc` no longer apply, and a Pi that has not exited within ten seconds is stopped. A run ends when its Pi exits. If a process the comrade started still holds its output, Comrade reads what is left for one second and moves on. A prompt that Pi refuses before any work, such as one for a provider without credentials, fails the run with Pi's reason. So does a run that fails before it starts.

An answer over 2000 lines or 50KB is truncated for the caller. The whole answer is saved beside the comrade's conversation as `comrade-N.answer.md` (`comrade-N.answer.2.md` for a later run of the same comrade), readable by the user only, and the result names that file. With `output`, the answer goes to that file instead and no copy is made. A provider failure, a non-zero exit of the comrade's Pi (with its `stderr`), an empty answer, and an unknown model, tool, directory, or file all return to the caller as tool errors.

Comrade reads the comrade's event stream as Pi's `JsonAgentSessionEvent` type declares it. It writes and reads commands, responses, and dialogs as Pi's `RpcCommand`, `RpcResponse`, and `RpcExtensionUIRequest` types declare them. `pi-diff` therefore watches the modules that define that format. The messages in the stream are another process's word, so each is checked before a row draws it (`isConversationMessage`), and one that is not in shape is passed over. Messages read back from a conversation file get the same check. Pi's `agent_end` and `turn_end` records repeat messages it has already sent, so Comrade skips both without parsing them. `npm test` also runs a comrade in the installed Pi, against an offline provider, to check the prompt, the flags, the session file, attached files, a steer, and the events.

A comrade cannot start comrades. The host sets `PI_COMRADE` to its own process id in the comrade's environment, and the extension registers no tool where that variable names a running process. Pi's `bash` tool passes the variable on, so a Pi started later from something a comrade left running, such as a tmux server, inherits it: once the host it names has exited, that Pi is an ordinary one, with both tools. In a comrade the host started itself, the extension instead checks every two seconds, from the session's start, that the host is still running, and sends itself `SIGTERM` once it is not. Comrades of a Pi that crashed or was killed therefore do not run on unseen. A comrade started through a wrapper does not check, and shuts down instead when its standard input, a pipe from the host, closes. Pi's own shutdown stops them directly.

Comrade has no runtime dependencies and uses no private Pi API. Besides the running processes, its only state is each comrade's conversation, an ordinary Pi session file, and a run record beside it (see [Background runs](#background-runs)).

## What the caller reads

The caller never sees the row, so the result's text carries what the row shows. A run line ends every result except a stop, failures included:

```text
[comrade #3: openrouter/google/gemini-4-carbon:high · 1 turn · 0 calls · ↑312k ↓9k · $0.31 · 1m 48s · stop]
```

The number at its start is what a follow-up's `to` takes. Its last part is the stop reason of the comrade's last turn.

| Ending | Result |
| --- | --- |
| Finished | The answer, then the run line. |
| Partial answer: the last turn ended for a reason other than `stop`, usually `length`, the model's output token limit | A result, not an error, since partial text can be useful. Its first line says so: `[Comrade's answer is partial: its last turn ended with stopReason "length", the model's output token limit. It is not a final answer.]` |
| Timed out | An error. Its first line is `[Comrade timed out after 10m 0s and was stopped. Its last text follows. It is not a final answer.]`, then that text. With `output`, the first line ends `It is not a final answer, so it was not written to <file>.]` instead, and the file is left as it was. With no text: `Comrade timed out after 10m 0s and was stopped.` |
| Stopped with `Esc`, in the foreground where it cannot go on in the background | `Comrade #N stopped.` |

A truncated answer ends with `[Answer truncated: 2000 of 3000 lines (50.0KB of 58.6KB). Full answer: <file>]`. When its first line alone is over 50KB, the caller reads as much of that line as fits. When the whole answer cannot be saved, as on a full disk, the note says so and why in place of the file, and the truncated answer still comes back. With `output`, an answer whose first line alone is over 50KB comes back as the path and its size alone.

### In a codemode script

A codemode script reads the same as fields, in place of the text. `tools.comrade({ ..., wait: true })` resolves to:

| Field | What it holds |
| --- | --- |
| `number` | The comrade's number, which `to` takes. |
| `ending` | `finished`, `partial`, `timed out`, `failed`, or `stopped`, as the row says it. Only `finished` is a final answer. |
| `answer` | The comrade's last text in the run, whole: never truncated, and also when `output` wrote it to a file. An answer is one reply of the model's, so its output token limit bounds it. Empty when it said nothing. |
| `file` | The file holding the whole answer: `output`, or the copy saved beside the conversation when the answer was too long for the model. |
| `error` | Why the run failed or timed out, as its row says, or why `output` could not be written. |
| `cost`, `seconds` | What the run cost in US dollars, and how long it took. |

A run that failed, timed out, or was stopped still resolves, with its `ending`: Pi's codemode resolves a call on failure too when the tool returns its fields, so a script checks `ending` instead of catching. A call refused before any run, such as one naming an unknown model or a missing file, or a background run past the limit, rejects with the reason the model would read. A call without `wait` resolves at once to `{ number, background: true }`, and a steer to `{ number, steered: true }`. Pi hands the fields to the script only: the session keeps the text.

A comrade that a script starts is continued with `to`, and resumed after Pi exits, as one started directly. Pi saves the script's result in the session in place of each call's, so Comrade finds the comrade from its start entry (see [Follow-ups](#follow-ups)).

`tools.comrades({})` resolves to `{ running: [{ number, title, doing, cost, seconds }], ended: [{ number, title, ending, cost, seconds }] }`, `ended` being the runs whose answers are on their way, and with `stop` to `{ stopped, missing }`: the numbers it stopped, and those no running comrade had.

Both tools declare hints, with the meaning of MCP's tool annotations, for an extension that confirms calls before they run. `comrade` declares the cautious ones, which Pi also assumes of a tool that declares none: given `edit`, `write`, or `bash`, a comrade can do anything they can, and it reaches a model provider's API. `comrades` changes nothing but this Pi's runs, keeps a stopped comrade's conversation, and stopping a comrade twice does no more than once.

## Follow-ups

Each comrade's conversation is a Pi session file beside the caller's session. For the session `~/.pi/agent/sessions/<cwd>/<stamp>_<id>.jsonl`, comrade #3 is `<stamp>_<id>.comrades/comrade-3.jsonl`. When the caller's session is not saved, conversations go in `$TMPDIR/pi-comrades/<session id>/`. Comrade creates these directories readable by the user only. Pi's session lists ignore the subdirectory. A row never prints the file, but `pi --session <file>` opens it, and an expanded row reads what the comrade did from it.

A call with `to: N` runs Pi again on comrade #N's file, with `task` as the next message. The comrade still has its first task, its attached files, what it read, and what it answered, so the caller sends only the new message: a correction, a question about the answer, or the next step. The comrade keeps its model, thinking level, and tools unless the call passes others, which then become its own. It always runs in its own directory: Pi takes a conversation's directory from its file, whatever directory it is started in, so the follow-up runs there, with the trust that directory gets. `files`, `output`, and `timeout` apply to that run as usual.

A follow-up is a background run, whatever `wait` says. The call returns at once with the comrade's number, and the answer arrives as another `[comrade #N …]` delivery. Sending a comrade a message hands the work over. The limit on background runs applies. Where a background run cannot outlive the turn, as in print mode, the follow-up waits in the foreground and says so in its result, as any call that did not ask to wait does (see [Background runs](#background-runs)). The follow-up's row shows that run alone.

Comrade finds comrade #N on the current branch of the caller's session. When a call starts a run, Comrade adds a start entry to the session, which holds the comrade's number, its conversation, and its settings. Pi saves the entry with the branch and never sends it to the model, and the thread does not show it. A call's row holds the same details, but only a call made directly leaves a row: a call from a codemode script leaves the script's result instead. In a session saved before Comrade added start entries, a comrade is found from its row.

### After an interrupted run

A comrade whose last run was interrupted (stopped, timed out, or its Pi exited) first reads a note saying so, ahead of the new message. The row shows the message as the caller sent it, without the note. The note:

- Names the calls that had not finished cleanly. Pi gives a call it stops only an error result, so each may or may not have taken effect.
- Asks the comrade to check what they did before it repeats any that change files or run commands.
- Says how long ago the run stopped, if that is more than ten minutes, since files may have changed.

Comrade reads this from the end of the comrade's conversation. A run was interrupted when its task has no reply, or when its last reply asked for calls that did not all answer, ended in an error (Pi was retrying a failed request, or gave up), or was itself aborted. Pi stops a run in the middle of its calls by aborting them and then the reply it was about to request, so the calls named are those of the last reply that ran any.

### Refused follow-ups

A follow-up is refused, before anything starts, when:

- another live Pi runs comrade #N now, as its run record says;
- the comrade's Pi of an interrupted run still runs, though no live Pi hosts that run, as its run record says: a run started now would be a second Pi at work in one conversation;
- comrade #N is not on the current branch of the caller's session;
- comrade #N ran before comrades kept their conversations;
- its file is gone, or was never written to because the comrade failed before Pi started;
- `cwd` names a directory other than the comrade's own, which the refusal names: work in another directory takes a new comrade;
- the comrade's directory is gone.

Comrades are numbered across all branches of the session. A new comrade claims its number by creating its conversation file empty before Pi starts (Pi starts a session in an empty file as in a missing one), and a number whose file exists is skipped. A new comrade therefore never continues another's conversation, even with a session and its fork open side by side. Branches of the caller's session share their comrades' files: continuing comrade #N on two branches continues one conversation.

### Steers

A call with `to: N` while comrade #N runs sends `task` to it as a steer and starts no run. Pi queues the steer and gives it to the comrade once its current calls finish, before its next model request. The call returns once Pi has taken the steer, saying it was sent. The comrade's answer comes as it would have: from the call that started the run, or as a delivery.

- The steer reaches the comrade behind a line saying it came from the agent that started it. The line asks for a complete final answer covering the task and the steer: the comrade may have been finishing its answer when the steer arrived, and its last text is what comes back.
- Only `task` may be given. A running comrade's model, tools, files, directory, output, and timeout are fixed until its answer arrives.
- Its row is one line, `→ Comrade #N  <message>  sent`. Expanded, it shows the whole message.

Each steer goes as an RPC `prompt` with `streamingBehavior: "steer"`, so none is left in a queue that nothing reads. One that arrives while the comrade works joins that work, and Pi takes what is still queued before it settles. One that arrives as the comrade's Pi settles makes it work again, and Comrade waits for Pi's answer to every steer before it closes the comrade's standard input, so the run takes it in. A steer sent before the comrade's Pi has started is held, and sent once Pi has answered the task: of two prompts that reach Pi while it is idle, whichever Pi has ready first starts a run and the other joins it by its `streamingBehavior`, so a steer sent with the task could start the run in the task's place, and Comrade sends each prompt only once Pi has answered the one before. So is a steer to a resumed run whose Pi has yet to start (see [Reconciling](#reconciling)): the call returns once that Pi has taken it, or fails if the run ends without one. A steer that an extension in the comrade takes instead (Pi answers `handled`) is an error. So is one sent after the comrade has ended, which says its answer is on its way. `Esc` ends the wait for Pi to take a steer, not the comrade, and the steer may still reach it.

## Foreground runs

With `wait: true` the call waits until the comrade finishes, and its row shows the comrade's progress. Several waiting calls in one message run in parallel.

The wait never holds back a message for the caller. In the terminal, or under a client that holds Pi open, the call stops waiting as soon as one arrives:

- a message from the user, or one that a client or an extension sends as the user, while the caller works (Pi's `input` event, as a steer or a follow-up);
- a message that Pi already holds behind the caller's calls when the call starts (`hasPendingMessages`);
- another comrade's delivery.

The comrade then goes on as a background run, as if the call had not asked to wait. The call returns saying why, its row becomes a background start row, a script's call resolves as a background start does, and the answer arrives as a `[comrade #N …]` delivery. Elsewhere the call waits, since an answer that arrived later could not be delivered.

An interrupted wait never stops the comrade. When the caller's turn is aborted while the call waits, by `Esc` or a client's `abort`, the call returns at once, saying so, and the comrade goes on as a background run, as when a message arrives. Only `comrades` with `stop` stops it then. Where it cannot go on in the background, the abort stops it with `SIGTERM`, and with `SIGKILL` five seconds later if it has not exited. So does a call aborted before its comrade started.

Pi counts a foreground run's tokens and cost in the caller's session totals, from the usage its call's result carries, or for a call from a codemode script, from the script's result. `/session` lists them under `Tools/summaries`, where Pi puts the usage of tool results. A call that stops waiting carries none: its comrade's run is counted whole, as a background run's is, once it ends.

## Background runs

By default the call returns at once with the comrade's number, and the comrade runs in the background. When the run ends, its answer arrives as a `[comrade #N finished]` (or `failed`) delivery. A caller at work gets it as a steer: Pi gives it to the caller once its current calls end, before its next model request, so the caller can use it in the work it is doing. An idle caller gets it at once, and starts a turn to handle it. A delivery that waited until the caller stopped working would never reach a caller with more work to do before it stops, which then took the answer for lost and asked for it again.

A caller's turn ends as usual while its background runs go on, so `/reload` and anything else that waits for the turn is never held up. An answer that arrives once the turn has ended starts a new turn to handle it.

- **Listing and stopping.** `comrades` tells the caller the runs in progress by number and title, with what each is doing and its cost so far, and a total when there are several, since a run's cost joins the session's totals only once it ends. Under them, it names each run that has ended whose answer the session does not hold yet, as finished or failed with its answer on its way, so the caller never takes an answer queued behind its calls for lost. `comrades` with `stop: [N]` stops runs the caller no longer needs: the call waits for them to exit, and no delivery arrives for them. A stop entry in the session records the stop, also when a script made the call, so the session's next start does not resume them. `/comrades` puts the runs in progress at the end of the thread for you (see [Listings](#listings)), and `/comrades stop <n|all>` stops them. When you stop a comrade, the caller is told without a turn starting.
- **Limits.** At most four background runs go on at once, or as many as `PI_COMRADE_MAX_BACKGROUND` says, a whole number of at least 1. Any other value is told once, as a warning, and the limit stays four. A call that would start one more is refused, and says that a call with `wait: true` can still run. A background run's `timeout` still applies, and one that runs out is delivered as `failed`.
- **`/reload`.** Background runs keep going, and the reloaded extension delivers their answers, including any that finished during the reload.
- **Leaving the session.** Quitting Pi, `/new`, `/resume`, and `/fork` stop the runs and wait for their Pis to exit. Each Pi records the calls it interrupted as it stops. A run that ends only once the next session has started, as one whose Pi is slow to exit after answering can, still belongs to its own session: when that session next starts, it delivers the answer, or resumes the run if it was interrupted.
- **Print and JSON modes.** These exit when the turn ends, before a delivery could arrive, so every call there waits in the foreground, and one that did not ask to wait says so in its result.
- **RPC mode.** Pi's `agent_settled` tells an RPC client that Pi will not continue by itself, so a client may close Pi then, which would cut a background run off. In RPC mode every call therefore waits in the foreground, and one that did not ask to wait says so in its result, unless the client sets `PI_COMRADE_HOLD` to keep Pi open while background runs go on (see [Holding Pi open](#holding-pi-open)). Several waiting calls in one message still run in parallel.
- **Cost.** A background run's tokens and cost join the session's totals once it ends, however it ends, so the footer, `/session`, and the session file count them. Comrade adds them as a usage entry (Pi's `appendUsage`) of kind `comrade`, under the model the run asked for, before its answer is sent. A stopped run is counted as it stops, though no answer comes, and so is a run interrupted as its session is left. The entry's note names the comrade and the run, `comrade #3 · run <id>`, and Comrade adds no second entry for a run that the session holds on any branch. So an answer sent again, a `/reload`, or a resume never counts a run twice, and a run that resumes another counts only what it uses itself. When Pi exits before it has counted a run, as when it crashes, the session's next start counts what the comrade's conversation shows the run used, as it resumes the run, reports it lost, or continues the comrade. It reads the conversation's last 4 MB, as an expanded row does. While a run goes on, its cost is in no total: `comrades` and `/comrades` show it so far, and a client that holds Pi open reads it in the comrade status.

### Run records

Each run has a run record beside its conversation (`comrade-N.runs.json`). It holds:

- which Pi hosts the run, and the comrade's Pi;
- whether Pi has saved the run's task in the comrade's conversation;
- what the run sends: task, files, output, timeout;
- once it ends, a background run's answer, and what the run used itself, which the session counts once.

The answer is saved before it is sent. Pi holds a message that arrives while the caller works in memory until its current calls end, so an answer that Pi exits with first, or that `Esc` clears, would otherwise be lost. A run record goes once the caller's session holds the run's answer, or for a foreground run, once its call returns. An interrupted run's record goes when a later run resumes it or continues its comrade, or for a foreground run, when its session next starts. It stays while the comrade's Pi of that run still runs, so that no other run starts in its conversation meanwhile.

In the terminal, once the caller has settled and stayed idle for one second, saved answers that the session does not hold are sent again without starting a turn. An answer that `Esc` or Pi's dequeue key took from the queue is one. This happens only in the terminal, which clears the queue whenever it aborts a turn. An abort elsewhere, such as RPC's `abort`, leaves the answer queued for the next turn, so sending it again would deliver it twice. There, an answer that never arrived is delivered when the session next starts.

### Reconciling

When the session starts again, in the terminal or under a client that holds Pi open, Comrade reconciles each background run on the current branch that never answered, as its start entry or its row shows it, without starting a turn:

| The run | What happens |
| --- | --- |
| Its run record holds its answer. | The answer is delivered. |
| Another branch holds its answer. | The answer is delivered here too. |
| Another live Pi hosts it, or a run that resumed it, now. | It is left to that Pi, with a notice. |
| Its conversation shows that it answered: Pi exited before the answer came back. | The answer is delivered from the conversation, without running again. |
| It was interrupted within the last day. | It is resumed: see below. |
| It was interrupted longer ago, or cannot be resumed. | It is reported `lost` with the reason, and with `Continue it with to: N` when its conversation is saved. |

A resumed run continues in its conversation with its model, thinking level, tools, and directory, and with its call's `output` and `timeout`. If its task never reached the comrade, the task is sent again. Otherwise the comrade reads the note described in [After an interrupted run](#after-an-interrupted-run) and is asked to resume its task and end with its final answer. A `[comrade #N resumed]` message records this. The answer arrives as another `[comrade #N …]` delivery, which does start a turn. Expanded, that delivery shows what both runs did, with the note between them.

The session's start resumes a run at once, and never waits. From then on the run counts against the limit and in the comrade status, shows in its start row, and takes steers. The idle session stores its `[comrade #N resumed]` message at once, so the caller reads it ahead of whatever it is sent next.

The comrade's Pi of the interrupted run may still run, as it does for a moment after its host crashes. Two Pis must never work in one conversation, so the resumed run then waits for that Pi to exit before it starts its own, and says `starting` meanwhile:

- **The note.** That Pi records the calls it interrupted as it stops, so the note is built once it has exited. If that Pi answered before it exited, its answer is delivered and no Pi starts.
- **Steers.** A steer sent meanwhile is held, and reaches the run's Pi once it has started.
- **A session that ends first.** It stops the run as it stops any run. The session's next start resumes the run again, and waits again if that Pi still runs.
- **A Pi that never exits.** After 15 seconds the run ends as a `[comrade #N failed]` delivery, which names the process that still runs. The interrupted run's record stays, so `to: N` is refused until that process has exited (see [Refused follow-ups](#refused-follow-ups)). Comrade never signals that process, since another program may have taken its process id. While any process has that id, the comrade cannot be continued, and a new comrade takes the work.

A run cannot be resumed when its directory or an attached file is gone, or when it ran before comrades kept run records and its conversation shows no interruption. Runs are resumed up to the limit on background runs, four or `PI_COMRADE_MAX_BACKGROUND`, and the rest wait for the session's next start. Print and JSON modes end with their turn, and so may RPC mode without `PI_COMRADE_HOLD`, so nothing is resumed there, and such runs are left for a session that can. Saved answers are still delivered there. Comrade numbers stay unique across the session.

### Holding Pi open

A client that runs Pi in RPC mode, such as comrade, the MCP server, lets its agent run comrades in the background by keeping Pi open while they run. It sets these variables on the Pi it starts:

| Variable | Meaning |
| --- | --- |
| `PI_COMRADE_HOLD` | Any non-empty value. The client keeps this Pi open while its background comrades run, and reads them, and its foreground comrades, from the comrade status. |
| `PI_COMRADE_MAX_BACKGROUND` | How many background comrades run at once, a whole number of at least 1. Default 4. It applies in every mode. |

Under the hold, Comrade sends Pi's RPC `setStatus` request with `statusKey` `"comrade"` and a JSON object as its `statusText`:

```json
{"running":2,"usage":{"input":312000,"output":9000,"cacheRead":250000,"cacheWrite":0,"cost":0.31},"comrades":[{"number":3,"title":"Review parser error paths","doing":"Reading ~/project/src/lexer.ts:40-120","model":"anthropic/claude-opus-5-5:high","seconds":252,"cost":0.21,"state":"running","background":true,"pid":48213},{"number":4,"title":"List lexer exports","doing":"finished","model":"anthropic/claude-fable-5-1:low","seconds":62,"cost":0.08,"state":"answered","background":true},{"number":5,"title":"Check Safari focus ring","doing":"thinking","model":"anthropic/claude-opus-5-5:high","seconds":12,"cost":0.02,"state":"running","background":false,"pid":48377}]}
```

- **`running`** counts this Pi's background runs that go on, and those that have ended whose answer the session does not hold yet. A run leaves the count only once the session holds its answer. By then Pi's `agent_start` for the turn the answer starts, or the answer's `message_end` in a turn under way, is on standard output ahead of the status.
- **`usage`** sums the tokens, and the cost in US dollars, of every background run this Pi process has hosted, those still running included. It never goes down while the process lives. Pi's session stats also count each of these runs once it ends, from the usage entry Comrade adds (see [Background runs](#background-runs)). A client that totals what Pi's messages carry adds `usage` to that total. One that reads Pi's session stats, as `get_session_stats` gives them, or the usage entries in Pi's `entry_appended` events, already has each ended run there.
- **`comrades`** lists each comrade run that this Pi hosts now, in order of `number`: the background runs that `running` counts, and the foreground runs, which it does not. A run leaves the list when it leaves the count, once the session holds its answer. A foreground run leaves it when its call returns, or stays as a background run when its comrade goes on in the background (see [Foreground runs](#foreground-runs)). Each entry has these fields:

	| Field | Meaning |
	| --- | --- |
	| `number` | The comrade's number, `#N`. A comrade whose answer is on its way can be listed twice, that run then its next, when a call continues it meanwhile. |
	| `title` | Its title, or its task's first line when it has none. |
	| `doing` | One line. For a run at work, what it is doing, as the `comrades` tool lists it: `thinking`, `waiting 48s`, `Reading ~/x.ts`, or what its calls have come to. For an answered run, `finished` or `failed`. |
	| `model` | The model it asked for, as `provider/id`, with `:thinking` after it when the run sets a thinking level, `off` included. |
	| `seconds` | Whole seconds it has run, or ran, for an answered run. |
	| `cost` | US dollars it has cost so far. A foreground run's cost reaches the session's totals with its call's result, and is never in `usage`. A background run's is in `usage`, and reaches the session's totals as a usage entry once it ends. |
	| `state` | `running`, or `answered`: it has ended, and its answer is on its way to the session. |
	| `background` | `true` for a background run, `false` for a foreground run, which runs inside a `comrade` call. |
	| `pid` | The process ID of the comrade's own Pi while that process runs. It is absent before the process starts and once it has ended, so an answered run has none. |

- **When.** A status goes at once when `running` changes: at the first background start, as each run leaves the count, and with `0` as the last one leaves. Otherwise it goes when the usage or the list changes, or when a comrade's Pi writes anything, at most once every five seconds. The first status goes when a run is first counted or listed, so a foreground comrade alone sends one. A comrade at work therefore keeps the status coming, its `doing`, `seconds`, and `cost` with it. One that runs a long command with no output sends nothing meanwhile, so its `seconds` stand still until the next status.
- **Closing.** Close Pi only once it has settled and the last status said `"running":0`. An answer that arrives after Pi settled starts a turn, which the status waits for.
- **Shutdown.** Closing Pi's standard input stops the background comrades. Each gets `SIGTERM`, then `SIGKILL` five seconds later, and Pi waits for them for up to eight seconds, so they are gone before a client's `SIGTERM` at ten seconds. Where comrades ran, a status with `"running":0`, the final usage, and an empty list goes before Pi exits.
- **Restart.** A Pi started again on the same session resumes each interrupted run once, as [Reconciling](#reconciling) describes, and a Pi that starts while another runs the resumed run leaves it to that Pi. The session's start resumes them at once and holds up no command. Each `[comrade #N resumed]` message goes as the session starts, so the agent reads it before the client's first prompt. The first status counts every resumed run, also one that waits for the comrade's Pi of its interrupted run to exit, so `running` is not `0` while a run has yet to start.

## Rows

Rows are flat, as mirage draws its own, with no box behind them. They use mirage's green and red, not the theme's: both extensions take them from `shared/colours.ts`.

Collapsed, a row is one line: a glyph, `Comrade #N`, its title, what the run used that is not the caller's (another model, another directory), then its ending, cost, and time, and a caret.

```text
✓ Comrade #3  Review parser error paths  $0.71 · 12m 43s ▸
✓ Comrade #4  List lexer exports  claude-fable-5-2:high · in packages/lexer  $0.08 · 1m 2s ▸
✗ Comrade #5  Port tabs to motion  failed · $0.02 · 3.1s ▸
! Comrade #6  Draft migration guide  partial · $2.40 · 6m 11s ▸
✗ Comrade #7  Check Safari focus ring  stopped · $0.12 · 48.0s ▸
```

The header says how a run that did not finish went. Expanded, the row says why under its header, in full: Pi's error for a failure, the limit it ran past for a timeout, and the output limit for a partial answer. A stopped run gives no reason. A row without a title is named by the task's first line, dim.

A row checks the details it was saved with before it draws them. A call's row whose details are out of shape shows its result's text, as a refused call's does, and a delivery's row shows its message.

The title gives way so that the rest of the header always fits. Below 80 columns the model and directory go, and below 60 the cost. The header says nothing else about the run: its tools, turns, and tokens are in the run line the caller reads, and the conversation's file is never printed.

### In progress

A run in progress shows Pi's working spinner in the terminal's cyan, as mirage's rows do, and its clock ticks in whole seconds. Before its run starts, a call's row spins only while Pi works, so a call that a saved session holds without its result, as when Pi was killed during it, is still. Two lines follow its header and change in place, so the row keeps its height:

```text
⠋ Comrade #3  Review parser error paths  $0.31 · 4m 12s ▸
  ⠋ Reading ~/project/src/lexer.ts:40-120
  parseList swallows the error that parseBlock rethrows.
```

1. **What it is doing**, once it has lasted two seconds. That is the call in progress, as mirage names it, with the spinner, or mirage's line for the group when several are in progress (`⠋ Exploring 3 files`). Between calls, it is what the comrade waits on. Until something lasts, the line says what its calls have come to, as an ended row does (`✓ Read 10 files, ran 5 commands`), and only its counts change. So does it while the line below shows the words it writes or the title of its latest thought, rather than labelling them. Between quick calls a comrade waits, calls and runs many times a second, and a line that followed every change would flash. A retry shows at once. Once shown, a thing stays at least a second, so one that lasted just long enough does not flash by when it ends. A call held that way is drawn as it is now: its spinner keeps turning, and it shows `✓` once it ends. The waiting line of an expanded row and the line in the widget follow the same rules.
2. **What it said last.** The last complete sentence or line it wrote, in italics, without Markdown's marks, or the title of its latest thought (see [Thinking](#thinking)), whichever came last. Nothing else of its thinking shows here. A half-written sentence or title never shows: the line changes when one is complete. When it does not fit, the newest words win: earlier sentences on the line go first, and only a sentence too long by itself is cut. It stays through later turns, dimmer, until the comrade says more. Until it has said anything, the line has its tokens so far.

| What it waits on | While |
| --- | --- |
| `starting` | Pi loads, or a resumed run waits for the comrade's Pi of the interrupted run to exit. |
| `waiting` | A request is out and nothing has streamed back yet. After the first turn it says how long: `waiting 48s`. |
| `thinking`, `writing` | The reply streams. Streamed text updates the row at most every 250ms. |
| `calling edit` | The model writes a call's arguments. |
| `retrying · 1/3 · 529 overloaded` | Pi retries a failed request, in the warning colour. |
| `compacting its context` | Pi compacts the comrade's context. |

The tokens, `↑1.0k ↓2.0k`, are those of the finished messages plus the streaming one, in Pi's footer format (`805`, `7.2k`, `41k`), and always the provider's own counts: nothing is estimated. Providers count differently as they go. Google reports cumulative usage with every chunk, Anthropic reports the input at the start and the output at the end, and OpenAI and OpenRouter report only at the end. So `↑` appears once the provider has counted the input, and `↓` grows while a message streams only with a provider that counts along (once its count has moved past the token or two Anthropic reports at the start); with the rest it grows when each message ends.

The spinner costs no frame of its own while Pi's working indicator turns: a row reads its frame from the clock when Pi draws it (`shared/spinner.ts`). While Pi is idle, as when a background run goes on after the caller has finished, the rows turn once a second, with their clocks, since each frame draws the whole transcript. An expanded row still shows at once what its run says and does. A row drawn again builds nothing until its run has said or done more, or the theme has changed (`transcripts.ts`).

### Expanded

`Ctrl+O` expands every row, and a click expands or collapses one row, as on any call's row. Expanded, a row is the run in order: its task behind a bar, then what the comrade did, as Pi's transcript shows Pi's own work. That is what it said, its thinking when the thread shows thinking, the steers sent to it, and its calls.

```text
✓ Comrade #3  Review parser error paths  $0.71 · 12m 43s ▾

  │ Review the parser for unhandled errors.
  │ …
  … 4 more lines ▸

  Reading the parser first.

  ✓ Explored 3 files, ran 2 searches ▸

  parseList swallows the error that parseBlock rethrows. Fixing it.

  ✓ Edited ~/project/src/parser.ts +14 −3 ▸
  $ npm test -- parser ▸

  (the answer)
```

- **Calls.** Where mirage is loaded, mirage draws the comrade's calls, in groups by its own rules, as it draws Pi's. A click expands a group, a command shows on its own lines with how it exited (`(exit code: 1)`), an edit shows its diff, and a filename opens in inspector. Comrade asks for them over Pi's event bus (`shared/nested.ts`), so neither extension needs the other. They start collapsed whatever `Ctrl+O` says, so an expanded row reads at a glance. Without mirage, each call is one line in mirage's wording: `✓ Read ~/p`, `✓ Searched "TODO" in ~/p`, `$ npm test (exit code: 1)`, `✗ Read ~/q  ENOENT: no such file or directory`. A command of several lines shows its first and `…`.
- **Length.** An expanded row shows the latest 24 pieces of the run (its words, thinking blocks, and groups of calls) after `… N earlier ▸`, which a click expands. A task longer than six lines shows its first six and `… N more lines ▸`, which a click expands.
- **Thinking.** As the thread shows Pi's own: see [Thinking](#thinking).
- **Selection.** Where [`prose`](../prose/README.md) is loaded, a selection in a row is bounded to its text, as in Pi's own rows. Each line marks where its content starts, after the row's indents and the task's bar, and where it ends, before its caret. The lines of a wrapped task, reason, note, or thinking mark how they continue, so a copy joins them back. Comrade wraps plain text with Pi's `Text`, which prose wraps.
- **In progress.** An expanded row grows as the comrade works, and ends with what it waits on when that is not a call. To bound memory, the row keeps the run's messages without images, and each call's result up to its first 32,000 characters.
- **Ended.** The first time it is expanded, a row reads the run from the last 4 MB of the comrade's conversation, so a row from an earlier session expands the same. A run that ended before those 4 MB, a row from before comrades showed their work, and a row whose conversation was deleted show a summary of the run's calls instead, with the ones worth naming. A follow-up's row shows its own run, not the conversation before or after it.
- **Answer.** When the whole answer is in a file, the expanded row ends with `Full answer:` and its path. The row never shows the run line, or the first lines that tell the caller of a partial answer or a timeout: it shows the same facts in its own places.

### Thinking

An expanded row shows a comrade's thinking as the thread shows Pi's own, by `hideThinkingBlock`, which `Ctrl+T` toggles:

- **Hidden**, thinking takes no lines, and separates no calls: mirage groups the calls around it as if it were not there, as it does Pi's own hidden thinking.
- **Shown**, each thinking block is drawn where it came, as Markdown in Pi's style for thinking, and separates the calls before and after it, as visible thinking does in Pi's transcript. Each block is one of the row's 24 pieces.

`Ctrl+T` redraws the rows on screen at once, their groups with them. Pi does not tell extensions that it changed, so a row reads the setting as it is drawn, once per frame however many rows draw.

A running row's second line says the title of the comrade's latest thought, whatever the setting, as it says a complete sentence the comrade wrote, whichever came last. Some models stream their thinking as summaries, each a title alone on a line in bold, then its paragraphs. Gemini does, a thought every few seconds:

```text
**Charting Bipartite Cycles**

I'm now focusing on counting labeled 2-regular bipartite graphs…
```

No API marks a title: a thought's title is a line that is wholly bold, and it shows once its line is complete. The line never shows the thinking's words, nor thinking without titles, such as Anthropic's summaries.

### Background runs' rows

The start row of a background run is one line. It spins, with its cost and clock, while the run goes on, and becomes dim history once the run has ended, saying how it went once the session holds the answer. Expanded while the run goes on, it shows the task and the work so far, also after `/reload`. The delivery looks like a finished foreground row. It shares its `#N` and title with the start row, repeats the task, and expanded, shows what the comrade did.

```text
⠋ Comrade #12  Glide indicators  background · $1.20 · 3m 2s ▸
↗ Comrade #12  Glide indicators  background · finished ▸
✓ Comrade #12  Glide indicators  $3.00 · 7m 40s ▸
```

A widget above the editor shows the runs in progress, in the terminal only, one column in as Pi's own lines are. Each run has one line: its number and title in columns, what it is doing, then its cost and clock at the right. A run that has ended keeps its line, saying its answer is queued, until the session holds the answer. Stopped runs leave at once, and the widget goes when it is empty. Its clocks tick once a second. It has no spinner, so Pi's own stays the only animation near the editor. Below 70 columns, what each run is doing goes first, then the title shrinks and goes, then the cost. The clock stays.

```text
 • #12  Glide indicators   Edited ~/x-govuk-ui/packages/core/src/tabs.tsx +12 −4   $1.20 · 3m 2s
 • #13  Small fixes        waiting 48s                                             $0.40 · 3m 1s
 ✓ #14  Audit bundle size  finished · answer queued                                $0.90 · 2m 10s
```

### Other rows

```text
→ Comrade #12  Glide indicators  "Keep the reduced-motion guard on every indicator"  sent ▸
↻ Comrade #12  Glide indicators  resumed ▸
✗ Comrade #9  Compare token sets  lost
  Not resumed: it stopped 25h 0m 3s ago. Continue it with to: 9.
```

A steer's row names the comrade by its title and expands to the whole message. A resumed run's message expands to the note the comrade read. A lost run's message says why, and how to continue the comrade when that is possible.

### Listings

A listing shows the background runs in progress at one moment, each as its start row. `/comrades` adds one at the end of the thread, and so does each `comrades` call the caller makes.

Only the newest listing follows its runs: each row spins while its run goes on, then says how the run ended. A run resumed since, after Pi exited, is still the one its row follows. An older listing shows how its runs stood when it was made, so checking again repeats nothing that moves. An older listing of one run is that run's row, dim, with its cost and clock then. An older listing of several runs is one line, saying what each was doing then and how long any wait had lasted, which a click expands to their rows as they stood.

```text
· Comrades #8, #9  #8 thinking · #9 calling bash · $21.59  ▸
⠋ Comrade #8  Implement bridges and operations  background · $8.89 · 31m 37s ▸
⠋ Comrade #9  Implement one runner lifecycle  background · $12.70 · 31m 37s ▸
```

Once the runs have ended, the newest listing says how:

```text
↗ Comrade #8  Implement bridges and operations  background · finished ▸
↗ Comrade #9  Implement one runner lifecycle  background · stopped ▸
```

- **Expanding.** A click expands or collapses one row, which then shows the task and, while the run goes on, the work so far. `Ctrl+O` expands or collapses every row and forgets the clicks. A blank line separates an expanded row from the rows beside it.
- **`/comrades`.** It adds a session entry that Pi draws and saves but never sends to the model, so it costs no tokens and the caller never sees it. It is drawn again after `/reload` and `/resume`. While the caller is writing a reply, Pi puts the entry just above that reply. When the last thing in the thread is already a listing, it adds nothing: that listing follows the runs. With no background runs, `/comrades` says `No background comrades running.` and adds nothing. Outside the terminal, it lists the runs as text.
- **A `comrades` call.** The caller reads the listing [Background runs](#background-runs) describes, as text. The row is drawn from the call's details, which the model never reads. A call with `stop` shows `Stopping comrade #N` while it waits, then each run it stopped and how it ended, and under them any number that no comrade had. A stop is not a listing: it never makes an older listing stop following its runs.
- **Checking less.** The `comrades` tool tells the caller there is no need to check: each answer arrives by itself, between its calls while it works, or in a new turn if it has finished. A background start tells it the same.

## Architecture

`index.ts` wires the parts together and listens to Pi's session events. Each part is one module:

| Module | What it owns |
| --- | --- |
| `tool.ts` | The `comrade` tool: its parameters, what running it does, and how a steer reaches a comrade. |
| `request.ts` | Turning the caller's arguments into a run request, and refusing what the comrade could not use. |
| `run.ts` | One run: the comrade's Pi, its event stream folded into progress, and its ending. |
| `answer.ts` | What the caller reads of a run, as text, or as fields in a script. |
| `conversation.ts` | Where a conversation is kept, and what a later run needs to continue it. |
| `runs.ts` | Run records. |
| `resume.ts` | A run as its conversation shows it: interrupted, with the calls that may have taken effect, or finished. |
| `background.ts` | Jobs: the background runs in progress in this Pi. |
| `status.ts` | The comrade status, which a client that holds Pi open reads: the count, the usage, and each comrade. |
| `outbox.ts` | Delivering a background run's answer into the session, at least once. |
| `usage.ts` | Counting what each background run used in the caller's session, once. |
| `reconcile.ts` | Reconciling at session start. |
| `rows.ts` | What each row shows, listings included, and keeping the rows in progress turning. |
| `view.ts` | How a row looks. |
| `transcripts.ts` | What each run did, for its row, built as the run's messages arrive. |
| `thoughts.ts` | What counts as a titled thought, which a running row says. |
| `work.ts` | What a comrade did, folded into counts by kind and the calls worth naming. |
| `details.ts` | Run details: what the session keeps of each row, and the entries that record each run's start and each stop. |
| `widget.ts` | The widget above the editor. |
| `pi.ts`, `session.ts` | The Pi a comrade runs and the watch on its host, and what every part knows of the open session. |

See [development and tests](../README.md) for test instructions.
