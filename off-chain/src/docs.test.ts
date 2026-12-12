// Numbers the docs state about the test suite, checked against the code they
// describe, so a figure cannot drift when tests or mutants are added.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");

/** Aiken `test` declarations per module under on-chain/{validators,lib}. */
function aikenTests(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const dir of ["on-chain/validators", "on-chain/lib"]) {
    for (const file of readdirSync(join(repo, dir)).filter((f) => f.endsWith(".ak"))) {
      const n = (read(`${dir}/${file}`).match(/^test \w+\(/gm) ?? []).length;
      if (n > 0) counts[file] = n;
    }
  }
  return counts;
}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);

describe("docs agree with the code", () => {
  const tests = aikenTests();

  it("INVARIANTS.md states the Aiken check count and its breakdown", () => {
    const m = read("docs/INVARIANTS.md").match(
      /aiken check: (\d+) checks \((\d+) rule \+ (\d+) governance \+ (\d+) tighten_guard \+ (\d+) stacked \+ (\d+) vulnerability classes\)/,
    );
    expect(m, "count line not found in docs/INVARIANTS.md").not.toBeNull();
    const [, all, rule, gov, guard, stacked, vc] = m!.map(Number);
    expect({ all, rule, gov, guard, stacked, vc }).toEqual({
      all: total(tests),
      rule: tests["settings_bound_limit.test.ak"],
      gov: tests["mandate_governance.test.ak"],
      guard: tests["tighten_guard.test.ak"],
      stacked: tests["stacked_period_limit.test.ak"],
      vc: tests["vulnerability_classes.test.ak"],
    });
  });

  it("TEST-RESULTS.md states the same Aiken check count", () => {
    const m = read("docs/TEST-RESULTS.md").match(/`aiken check` \(on-chain\) \| (\d+) checks/);
    expect(m, "aiken row not found in docs/TEST-RESULTS.md").not.toBeNull();
    expect(Number(m![1])).toBe(total(tests));
  });

  it("INVARIANTS.md states the mutant count of on-chain/scripts/mutate.py", () => {
    const mutants = (read("on-chain/scripts/mutate.py").match(/^ {4}\("(?:I\d+|all)", /gm) ?? []).length;
    const doc = read("docs/INVARIANTS.md");
    expect(doc).toContain(`# ${mutants} mutants, each weakening one invariant`);
    expect(doc).toMatch(new RegExp(`\\*\\*${mutants} killed, 0 survived, 0 invalid of ${mutants}\\*\\*`));
    expect(read("docs/TEST-RESULTS.md")).toContain(`→ ${mutants} killed, 0 survived, 0 invalid of ${mutants} mutants`);
  });

  it("INVARIANTS.md and TEST-RESULTS.md state the same devnet e2e count", () => {
    const stated = read("docs/INVARIANTS.md").match(/then (\d+) Yaci devnet e2e scenarios/);
    const measured = read("docs/TEST-RESULTS.md").match(/\| devnet e2e \(`off-chain\/src\/mandate\.integration\.test\.ts`\) \| (\d+) passed/);
    expect(stated, "e2e count not found in docs/INVARIANTS.md").not.toBeNull();
    expect(measured, "e2e row not found in docs/TEST-RESULTS.md").not.toBeNull();
    expect(stated![1]).toBe(measured![1]);
  });
});
