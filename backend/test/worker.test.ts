import { describe, expect, it, vi } from "vitest";
import { PublishWorker } from "../src/worker/worker";
import { makePost, silentLogger } from "./helpers";

function setup(queue: ReturnType<typeof makePost>[], stuck: ReturnType<typeof makePost>[] = []) {
  const posts = {
    claimNextDue: vi.fn(async () => queue.shift() ?? null),
    failStuck: vi.fn(async () => stuck),
  };
  const publisher = { process: vi.fn(async () => {}) };
  const worker = new PublishWorker({
    posts,
    publisher,
    logger: silentLogger,
    pollIntervalMs: 1000,
    processingTimeoutMs: 600_000,
  });
  return { worker, posts, publisher };
}

describe("PublishWorker.tick", () => {
  it("publishes every due post", async () => {
    const { worker, publisher } = setup([makePost({ id: 1 }), makePost({ id: 2 })]);
    await worker.tick();
    expect(publisher.process).toHaveBeenCalledTimes(2);
  });

  it("fails stuck posts before claiming new ones", async () => {
    const { worker, posts } = setup([], [makePost({ id: 9 })]);
    await worker.tick();
    expect(posts.failStuck).toHaveBeenCalledWith(600_000, expect.stringContaining("not retried"));
  });

  it("keeps going when one post throws", async () => {
    const { worker, publisher } = setup([makePost({ id: 1 }), makePost({ id: 2 })]);
    publisher.process.mockRejectedValueOnce(new Error("db down"));
    await worker.tick();
    expect(publisher.process).toHaveBeenCalledTimes(2);
  });

  it("survives a database error while polling", async () => {
    const { worker, posts } = setup([]);
    posts.failStuck.mockRejectedValueOnce(new Error("connection refused"));
    await expect(worker.tick()).resolves.toBeUndefined();
  });
});
