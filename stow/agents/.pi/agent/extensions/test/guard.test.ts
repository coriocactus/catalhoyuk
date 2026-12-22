// A row whose drawing throws: Pi goes on, the row keeps what it showed, and one warning says so.
import assert from "node:assert/strict";
import { test } from "node:test";
import { undrawn } from "./fake-pi.ts";
import { load } from "./pi.ts";

const { drawingFailed, Guard } = await load<typeof import("../shared/guard.ts")>(
  "../shared/guard.ts",
  import.meta.url,
);

test("a row that throws keeps its last lines, says why without any, and comes back", () => {
  const failures: unknown[] = [];
  const guard = new Guard((error) => failures.push(error));
  const lines = ["the row"];
  const broken = () => {
    throw new Error("the runtime\nis \x1b[31mstale");
  };
  assert.equal(
    guard.lines(80, () => lines),
    lines,
    "the same array, which Pi compares by identity",
  );
  assert.equal(guard.lines(80, broken), lines);
  assert.deepEqual(guard.lines(60, broken), ["Row not drawn: the runtime is stale"]);
  assert.equal(guard.lines(10, broken)[0]?.includes("stale"), false, "cut to a narrow terminal");
  assert.equal(failures.length, 3);
  assert.deepEqual(
    guard.lines(60, () => ["drawn again"]),
    ["drawn again"],
  );
});

test("only the first failure is told, however many frames a row fails in", () => {
  const told: string[] = [];
  const failed = drawingFailed((message) => told.push(message));
  failed(new Error("no theme"));
  failed(new Error("no width"));
  assert.equal(told.length, 1);
  assert(undrawn(told[0] ?? ""));
  assert.match(told[0] ?? "", /^Pi [\d.]+: a row could not be drawn, .*: no theme\. Run npm /u);
});
