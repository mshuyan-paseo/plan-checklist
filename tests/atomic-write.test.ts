import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atomicText } from "../server/notifications";

// Wrap rename so a test can make it fail deterministically on any platform; every other call stays real.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const renameMock = () => vi.mocked(fsp.rename);
const tmpFiles = async (dir: string) => (await readdir(dir)).filter(name => name.endsWith(".tmp"));
const errno = (code: string) => Object.assign(new Error(`${code}: simulated rename failure`), { code });

afterEach(() => { renameMock().mockReset(); });

describe("atomicText failure handling", () => {
  it("removes the temporary file and keeps the target when rename fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-atomic-"));
    // Occupy the target with a directory so renaming a file onto it fails on every platform.
    const target = join(dir, "ledger.json");
    await mkdir(target);
    await expect(atomicText(target, "payload")).rejects.toThrow();
    expect(await tmpFiles(dir)).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["ledger.json"]);
  });

  it("retries a transient Windows rename with short backoff and then commits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-atomic-retry-"));
    const target = join(dir, "ledger.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("EPERM"); });
    await atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] });
    expect(await readFile(target, "utf8")).toBe("payload");
    expect(renameMock()).toHaveBeenCalledTimes(2);
    expect(await tmpFiles(dir)).toEqual([]);
  });

  it("does not retry a transient error on non-Windows platforms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-atomic-linux-"));
    const target = join(dir, "ledger.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("EPERM"); });
    await expect(atomicText(target, "payload", { platform: "linux", retryDelaysMs: [1, 1] })).rejects.toThrow(/EPERM/);
    expect(renameMock()).toHaveBeenCalledTimes(1);
    expect(await tmpFiles(dir)).toEqual([]);
  });

  it("gives up after the bounded retries and still cleans up the temporary file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-atomic-exhaust-"));
    const target = join(dir, "ledger.json");
    renameMock().mockClear();
    renameMock().mockImplementation(async () => { throw errno("EBUSY"); });
    await expect(atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] })).rejects.toThrow(/EBUSY/);
    expect(renameMock()).toHaveBeenCalledTimes(3); // initial attempt + two bounded retries
    expect(await tmpFiles(dir)).toEqual([]);
    await expect(readFile(target, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retry a non-transient rename error even on Windows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-atomic-nontransient-"));
    const target = join(dir, "ledger.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("ENOENT"); });
    await expect(atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] })).rejects.toThrow(/ENOENT/);
    expect(renameMock()).toHaveBeenCalledTimes(1);
    expect(await tmpFiles(dir)).toEqual([]);
  });
});