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
    this.settle = setTimeout(() => { void this.scan().catch(e => console.error("[plan-checklist] inbox:", String(e))); }, SETTLE_MS);
  }
  /** Keeps the skill transport working where directory events are unavailable, at the cost of a slow scan. */
  private fallback(error: unknown): void {
    this.watcher?.close(); this.watcher = undefined;
    if (this.stopped || this.fallbackTimer) return;
    console.error("[plan-checklist] 无法监听通知目录，改为定时扫描：", error instanceof Error ? error.message : String(error));
    this.fallbackTimer = setInterval(() => { void this.scan().catch(e => console.error("[plan-checklist] inbox:", String(e))); }, FALLBACK_INTERVAL_MS);
    this.fallbackTimer.unref();
  }
  /**
   * Scans the inbox, coalescing concurrent requests without losing any: a request that arrives while
   * a scan is in flight marks the loop to run again and waits for the round that covers its own event,
   * so a notification written mid-scan is answered without waiting for the next one to arrive.
   */
  scan(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.scanning) {
      this.rerun = true;
      return this.scanning.then(() => this.scan());
    }
    const run = async (): Promise<void> => {
      do {
        this.rerun = false;
        await this.drain();
      } while (this.rerun && !this.stopped);
    };
    this.scanning = run().finally(() => { this.scanning = undefined; });
    return this.scanning;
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
    clearTimeout(this.settle); clearInterval(this.fallbackTimer); this.watcher?.close();
    // Wait for the in-flight scan to settle. Its failure belongs to whoever started it (start()'s
    // caller or the logged timer paths); disposal must not inherit it and skip the rest of shutdown.
    await this.scanning?.catch(() => {});
  }
}
