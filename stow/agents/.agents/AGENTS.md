# Ground rules for agents

These rules apply in every project. A project's own AGENTS.md adds to them, and wins where the two differ.

## Make changes in a jj workspace

The user and other agents may work in the same folder at the same time. In a jj repository, before you change any file, create a jj workspace of your own. A task that only reads needs no workspace.

1. Pick a short name for the change, such as `task-model`.
2. Create the workspace next to the project's folder, named after the folder and the change.

	```sh
	jj workspace add ../<folder>-task-model
	```

3. Do all of the work in that workspace. Your shell may start each command in the project's folder, so put `cd ../<folder>-task-model &&` in front of every command, and give file tools paths inside the workspace.

Always work in your own workspace. Never change files in the shared copy, which the user and other agents use. When the work is ready, merge it.

Use jj for every change to history. In a repository that jj shares with git, do not run `git commit`, `git branch`, `git checkout`, or `git worktree`. In a repository without jj, follow the project's own rules.

## Search from a known folder

Search for files from the project's folder, or from a specific folder that you know holds them. Never search recursively from the home folder, or from any other folder wider than the one you need.

## Check the change before you commit

- Run the project's formatter, linter, and tests, as its docs say, and fix what they find.
- Do not run checks that cost money, such as tests against a paid model, unless the user asks.
- Run only one full test suite or load test on the machine at a time. Several at once overload it and cause timeouts.
- Run a check as soon as it is your turn. Do not wait or poll for the machine's load to drop first.
- Do not run a check again for the same change unless something changed.

## Do not hard-code

- Keep values that belong to the user or to one machine out of code, tests, docs, and defaults. Put them in the user's settings, and use neutral examples in the repository.
- Use another tool only through the commands, interfaces, and files that it publishes. Do not load its internal files by path, and do not copy values from its code.

## Write short commit messages in Conventional Commits style

Commit as you go: 
- Break work down into incremental commits on top of each other. 
- We don't want anything too small, but we don't want one mega commit either. 
- We want to prioritize each commit shipping incremental work that is reviewable. 
- Commit each incremental change on its own with `jj commit -m` as soon as it passes its checks, not in one batch at the end. 

Write the message in this form:

```
<type>(<scope>): <summary>
```

Use this form even where a repository's older commits use another style.

- Type: `feat` for a new feature or behavior, `fix` for a bug fix, `docs` for docs and comments only, `test` for tests only, `refactor` for a code change that keeps the behavior, `perf` for a change that makes it faster, `build` for the build and its dependencies, and `chore` for anything else.
- Scope: the part of the repository that the change is in, from the project's own list if it has one. Leave the scope out when the change spans several parts.
- Summary: start with a verb in the imperative and in lowercase, such as "add", not "added" or "adds". Do not end with a period.
- Length: keep the first line to 50 characters or fewer.
- Body: leave it out. Add one only when the diff cannot show why the change is needed, in three lines or fewer, wrapped at 72 characters.
- Content: say what the change does and why. Tell no backstory, such as a review, a round of fixes, or the session that led to it. Name no reviewer, model, or tool that played a part, and add no `Co-authored-by` or `Generated with` lines.
- Breaking changes: put `!` after the type or the scope when the change breaks a config file, a public interface, or an API between parts of the system.

## Remove the workspace when you finish

Do not leave a workspace behind. Your commits stay in the repository after the workspace is gone.

1. Commit all of the work.
2. Check that `jj status` in the workspace says "The working copy has no changes."
3. In the project's folder, forget the workspace and delete its folder. jj names the workspace after its folder.

	```sh
	jj workspace forget <folder>-task-model
	rm -rf ../<folder>-task-model
	```

4. Merge the work when it is ready: rebase your commits onto main for a linear history, with no merge commits, and move main to the last one. If another agent reviews and merges your work, leave main to it. Tell the user the change ID of each commit. Do not push unless you are told to.

## Start every file with a short summary

Open each file you create or change with one plain sentence that says what the file is for. Tools that list a project show that sentence next to the file's name.

- Rust: a `//!` comment at the top.
- Python: the module docstring.
- Shell and other scripts: a comment on the line after the shebang.
- Markdown: the first heading.
- `package.json`, `Cargo.toml`, and `pyproject.toml`: the `description` field.

Keep the first sentence short, under 80 characters if you can, because the list shows only that. Skip files that cannot hold a comment, such as JSON data, lock files, and generated files.

## Write docs and comments in plain English

- Keep each doc in one Diátaxis mode: a tutorial, a how-to guide, reference, or explanation.
- Write short sentences to the reader as "you". Do not use semicolons, dashes as punctuation, or Latin abbreviations.
- Treat tool descriptions, help text, and messages that users read as product text. Change them only when the behavior changes.
- Write what a command prints, such as its status, progress, and errors, in the project's own output style. Use short phrases there, not sentences, and keep whole sentences for what needs explaining. The rules above for prose do not apply to it.
- Write a rule or an instruction for agents in general terms, so that it holds wherever it applies. Leave out narrow examples, quoted phrases, named systems and folders, and exceptions that nobody asked for. An agent repeats a quoted phrase word for word, and reads an example as the whole rule.
