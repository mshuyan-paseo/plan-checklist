import { mkdir, readdir, access } from "node:fs/promises";
import { join } from "node:path";
import { notificationSchema } from "../shared/contracts";
import { atomicJson, boundedJson, type NotificationService } from "./notifications";

export class NotificationInbox {
  private done = new Set<string>();
  private scanning?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  constructor(private root: string, private service: NotificationService) {}
  async start(): Promise<void> {
    await mkdir(join(this.root, "inbox"), { recursive: true });
    await mkdir(join(this.root, "receipts"), { recursive: true });
    await this.scan();
    if (!this.stopped) {
      this.timer = setInterval(() => { void this.scan().catch(e => console.error("[plan-checklist] inbox:", String(e))); }, 300);
      this.timer.unref();
    }
  }
  scan(): Promise<void> { return this.scanning ??= this.drain().finally(() => { this.scanning = undefined; }); }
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
  async dispose(): Promise<void> { this.stopped = true; clearInterval(this.timer); await this.scanning; }
}
