import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { checkUiContract } from "../scripts/check-ui-contract.mjs";

/**
 * COMMON-R6 §3.2.4 / §5.4 unit coverage for the host-settings UI layout contract gate (canonical
 * v2 implementation, reused verbatim; runner adapted to vitest). Required scenarios: ① real
 * plugin source is U1-U5 clean; ② one violating fixture per rule U1-U5 is caught with the exact
 * line (U5: multi-element Fragments in SettingsCard child slots, and component roots returning
 * multi-row Fragments); ③ compliant compositions (SettingsCard > Fragment > single conditional
 * SettingsSwitch, .map(() => <SettingsRow key/>) directly in the card, one conditional per row,
 * keyed arrays, component root-returning a single SettingsAction or a whole SettingsCard,
 * SidebarRow trailing) produce no false positives.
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

describe("ui-contract gate (COMMON-R6 §3.2.4)", () => {
  it("① real plan-checklist client source is U1-U5 clean", () => {
    const result = checkUiContract();
    expect(result.violations).toEqual([]);
    expect(result.scanned.length).toBeGreaterThanOrEqual(3);
    expect(result.scanned.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("plan-panel.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("card.tsx"))).toBe(true);
  });

  it("② U1 — SettingsSection.trailing is caught with its exact line", () => {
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
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U1");
    expect(violation.line).toBe(lineOf(source, "trailing="));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
  });

  it("② U2 — row components embedded in View/Pressable are caught with exact lines", () => {
    const source = [
      'import { Pressable, View } from "react-native";',
      'import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      "      <View>",
      '        <SettingsSwitch label="inline" value={true} onValueChange={() => {}} />',
      "      </View>",
      "      <Pressable onPress={() => {}}>",
      '        <SettingsSwitch label="pressable" value={false} onValueChange={() => {}} />',
      "      </Pressable>",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(2);
    expect(result.violations.every((v) => v.rule === "U2")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, 'label="inline"'),
      lineOf(source, 'label="pressable"'),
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
    // The inner card nests (U4). The inner SettingsRow sits in a SettingsCard, so U2 stays quiet;
    // the outer card's direct View child is not a row component, so only one violation is expected.
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U4");
    const innerCardLine = source
      .split("\n")
      .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
      .filter((line) => line > 0)
      .at(-1)!;
    expect(result.violations[0]!.line).toBe(innerCardLine);
  });

  it("② U5 — {cond && <>two rows</>} in a SettingsCard child slot is caught with its exact line", () => {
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

  it("② U5 — a .map callback returning <Fragment key> with two rows is caught with its exact line", () => {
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

  it("② U5 — a component root-returning a Fragment with two settings rows is caught with its exact line", () => {
    const source = [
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
      "      <TwoRows />",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    // The call site <TwoRows/> is ONE card child (not a Fragment), so only the component's root
    // return is reported (U5b); the rows inside keep U2 quiet via the return-context exemption.
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U5");
    expect(violation.line).toBe(lineOf(source, "<>"));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.message).toMatch(/TwoRows/);
  });

  it("② U5 — a concise-arrow component returning <>{items.map(...)}</> is caught with its exact line", () => {
    const source = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "const ConditionalRows = ({ items }: { items: string[] }) => (",
      "  <>",
      '    {items.map((item) => <SettingsRow key={item} label={item} />)}',
      "  </>",
      ");",
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      '      <ConditionalRows items={["a", "b"]} />',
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
    expect(violation.message).toMatch(/ConditionalRows/);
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

  it("rows reachable through local modules are scanned; server-only files are not", () => {
    const screen = [
      'import { View } from "react-native";',
      'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export function Screen() {",
      "  return (",
      "    <View>",
      '      <SettingsRow label="nested" />',
      "    </View>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({
      "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
      "screen.tsx": screen,
      // A server-only file with the same violation must NOT be scanned by the UI gate.
      "index.server.ts": 'import { View } from "react-native";\nexport const x = View;\n',
    });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U2");
    expect(result.violations[0]!.file.endsWith("screen.tsx")).toBe(true);
    expect(result.violations[0]!.line).toBe(lineOf(screen, 'label="nested"'));
    expect(result.scanned.some((file) => file.endsWith("index.server.ts"))).toBe(false);
  });
});