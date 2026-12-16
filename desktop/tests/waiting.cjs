// Offline check for the dialog tracker behind the pet's "waiting" mood.
// Run from desktop: node tests/waiting.cjs
const assert = require("node:assert/strict");
const { createWaiting } = require("../waiting.cjs");

(async () => {
  const changes = [];
  const waiting = createWaiting(flag => changes.push(flag));

  // Two overlapping dialogs (e.g. pick a folder, then confirm using it) stay
  // waiting until the last one closes.
  let closeA, closeB;
  const a = waiting.whileWaiting(() => new Promise(resolve => (closeA = resolve)));
  assert.deepEqual(changes, [true]);
  assert.equal(waiting.open, 1);
  const b = waiting.whileWaiting(() => new Promise(resolve => (closeB = resolve)));
  assert.deepEqual(changes, [true]);
  assert.equal(waiting.open, 2);
  closeB("b");
  assert.equal(await b, "b");
  assert.deepEqual(changes, [true]);
  assert.equal(waiting.open, 1);
  closeA("a");
  assert.equal(await a, "a");
  assert.deepEqual(changes, [true, false]);
  assert.equal(waiting.open, 0);

  // A dialog that rejects (e.g. an aborted confirmation) still closes the mood.
  await assert.rejects(
    waiting.whileWaiting(async () => {
      throw new Error("aborted");
    }),
    /aborted/,
  );
  assert.deepEqual(changes, [true, false, true, false]);
  assert.equal(waiting.open, 0);

  // A synchronous failure inside the task also clears the mood.
  await assert.rejects(
    waiting.whileWaiting(() => {
      throw new Error("sync failure");
    }),
    /sync failure/,
  );
  assert.deepEqual(changes, [true, false, true, false, true, false]);
  assert.equal(waiting.open, 0);

  // Values from the dialog pass through.
  assert.equal(await waiting.whileWaiting(async () => 7), 7);
  assert.deepEqual(changes, [true, false, true, false, true, false, true, false]);

  console.log("Passed waiting state tracking for overlapping and failing dialogs.");
})();
