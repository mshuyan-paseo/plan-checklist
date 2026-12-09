import { open } from "node:fs/promises";
import { watchFile, unwatchFile } from "node:fs";
import { parseMarkdownPlan, type Plan } from "../shared/plan";

export async function readPlan(path: string): Promise<Plan> {
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("请选择计划文件。");
    const limit = 512 * 1024;
    if (stat.size > limit) throw new Error("计划文件过大，限制为 512 KiB。");
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("计划文件过大，限制为 512 KiB。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    if (text.includes("\0")) throw new Error("计划文件需要为 UTF-8 文本。");
    const plan = parseMarkdownPlan(text, path);
    if (Buffer.byteLength(JSON.stringify({ ...plan, source: { kind: "file", path } }), "utf8") > 60 * 1024) throw new Error("任务清单过大，请拆分计划。");
    return plan;
  } finally { await handle.close(); }
}

export function watchPlan(path: string, changed: () => void): () => void {
  // Stat polling also follows atomic editor saves and files temporarily removed or recreated.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const listener = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { if (!stopped) changed(); }, 120);
  };
  watchFile(path, { persistent: false, interval: 700 }, listener);
  return () => { stopped = true; clearTimeout(timer); unwatchFile(path, listener); };
}
