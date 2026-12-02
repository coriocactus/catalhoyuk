// A test's end, shared by its fixtures: what the test started ends, then its folders are removed.
import type { TestContext } from "node:test";

type Step = () => unknown;

export interface End {
  /** Each ends something the test started, such as a session, and resolves once it has ended. */
  first: Step[];
  /** Each runs once every `first` step has ended, as removing a folder does. */
  last: Step[];
}

const ends = new WeakMap<TestContext, End>();

/**
 * What a test's end does, for every fixture the test uses: each step of `first`, in order and
 * waited for, then each step of `last`. Node runs a test's `after` hooks in the order they were
 * registered. A fixture that removed its folder in a hook of its own would remove it while what a
 * later fixture started still wrote there, which creates the folder again. A step that fails does
 * not keep the others from running.
 */
export function atEnd(t: TestContext): End {
  const known = ends.get(t);
  if (known) {
    return known;
  }
  const end: End = { first: [], last: [] };
  ends.set(t, end);
  t.after(async () => {
    const failures: unknown[] = [];
    for (const steps of [end.first, end.last]) {
      for (const step of steps) {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "the test's end failed");
    }
  });
  return end;
}
