import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { checkUiContract } from "../scripts/check-ui-contract.mjs";

/**
 * COMMON-R6 §6 / canonical-v3 (v3-r3) unit coverage for the static host-settings UI contract
 * gate (FAST HINT ONLY: U1/U3/U4/U5a; canonical implementation reused verbatim; runner adapted
 * to vitest). v3-r3 extends U1 to SettingsGroup and to literal SettingsCard/Settings* rows
 * inside info/trailing. The U2 ancestor heuristic and the U5b component-root rule were removed
 * in v3 — structural correctness is proven by scripts/ui-structure runtime tests in applicable
 * repos; this repo is N/A for G2 (its client code uses no host settings components). Scenarios:
 * ① real source clean; ② U1/U3/U4/U5a violating fixtures caught with exact lines; ③ compliant
 * compositions and the v3 removals produce no static violations; local-module reachability /
 * server-only isolation.
 */

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-checklist-ui-contract-"));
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

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  expect(index, `marker not found in fixture: ${marker}`).toBeGreaterThanOrEqual(0);
  return index + 1;
}

describe("ui-contract gate (COMMON-R6 §6, canonical-v3 fast hint)", () => {
  it("① real plan-checklist client source is U1/U3/U4/U5a clean (v3 fast hint)", () => {
    const result = checkUiContract();
    expect(result.violations).toEqual([]);
    expect(result.scanned.length).toBeGreaterThanOrEqual(3);
    expect(result.scanned.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("plan-panel.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("card.tsx"))).toBe(true);
  });

  it("② U1 — SettingsSection.trailing is caught with its exact line (presence + literal row)", () => {
    const source = [
      'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
      '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
      "    </SettingsSection>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    // v3-r3: trailing presence AND literal Settings* rows inside trailing are both U1.
    expect(result.violations).toHaveLength(2);
    expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, "trailing="),
      lineOf(source, "trailing="),
    ]);
    expect(result.violations.every((v) => v.file.endsWith("index.client.tsx"))).toBe(true);
  });

  it("② U1 extension (v3-r3) — SettingsGroup info/trailing with literal cards/rows are caught with exact lines", () => {
    const source = [
      'import { SettingsCard, SettingsGroup, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsGroup",
      '      title="g"',
      '      info={<SettingsCard><SettingsRow label="in-info" /></SettingsCard>}',
      '      trailing={<SettingsRow label="in-trailing" />}',
      "    >",
      '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
      "    </SettingsGroup>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    // info containing a literal card+row (1 U1), trailing presence (1 U1), trailing row (1 U1).
    expect(result.violations).toHaveLength(3);
    expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, "info="),
      lineOf(source, "trailing="),
      lineOf(source, "trailing="),
    ]);
  });

  it("② U3 — empty and whitespace-only labels are caught with exact lines", () => {
    const source = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      '      <SettingsRow label="" />',
      '      <SettingsRow label="   " />',
      '      <SettingsRow label={" "} />',
      '      <SettingsRow label="ok" />',
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(3);
    expect(result.violations.every((v) => v.rule === "U3")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, 'label=""'),
      lineOf(source, 'label="   "'),
      lineOf(source, 'label={" "}'),
    ]);
  });

  it("② U4 — nested SettingsCard is caught at any JSX depth", () => {
    const source = [
      'import { View } from "react-native";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      "      <View>",
      "        <SettingsCard>",
      '          <SettingsRow label="inner" />',
      "        </SettingsCard>",
      "      </View>",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    // v3 keeps U4 (same-file JSX nesting). The inner row's position is no longer statically
    // judged (U2 removed); only the nested card is reported.
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U4");
    const innerCardLine = source
      .split("\n")
      .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
      .filter((line) => line > 0)
      .at(-1)!;
    expect(result.violations[0]!.line).toBe(innerCardLine);
  });

  it("② U5a — {cond && <>two rows</>} in a SettingsCard child slot is caught with its exact line", () => {
    const source = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture({ cond }: { cond: boolean }) {",
      "  return (",
      "    <SettingsCard>",
      "      {cond && (",
      "        <>",
      '          <SettingsRow label="a" />',
      '          <SettingsRow label="b" />',
      "        </>",
      "      )}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U5");
    expect(violation.line).toBe(lineOf(source, "<>"));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.message).toMatch(/Fragment/);
  });

  it("② U5a — a .map callback returning <Fragment key> with two rows is caught with its exact line", () => {
    const source = [
      'import { Fragment } from "react";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture({ items }: { items: string[] }) {",
      "  return (",
      "    <SettingsCard>",
      "      {items.map((item) => (",
      "        <Fragment key={item}>",
      "          <SettingsRow label={item} />",
      '          <SettingsRow label={`${item} detail`} />',
      "        </Fragment>",
      "      ))}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U5");
    expect(violation.line).toBe(lineOf(source, "<Fragment key="));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.message).toMatch(/Fragment/);
  });

  it("v3 scope — the removed U2 heuristic and U5b component-root rule stay statically silent", () => {
    const source = [
      'import { View } from "react-native";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "function TwoRows() {",
      "  return (",
      "    <>",
      '      <SettingsRow label="a" />',
      '      <SettingsRow label="b" />',
      "    </>",
      "  );",
      "}",
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      "      <View>",
      '        <SettingsRow label="embedded" />',
      "      </View>",
      "      <TwoRows />",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    // Under v2 this fixture produced U2 (row inside View) + U5b (TwoRows root fragment). v3
    // removed both static rules (runtime G2 covers the harmful call-site-dependent cases), so
    // the fast hint must report nothing here. Pins the v3 contract against accidental re-adds.
    expect(checkUiContract(dir).violations).toEqual([]);
  });

  it("③ compliant compositions produce no false positives", () => {
    const source = [
      'import { Fragment } from "react";',
      'import { Text } from "react-native";',
      'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
      "function CustomAction() {",
      '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
      "}",
      "function WholeCard() {",
      "  return (",
      "    <SettingsCard>",
      '      <SettingsRow label="card row 1" />',
      '      <SettingsRow label="card row 2" />',
      "    </SettingsCard>",
      "  );",
      "}",
      "export default function Fixture({ cond, items }: { cond: boolean; items: string[] }) {",
      "  return (",
      '    <SettingsSection title="t">',
      "      <SettingsCard>",
      "        <Fragment>",
      '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
      "        </Fragment>",
      '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
      '        {cond && <SettingsRow label="per-row a" />}',
      '        {cond && <SettingsRow label="per-row b" />}',
      '        {cond && [<SettingsRow key="a" label="keyed a" />, <SettingsRow key="b" label="keyed b" />]}',
      '        {items.map((item) => <SettingsRow key={item} label={item} />)}',
      "        <CustomAction />",
      "      </SettingsCard>",
      "      <WholeCard />",
      '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
      "    </SettingsSection>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    expect(checkUiContract(dir).violations).toEqual([]);
  });

  it("violations reachable through local modules are scanned; server-only files are not", () => {
    const screen = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export function Screen({ cond }: { cond: boolean }) {",
      "  return (",
      "    <SettingsCard>",
      "      {cond && (",
      "        <>",
      '          <SettingsRow label="a" />',
      '          <SettingsRow label="b" />',
      "        </>",
      "      )}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({
      "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
      "screen.tsx": screen,
      // A server-only file with the same violation must NOT be scanned by the UI gate.
      "index.server.tsx": screen,
    });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U5");
    expect(result.violations[0]!.file.endsWith("screen.tsx")).toBe(true);
    expect(result.violations[0]!.line).toBe(lineOf(screen, "<>"));
    expect(result.scanned.some((file) => file.endsWith("index.server.tsx"))).toBe(false);
  });
});