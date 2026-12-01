// Intermittent required checks (Orca spec 2026-12-02-test-outcomes-across-runners-and-flaky-design.md §8.C): an additive,
// opt-in contract field. Absent, a contract parses to exactly what it parsed to before; present, only "rerun-v1" is a
// value, so a contract written for a later rule is refused rather than run under this one.
import { describe, expect, it } from "vitest";
import { loopContractSchema } from "../../src/contract/schema.js";
import { renderScenario } from "../../validation/v1/lib/scenarios.js";

const contract = () => renderScenario("A", { repoPath: "/tmp/ccloop-intermittent-checks" });

describe("verification.intermittentChecks", () => {
  it("is absent unless written, and the parse is otherwise unchanged", () => {
    const original = contract();
    const parsed = loopContractSchema.parse(original);
    expect(parsed.verification).not.toHaveProperty("intermittentChecks");
    const optedIn = loopContractSchema.parse({ ...original, verification: { ...original.verification, intermittentChecks: "rerun-v1" } });
    expect(optedIn.verification.intermittentChecks).toBe("rerun-v1");
    const { intermittentChecks: _field, ...rest } = optedIn.verification;
    expect(JSON.stringify({ ...optedIn, verification: rest })).toBe(JSON.stringify(parsed));
  });

  it("takes no other value", () => {
    const original = contract();
    for (const value of ["rerun-v2", "", true, null, 2]) {
      expect(loopContractSchema.safeParse({ ...original, verification: { ...original.verification, intermittentChecks: value } }).success, String(value)).toBe(false);
    }
  });
});
