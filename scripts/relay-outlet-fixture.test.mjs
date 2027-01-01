import assert from "node:assert/strict";
import { test } from "node:test";
import { withWorkspaceOutlet } from "./relay-outlet-fixture.ts";

test("preserves the first trial error when the Host is still waiting for its configuration", async () => {
  const interrupted = new Error("Stopped before pairing");
  await assert.rejects(
    withWorkspaceOutlet(Buffer.alloc(0), async () => {
      throw interrupted;
    }),
    (error) => {
      assert(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0], interrupted);
      assert.match(error.errors[1].message, /Isolated test Host exited with code 1/);
      return true;
    },
  );
});
