// The session fixture's own end: nothing Pi does once a session has quit brings its folder back.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { startSession } from "./session.ts";

test("a session's folder stays gone when Pi reads its models again after the test's end", async (t) => {
  const { session, cwd } = await startSession(t);
  // A test's hooks run in the order they were registered, so this one runs after the session's end.
  t.after(async () => {
    // Pi does this by itself, without waiting, each time a provider is registered.
    await session.modelRuntime.refresh({ allowNetwork: false });
    assert(!existsSync(dirname(cwd)), "its folder is gone");
  });
});
