import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { checkImportBoundary } from "../scripts/check-import-boundary.mjs";

/**
 * COMMON-R6 §1.3.4 unit coverage for the AST import-boundary gate (canonical dsh-orchestrator@acd8102
 * implementation, reused verbatim; runner adapted to vitest). Required scenarios: ① real plugin
 * source passes; ② TSX apostrophes / comment / string pseudo imports produce no false positives;
 * ③ undeclared `import type` from @getpaseo/client is caught; ④ runtime `import fs from "node:fs"`
 * reachable from the client entry is caught.
 */

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-checklist-import-boundary-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return dir;
}

function fixturePackage(dependencies: Record<string, string> = {}): string {
  return JSON.stringify({ name: "fixture-plugin", version: "0.0.0", dependencies });
}

describe("import-boundary gate (COMMON-R6 §1.3.4)", () => {
  it("① real plan-checklist source passes with zero violations", () => {
    const result = checkImportBoundary();
    expect(result.violations).toEqual([]);
    expect(result.scannedServer.length).toBeGreaterThan(0);
    expect(result.scannedClient.length).toBeGreaterThan(0);
    expect(result.entries.some((entry) => entry.endsWith("index.server.ts"))).toBe(true);
    expect(result.entries.some((entry) => entry.endsWith("index.client.tsx"))).toBe(true);
    expect(result.declared).toContain("@getpaseo/protocol");
  });

  it("② TSX apostrophes, comments and string pseudo-imports never false-positive", () => {
    const dir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": [
        'import { Text, View } from "react-native";',
        '// import fs from "node:fs";',
        '/* import evil from "evil-pkg"; */',
        'const tricky = "it\'s fine — require(\'undeclared-pkg\') and import \'fake-pkg\'";',
        "const tpl = `don't import \"nope-pkg\" here`;",
        "export default function Fixture() {",
        "  return (",
        "    <View>",
        '      <Text>don\'t panic; import "still-not-real" from text</Text>',
        "      <Text>{tricky}{tpl}</Text>",
        "    </View>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "index.server.ts": 'import fs from "node:fs";\nexport const x = fs;\n',
    });
    expect(checkImportBoundary(dir).violations).toEqual([]);
  });

  it("③ undeclared import type from @getpaseo/client is caught; declaring it passes", () => {
    const source = 'import type { PaseoApi } from "@getpaseo/client";\nexport type Api = PaseoApi;\n';
    const undeclaredDir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": source,
    });
    const result = checkImportBoundary(undeclaredDir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.package).toBe("@getpaseo/client");
    expect(violation.specifier).toBe("@getpaseo/client");
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.line).toBe(1);
    expect(violation.reason).toMatch(/not declared/);

    const declaredDir = makeFixture({
      "package.json": fixturePackage({ "@getpaseo/client": "0.20.3" }),
      "index.client.tsx": source,
    });
    expect(checkImportBoundary(declaredDir).violations).toEqual([]);
  });

  it("④ runtime node:fs reachable from the client entry is caught; type-only and server usage pass", () => {
    const dir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": 'import { helper } from "./helper";\nexport default helper;\n',
      "helper.ts": 'import fs from "node:fs";\nexport const helper = () => fs;\n',
      "index.server.ts": 'import { readFile } from "node:fs/promises";\nexport const read = readFile;\n',
    });
    const result = checkImportBoundary(dir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.file.endsWith("helper.ts")).toBe(true);
    expect(violation.specifier).toBe("node:fs");
    expect(violation.reason).toMatch(/client-reachable runtime import/);

    const typeOnlyDir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": 'import type { Stats } from "node:fs";\nexport type S = Stats;\n',
      "index.server.ts": 'import fs from "node:fs";\nexport const x = fs;\n',
    });
    expect(checkImportBoundary(typeOnlyDir).violations).toEqual([]);
  });

  it("per-specifier type modifiers and export declarations are classified correctly", () => {
    const dir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": [
        'import { type ReactNode, useState } from "react";',
        'export { helper } from "./helper";',
        'export type { Thing } from "./types";',
        "export const value = useState;",
        "",
      ].join("\n"),
      "helper.ts": 'import { createRequire } from "node:module";\nexport const helper = createRequire;\n',
      "types.ts": 'export interface Thing { a: string }\n',
    });
    const result = checkImportBoundary(dir);
    // react is host-exempt even at runtime; the transitive runtime node:module import must fail.
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.specifier).toBe("node:module");
    expect(result.violations[0]!.file.endsWith("helper.ts")).toBe(true);

    const allTypeDir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": 'import { type A, type B } from "@getpaseo/protocol";\nexport type X = A | B;\n',
    });
    expect(checkImportBoundary(allTypeDir).violations).toEqual([]);
  });

  it("@getpaseo/protocol is exempt only for type-only imports", () => {
    const typeDir = makeFixture({
      "package.json": fixturePackage(),
      "index.client.tsx": 'import type { Foo } from "@getpaseo/protocol";\nexport type X = Foo;\n',
    });
    expect(checkImportBoundary(typeDir).violations).toEqual([]);

    const runtimeDir = makeFixture({
      "package.json": fixturePackage(),
      "index.server.ts": 'import { foo } from "@getpaseo/protocol";\nexport const x = foo;\n',
    });
    const result = checkImportBoundary(runtimeDir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.package).toBe("@getpaseo/protocol");
    expect(result.violations[0]!.reason).toMatch(/type-only/);
  });

  it("undeclared packages via export-from, dynamic import, require and import-type nodes are caught", () => {
    const dir = makeFixture({
      "package.json": fixturePackage(),
      "index.server.ts": [
        'export { parse } from "yaml";',
        'export const lazy = () => import("left-pad");',
        'const req = require("some-cjs-pkg");',
        'export type T = typeof import("type-fest").JsonObject;',
        "export const r = req;",
        "",
      ].join("\n"),
    });
    const result = checkImportBoundary(dir);
    expect(result.violations.map((v) => v.package).sort()).toEqual(["left-pad", "some-cjs-pkg", "type-fest", "yaml"]);
    for (const violation of result.violations) {
      expect(violation.line).toBeGreaterThanOrEqual(1);
      expect(violation.line).toBeLessThanOrEqual(5);
    }
  });

  it("undeclared runtime package on the server side is caught; host externals stay exempt", () => {
    const dir = makeFixture({
      "package.json": fixturePackage(),
      "index.server.ts": 'import { stringify } from "yaml";\nexport const x = stringify;\n',
      "index.client.tsx": [
        'import { useRpc } from "@getpaseo/plugin/client";',
        'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
        'import { z } from "zod";',
        'import { useQuery } from "@tanstack/react-query";',
        'import { View } from "react-native";',
        "export const x = [useRpc, SettingsRow, z, useQuery, View];",
        "",
      ].join("\n"),
    });
    const result = checkImportBoundary(dir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.package).toBe("yaml");
    expect(result.violations[0]!.file.endsWith("index.server.ts")).toBe(true);
  });
});