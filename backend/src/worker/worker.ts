import type { Logger } from "../logger";
import type { Post } from "../repositories/posts";

export interface WorkerDeps {
  posts: {
    claimNextDue(): Promise<Post | null>;
    failStuck(olderThanMs: number, message: string): Promise<Post[]>;
  };
  publisher: { process(post: Post): Promise<void> };
  logger: Logger;
  pollIntervalMs: number;
  processingTimeoutMs: number;
  batchSize?: number;
}

export const INTERRUPTED_MESSAGE =
  "Publishing was interrupted (worker stopped mid-request). LinkedIn may or may not have published it, so it was not retried (to avoid a duplicate). Check your LinkedIn feed.";

/** Polls the database for due posts and publishes them one at a time. */
export class PublishWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopping = false;
  private currentTick: Promise<void> | null = null;
  private readonly log: Logger;

  constructor(private readonly deps: WorkerDeps) {
    this.log = deps.logger.child({ component: "worker" });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.log.info({ pollIntervalMs: this.deps.pollIntervalMs }, "Worker started");
    this.schedule(0);
  }

  /** Stops polling and waits for the post being published (if any) to finish. */
  async stop(): Promise<void> {
    this.running = false;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.currentTick;
    this.log.info("Worker stopped");
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.currentTick = this.tick().finally(() => {
        this.currentTick = null;
        this.schedule(this.deps.pollIntervalMs);
      });
    }, delayMs);
  }

  /** One polling round. Public so tests can drive it directly. */
  async tick(): Promise<void> {
    const { posts, publisher } = this.deps;
    try {
      const stuck = await posts.failStuck(this.deps.processingTimeoutMs, INTERRUPTED_MESSAGE);
      for (const post of stuck) {
        this.log.error({ postId: post.id }, "Post was stuck in processing; marked failed");
      }

      const batchSize = this.deps.batchSize ?? 10;
      for (let i = 0; i < batchSize && !this.stopping; i++) {
        const post = await posts.claimNextDue();
        if (!post) break;
        try {
          await publisher.process(post);
        } catch (err) {
          // e.g. the database went away mid-update. The post stays "processing"
          // and is failed later by failStuck(); it is never posted twice.
          this.log.error({ postId: post.id, err }, "Unexpected error while publishing");
        }
      }
    } catch (err) {
      this.log.error({ err }, "Worker poll failed");
    }
  }
}
