import { watch } from "node:fs";
import { access, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { notificationSchema } from "../shared/contracts";
import { atomicJson, boundedJson, type NotificationService } from "./notifications";

/** How long directory events settle before a scan, so one save is read once, after it completes. */
const SETTLE_MS = 75;
/** Scan cadence on filesystems that cannot report directory changes. */
const FALLBACK_INTERVAL_MS = 1000;

/**
 * Delivers the notifications an external skill writes into `inbox/<requestId>.json`, answering each
 * with `receipts/<requestId>.json`. The directory is watched, so an idle inbox costs nothing.
 */
export class NotificationInbox {
  private done = new Set<string>();
  private scanning?: Promise<void>;
  private rerun = false;
  private watcher?: ReturnType<typeof watch>;
  private fallbackTimer?: ReturnType<typeof setInterval>;
  private settle?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** Next backoff delay after a failed round: doubles per failure, capped, reset by a successful round. */
  private retryDelay = SETTLE_MS;
  /** True while a continuous failure streak is being retried; throttles logging to one line per streak. */
  private failing = false;
  /** Request/completion counters: each accepted scan() gets a ticket; a round covers the tickets issued before it started. */
  private requests = 0;
  private covered = 0;
  private waiters: Array<{ ticket: number; resolve: () => void; reject: (error: unknown) => void }> = [];
  private stopped = false;
  constructor(private root: string, private service: NotificationService) {}
  async start(): Promise<void> {
    await mkdir(join(this.root, "inbox"), { recursive: true });
    await mkdir(join(this.root, "receipts"), { recursive: true });
    await this.scan();
    if (this.stopped) return;
    try {
      this.watcher = watch(join(this.root, "inbox"), { persistent: false }, () => this.settleScan());
      this.watcher.on("error", error => this.fallback(error));
    } catch (error) { this.fallback(error); }
  }
  private settleScan(): void {
    clearTimeout(this.settle);
    // scan() reports failures itself (throttled per failure streak) and drives the backoff rescan;
    // this catch only keeps the timer's rejection handled.
    this.settle = setTimeout(() => { void this.scan().catch(() => {}); }, SETTLE_MS);
  }
  /** Keeps the skill transport working where directory events are unavailable, at the cost of a slow scan. */
  private fallback(error: unknown): void {
    this.watcher?.close(); this.watcher = undefined;
    if (this.stopped || this.fallbackTimer) return;
    console.error("[plan-checklist] 无法监听通知目录，改为定时扫描：", error instanceof Error ? error.message : String(error));
    this.fallbackTimer = setInterval(() => { void this.scan().catch(() => {}); }, FALLBACK_INTERVAL_MS);
    this.fallbackTimer.unref();
  }
  /**
   * Scans the inbox, coalescing concurrent requests without losing any and without cascading rounds:
   * a request that arrives while a scan is in flight marks the loop to run again and waits for the
   * round that covers its own ticket, never starting a scan itself. A failed round is an explicit
   * event: it is reported to its caller (one log line per failure streak) and drives bounded-backoff
   * rescans until a round succeeds or the inbox is disposed, so a transient filesystem error never
   * strands a notification until the next one arrives. The scan ends synchronously with the loop
   * exit, so a continuation calling scan() right after a settlement always starts a fresh round.
   */
  scan(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const ticket = ++this.requests;
    if (this.scanning) {
      this.rerun = true;
      return new Promise<void>((resolve, reject) => { this.waiters.push({ ticket, resolve, reject }); });
    }
    // A fresh scan supersedes any pending backoff rescan; the backoff state survives until success.
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    const run = async (): Promise<void> => {
      try {
        do {
          this.rerun = false;
          const coverUpTo = this.requests;
          try {
            await this.drain();
          } catch (error) {
            this.covered = coverUpTo;
            this.settleWaiters({ ok: false, error });
            if (!this.failing) { this.failing = true; console.error("[plan-checklist] inbox:", String(error)); }
            this.scheduleRetry();
            // Tickets that arrived during the failed round stay for the retry round (or dispose).
            throw error;
          }
          this.covered = coverUpTo;
          this.settleWaiters({ ok: true });
          // A dispose-truncated streak is not a recovery: only log while still running.
          if (this.failing && !this.stopped) {
            this.failing = false; this.retryDelay = SETTLE_MS;
            console.log("[plan-checklist] inbox: 扫描已恢复");
          }
        } while (!this.stopped && (this.rerun || this.waiters.some(w => w.ticket > this.covered)));
      } finally {
        // Clear in the same synchronous segment as the loop exit, before any reaction microtask:
        // a settled waiter's continuation (or a caller resuming after `await scan()`) must never
        // see a stale scanning and register a ticket that no round would cover.
        this.scanning = undefined;
      }
    };
    this.scanning = run();
    return this.scanning;
  }
  /** Answers the coalesced requests whose covering round has settled; later tickets keep waiting. */
  private settleWaiters(outcome: { ok: true } | { ok: false; error: unknown }): void {
    const remaining: Array<{ ticket: number; resolve: () => void; reject: (error: unknown) => void }> = [];
    for (const waiter of this.waiters) {
      if (waiter.ticket > this.covered) { remaining.push(waiter); continue; }
      if (outcome.ok) waiter.resolve(); else waiter.reject(outcome.error);
    }
    this.waiters = remaining;
  }
  /** Bounded backoff rescan after a failed round: SETTLE_MS doubling up to FALLBACK_INTERVAL_MS. */
  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, FALLBACK_INTERVAL_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopped) return;
      void this.scan().catch(() => {}); // failure reporting is throttled inside scan()
    }, delay);
    this.retryTimer.unref();
  }
  private async drain(): Promise<void> {
    const files = await readdir(join(this.root, "inbox"));
    const pending: Array<{ file: string; message: ReturnType<typeof notificationSchema.parse> }> = [];
    for (const file of files.sort()) {
      if (this.stopped) return;
      if (!/^[0-9a-f-]{36}\.json$/i.test(file) || this.done.has(file)) continue;
      const receiptPath = join(this.root, "receipts", file);
      try { await access(receiptPath); this.done.add(file); continue; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      const requestId = file.slice(0, -5);
      try {
        const m = notificationSchema.parse(await boundedJson(join(this.root, "inbox", file)));
        if (m.requestId !== requestId) throw new Error("通知标识与文件名不一致");
        pending.push({ file, message: m });
      } catch (e) {
        await atomicJson(receiptPath, { version: 1, requestId, ok: false, error: String(e).slice(0, 2000) });
        this.done.add(file);
      }
    }
    pending.sort((a, b) => a.message.createdAt - b.message.createdAt || (a.message.event === b.message.event ? 0 : a.message.event === "start" ? -1 : 1));
    for (const { file, message: m } of pending) {
      if (this.stopped) return;
      let receipt: unknown;
      try {
        const result = await this.service.notify(m);
        receipt = { version: 1, requestId: m.requestId, agentId: m.agentId, planId: m.planId, ok: true, visible: result.visible, isCurrent: result.plan?.id === m.planId };
      } catch (e) { receipt = { version: 1, requestId: m.requestId, ok: false, error: String(e).slice(0, 2000) }; }
      await atomicJson(join(this.root, "receipts", file), receipt); this.done.add(file);
    }
  }
  async dispose(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.settle); clearInterval(this.fallbackTimer); clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.watcher?.close();
    // Wait for the in-flight scan to settle. Its failure belongs to whoever started it (start()'s
    // caller or the logged timer paths); disposal must not inherit it and skip the rest of shutdown.
    await this.scanning?.catch(() => {});
    // No later round will ever cover the remaining tickets; answer them like any scan after disposal.
    this.covered = this.requests; this.settleWaiters({ ok: true });
  }
}
