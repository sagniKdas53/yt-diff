import { assert, assertEquals } from "std/assert/mod.ts";
import { DownloadQueue } from "../src/handlers/pipeline/download-queue.ts";

/** Lets queued microtasks run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Enqueues ids and records the order they are handed a slot. */
function track(queue: DownloadQueue, ids: string[], front = false) {
  const started: string[] = [];
  const results = new Map<string, boolean>();
  for (const id of ids) {
    void queue.enqueue(id, { front }).then((granted) => {
      results.set(id, granted);
      if (granted) started.push(id);
    });
  }
  return { started, results };
}

Deno.test("queue - jobs start in order", async () => {
  const queue = new DownloadQueue(1);
  const { started } = track(queue, ["a", "b", "c"]);
  await tick();
  assertEquals(started, ["a"]);
  assertEquals(queue.order(), ["b", "c"]);
  queue.release();
  await tick();
  queue.release();
  await tick();
  assertEquals(started, ["a", "b", "c"]);
  assertEquals(queue.active, 1);
});

Deno.test("queue - move up swaps with the job ahead", () => {
  const queue = new DownloadQueue(0);
  track(queue, ["a", "b", "c"]);
  assert(queue.move("c", "up"));
  assertEquals(queue.order(), ["a", "c", "b"]);
  assert(queue.move("a", "down"));
  assertEquals(queue.order(), ["c", "a", "b"]);
  assert(queue.move("b", "top"));
  assertEquals(queue.order(), ["b", "c", "a"]);
  assert(queue.move("b", "bottom"));
  assertEquals(queue.order(), ["c", "a", "b"]);
});

Deno.test("queue - the first job can't move up", () => {
  const queue = new DownloadQueue(0);
  track(queue, ["a", "b"]);
  assertEquals(queue.move("a", "up"), false);
  assertEquals(queue.move("a", "top"), false);
  assertEquals(queue.move("b", "down"), false);
  assertEquals(queue.move("nobody", "up"), false);
  assertEquals(queue.order(), ["a", "b"]);
});

Deno.test("queue - a removed job never takes a slot", async () => {
  const queue = new DownloadQueue(1);
  const { started, results } = track(queue, ["a", "b", "c"]);
  await tick();
  assert(queue.remove("b"));
  await tick();
  // Its caller hears at once, not when its turn would have come.
  assertEquals(results.get("b"), false);
  queue.release();
  await tick();
  assertEquals(started, ["a", "c"]);
  assertEquals(queue.remove("b"), false);
});

Deno.test("queue - a job sent to the front goes ahead of the line, not of a running job", async () => {
  const queue = new DownloadQueue(1);
  const { started } = track(queue, ["running", "b", "c"]);
  await tick();
  void queue.enqueue("resumed", { front: true }).then((granted) => {
    if (granted) started.push("resumed");
  });
  await tick();
  assertEquals(started, ["running"], "the running job keeps its slot");
  assertEquals(queue.order(), ["resumed", "b", "c"]);
  queue.release();
  await tick();
  assertEquals(started, ["running", "resumed"]);
});

Deno.test("queue - a held job keeps its place and is skipped", async () => {
  const queue = new DownloadQueue(1);
  const { started } = track(queue, ["a", "b", "c"]);
  await tick();
  assert(queue.hold("b"));
  assertEquals(queue.hold("b"), false, "already held");
  assert(queue.isHeld("b"));
  queue.release();
  await tick();
  assertEquals(started, ["a", "c"]);
  assertEquals(queue.order(), ["b"]);
  assert(queue.unhold("b"));
  queue.release();
  await tick();
  assertEquals(started, ["a", "c", "b"]);
});

Deno.test("queue - an id can't wait twice", async () => {
  const queue = new DownloadQueue(0);
  void queue.enqueue("a");
  assertEquals(await queue.enqueue("a"), false);
  assertEquals(queue.order(), ["a"]);
});

Deno.test("queue - every change is reported, and a failing listener can't break the line", async () => {
  const queue = new DownloadQueue(1);
  let changes = 0;
  queue.onChange(() => {
    changes++;
  });
  queue.onChange(() => {
    throw new Error("boom");
  });
  const { started } = track(queue, ["a", "b"]);
  await tick();
  queue.move("b", "up");
  queue.release();
  await tick();
  assertEquals(started, ["a", "b"]);
  assert(changes >= 3);
});
