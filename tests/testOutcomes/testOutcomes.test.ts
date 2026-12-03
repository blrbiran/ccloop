/**
 * Spec 2026-12-02 test outcomes, Revision 1, V1-a and V1-b. The fixtures are real outputs captured by running each runner
 * on a throwaway project; each fixture's oracle.json was written from THE SAME RUN's machine report (vitest/jest `--json`,
 * pytest `--junitxml`, node:test `--test-reporter=junit`), never from this parser. So a fixture can disagree with the parser,
 * and when it does the parser is what is wrong.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTestPath, isTestSupportPath, judgeObservations, parseTestOutcomes, testIdKey, type Observation } from "../../src/testOutcomes/testOutcomes.js";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "test-outcomes");
interface Oracle {
  runner: string; tests: number; failed: number; runnerErrors: number; runnerSignalNotInReport?: string;
  failing: Array<{ file: string | null; testPath: string[] }>; files: string[];
}
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function load(name: string, omit: string[] = []): { output: string; oracle: Oracle; cwd: string } {
  const oracle = JSON.parse(readFileSync(join(FIXTURES, name, "oracle.json"), "utf8")) as Oracle;
  const cwd = mkdtempSync(join(tmpdir(), "ccloop-outcomes-"));
  dirs.push(cwd);
  for (const file of oracle.files) if (!omit.includes(file)) { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), ""); }
  return { output: readFileSync(join(FIXTURES, name, "output.txt"), "utf8").replaceAll("<ROOT>", cwd), oracle, cwd };
}

const names = readdirSync(FIXTURES).sort();

describe("default-output parsers against the same run's machine report", () => {
  it("has a fixture for every dialect", () => {
    for (const prefix of ["node-tap-", "vitest-", "jest-", "pytest-"]) expect(names.some((name) => name.startsWith(prefix)), prefix).toBe(true);
  });

  for (const name of names) {
    it(name, () => {
      const { output, oracle, cwd } = load(name);
      const parse = parseTestOutcomes(output, cwd);
      // A red is complete only with >= 1 named test and no runner-level error the machine report (or the output) shows.
      const expectComplete = oracle.failing.length > 0 && oracle.failing.length === oracle.failed && oracle.runnerErrors === 0 && oracle.runnerSignalNotInReport === undefined;
      expect(parse.parseStatus).toBe(expectComplete ? "complete" : "ambiguous");
      if (!expectComplete) return;
      const seen = parse.identities.map((identity) => JSON.stringify([oracle.runner === "node" ? null : identity.file, identity.testPath])).sort();
      expect(seen).toEqual(oracle.failing.map((failing) => JSON.stringify([failing.file, failing.testPath])).sort());
      for (const identity of parse.identities) expect(oracle.files).toContain(identity.file);
      expect(parse.reportedFailures).toBe(oracle.failed);
      expect(parse.tests).toBe(oracle.tests);
    });
  }
});

describe("a parse never claims more than the runner reported", () => {
  const failing = names.filter((name) => name.endsWith("-failing"));
  const lineOf: Record<string, RegExp> = {
    "node-tap-failing": /^not ok \d+ - top level fails\n[\s\S]*?\n {2}\.\.\.$/m,
    "vitest-failing": /^ FAIL {2}tests\/math\.test\.js > top level fails$/m,
    "jest-failing": /^ {2}● top level fails$/m,
    "pytest-failing": /^FAILED tests\/test_math\.py::test_top_fails - .*$/m,
  };
  it("covers every failing fixture", () => expect(Object.keys(lineOf).sort()).toEqual(failing));
  for (const name of failing) {
    it(`${name}: one named failure removed is ambiguous`, () => {
      const { output, cwd } = load(name);
      expect(lineOf[name]!.test(output)).toBe(true);
      expect(parseTestOutcomes(output.replace(lineOf[name]!, ""), cwd).parseStatus).toBe("ambiguous");
    });
    it(`${name}: one spurious failure added is ambiguous`, () => {
      const { output, cwd } = load(name);
      const extra = output.match(lineOf[name]!)![0].replaceAll("top level fails", "a second top level").replaceAll("test_top_fails", "test_second");
      expect(parseTestOutcomes(output.replace(lineOf[name]!, (line) => `${line}\n${extra}`), cwd).parseStatus).toBe("ambiguous");
    });
  }
  it("jest's \"Test suite failed to run\" alone makes the run ambiguous, even when the suite counts agree", () => {
    const { output, cwd } = load("jest-suite-failed-to-run");
    // Derived from the captured run: the summary is edited to count only the suite with a named failure, so only the
    // bullet line is left to say a suite never ran.
    const edited = output.replace("Test Suites: 2 failed, 2 total", "Test Suites: 1 failed, 2 total");
    expect(edited).not.toBe(output);
    expect(parseTestOutcomes(edited, cwd).parseStatus).toBe("ambiguous");
  });
  it("a failing test whose file is not in the tree is ambiguous", () => {
    const { output, cwd } = load("vitest-failing", ["tests/math.test.js"]);
    expect(parseTestOutcomes(output, cwd).parseStatus).toBe("ambiguous");
  });
  it("two non-TAP runners in one output are ambiguous", () => {
    const a = load("vitest-failing"), b = load("pytest-failing");
    for (const file of b.oracle.files) { mkdirSync(dirname(join(a.cwd, file)), { recursive: true }); writeFileSync(join(a.cwd, file), ""); }
    expect(parseTestOutcomes(`${a.output}\n${b.output.replaceAll(b.cwd, a.cwd)}`, a.cwd).parseStatus).toBe("ambiguous");
  });
  it("an output with no runner summary is unsupported", () => {
    expect(parseTestOutcomes("make: *** [test] Error 1", tmpdir()).parseStatus).toBe("unsupported");
  });
});

/**
 * Orca session f2558b8e (2026-12-03): node 22.23.4 and 24.x print the spec reporter by default even into a pipe (node 20.19.5
 * and 22.13.1 still printed TAP there), so a passing `node --test` suite gave Orca no test count at all (`invocationTests:
 * [null]`, base count `unavailable`), and #387's shortfall rule could never fire. These fixtures are real runs; each oracle
 * was counted from the same run's junit report by a script, not by this parser.
 */
describe("node:test's spec reporter: the runner's own counts, and the failing tests it can place", () => {
  const SPEC = join(import.meta.dirname, "..", "fixtures", "test-outcomes-node-spec");
  const specNames = readdirSync(SPEC).sort();
  interface SpecOracle {
    tests: number; failed: number; exit: number; files: string[]; cancelled?: number;
    /** Older captures: the failing leaves only (their junit report was not kept). */
    failingNames?: string[];
    /** From the same run's junit report: file (null where node's junit gives none) and describe path to the leaf. */
    failing?: Array<{ file: string | null; testPath: string[] }>;
  }
  function loadSpec(name: string): { output: string; oracle: SpecOracle; cwd: string } {
    const oracle = JSON.parse(readFileSync(join(SPEC, name, "oracle.json"), "utf8")) as SpecOracle;
    const cwd = mkdtempSync(join(tmpdir(), "ccloop-outcomes-"));
    dirs.push(cwd);
    for (const file of oracle.files) { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), ""); }
    return { output: readFileSync(join(SPEC, name, "output.txt"), "utf8").replaceAll("<ROOT>", cwd), oracle, cwd };
  }

  it("has a passing and a failing capture", () => {
    expect(specNames.some((name) => name.endsWith("-passing"))).toBe(true);
    expect(specNames.some((name) => name.endsWith("-failing"))).toBe(true);
  });

  for (const name of specNames) {
    it(`${name}: the count is the runner's own, and a red names exactly the tests the same run's junit report failed`, () => {
      // Ruling: human approved rewriting the criteria this batch needs (Orca session c9926f89, 2026-12-03, implementer
      // brief: "rewrite any test criteria that need it"). Rewritten whole, not loosened: it used to require NO identities
      // from a red spec run; #543 showed that left every red in a group that touched a test file unjudgeable
      // (`intermittent-unidentified-touched`), so it now requires the exact identities, and none where the run cancelled tests.
      // Named by the human under Rule 15 (Orca session 74135111, 2026-12-03: "testOutcomes.test.ts 一条 => 同意").
      const { output, oracle, cwd } = loadSpec(name);
      const parse = parseTestOutcomes(output, cwd);
      expect(parse.dialects).toEqual(["node-spec"]);
      expect(parse.tests).toBe(oracle.tests);
      expect(parse.reportedFailures).toBe(oracle.failed);
      if (oracle.failed === 0) { expect(parse).toMatchObject({ parseStatus: "complete", identities: [] }); return; }
      if ((oracle.cancelled ?? 0) > 0) { expect(parse).toMatchObject({ parseStatus: "ambiguous", identities: [] }); return; }
      expect(parse.parseStatus).toBe("complete");
      for (const identity of parse.identities) { expect(oracle.files).toContain(identity.file); expect(isTestPath(identity.file)).toBe(true); }
      if (oracle.failing === undefined) {
        expect(parse.identities.map((identity) => identity.testPath.at(-1)).sort()).toEqual([...oracle.failingNames!].sort());
        return;
      }
      // junit names a file that failed to load by its path; the identity shape (as TAP's) is that file with an empty path.
      const expected = oracle.failing.map(({ file, testPath }) => JSON.stringify([file, testPath.length === 1 && oracle.files.includes(testPath[0]!) ? [] : testPath])).sort();
      const withFiles = oracle.failing.every((failing) => failing.file !== null);
      const seen = parse.identities.map((identity) => JSON.stringify([withFiles ? identity.file : null, identity.testPath])).sort();
      expect(seen).toEqual(expected);
    });
  }

  it("an output cut before the summary has no count, not a guessed one", () => {
    const { output, cwd } = loadSpec(specNames.find((name) => name.endsWith("-passing"))!);
    const cut = output.slice(0, output.indexOf("ℹ tests"));
    expect(cut.length).toBeGreaterThan(0);
    expect(parseTestOutcomes(cut, cwd)).toMatchObject({ tests: null, parseStatus: "unsupported" });
    // Cut inside the summary, before its failure count: a total with no failure count proves nothing about the run.
    const inside = output.slice(0, output.indexOf("ℹ suites"));
    expect(inside).toContain("ℹ tests");
    expect(parseTestOutcomes(inside, cwd)).toMatchObject({ tests: null, parseStatus: "unsupported" });
  });

  it("a red invocation earlier in the same output keeps the output from claiming it is complete", () => {
    const red = loadSpec(specNames.find((name) => name.endsWith("-failing"))!);
    const green = loadSpec(specNames.find((name) => name.endsWith("-passing"))!);
    const parse = parseTestOutcomes(`${red.output}\n${green.output}`, red.cwd);
    expect(parse.reportedFailures).toBe(red.oracle.failed);
    expect(parse.parseStatus).toBe("ambiguous");
    // As TAP keeps the last `# tests N`: the count of the run that printed last.
    expect(parse.tests).toBe(green.oracle.tests);
  });

  describe("a failure it cannot place names no test at all (an unplaceable red is `ambiguous`, never a guess)", () => {
    const NAME = "node24.22-multifile-failing";
    // Derived from the captured run, one edit each. The edit is checked to have changed the output, and the unedited
    // output is complete (the per-fixture test), so it is the edit that turns the parse ambiguous.
    const edits: Record<string, (output: string) => string> = {
      "a failing entry removed": (output) => output.replace(/^test at test\/b\.test\.js:2:1\n✖ fails \([^)]*\)\n/m, ""),
      "a spurious failing entry added": (output) => output.replace(/^(test at test\/b\.test\.js:2:1\n)(✖ fails \([^)]*\)\n)/m, "$1$2\ntest at test/d.test.js:2:1\n✖ ok d (0.370375ms)\n"),
      "the leaf printed twice in the tree": (output) => output.replace(/^(✖ fails \([^)]*\))$/m, "$1\n$1"),
      "the leaf missing from the tree": (output) => output.replace(/^(✖ fails \([^)]*\))$/m, "✖ renamed"),
      "a line at column 0 inside a suite": (output) => output.replace(/^(▶ outer B)$/m, "$1\nconsole output"),
      "a suite named where a test was": (output) => output.replace(/^(test at test\/b\.test\.js:2:1\n)✖ fails \([^)]*\)$/m, (_line, at: string) => `${at}${/^✖ outer B \([^)]*\)$/m.exec(output)![0]}`),
      "a failure entry with no duration": (output) => output.replace(/^(test at test\/b\.test\.js:2:1\n✖ fails) \([^)]*\)$/m, "$1"),
      "a cancelled test": (output) => output.replace(/^ℹ cancelled 0$/m, "ℹ cancelled 1"),
    };
    for (const [label, edit] of Object.entries(edits)) {
      it(label, () => {
        const { output, cwd } = loadSpec(NAME);
        const edited = edit(output);
        expect(edited).not.toBe(output);
        expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
      });
    }
    it("a failing file that is not in the tree", () => {
      const { output, oracle, cwd } = loadSpec(NAME);
      rmSync(join(cwd, "test/b.test.js"));
      expect(oracle.files).toContain("test/b.test.js");
      expect(parseTestOutcomes(output, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
    it("a captured run whose failure list cannot be matched to its counts, with no cancellation to blame", () => {
      // The real run cancelled 3 tests; with that count hidden, a multi-line test name, cancelled entries printed with no
      // duration, a failed suite listed (and not counted) and a parent test counted (and not listed) are still each refused.
      const { output, cwd } = loadSpec("node24.22-unplaceable-failing");
      const edited = output.replace(/^ℹ cancelled 3$/m, "ℹ cancelled 0");
      expect(edited).not.toBe(output);
      expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
    it("two summaries in one output name no tests, even when only one of the runs was red", () => {
      const red = loadSpec(NAME);
      const green = loadSpec(specNames.find((name) => name.endsWith("-passing"))!);
      expect(parseTestOutcomes(`${red.output}\n${green.output}`, red.cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
    it("a suite line missing above a nested test (its path would be cut short)", () => {
      const { output, cwd } = loadSpec(NAME);
      const edited = output.replace(/^ {2}▶ inner\n/m, "");
      expect(edited).not.toBe(output);
      expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
    it("a suite line printed at the wrong depth above a nested test (its path would skip a level)", () => {
      const { output, cwd } = loadSpec(NAME);
      const edited = output.replace(/^ {2}▶ inner$/m, "▶ inner");
      expect(edited).not.toBe(output);
      expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
    it("two entries for one test path (the same leaf twice in one suite) are refused by the count", () => {
      const { output, cwd } = loadSpec(NAME);
      // outer B's leaf renamed so its path equals outer A's: same file, same path, two entries, seven failures.
      const edited = output.replace(/^▶ outer B$/m, "▶ outer A");
      expect(edited).not.toBe(output);
      expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "ambiguous", identities: [] });
    });
  });

  it("a failing todo test is listed but is not a failure (node 22.23 prints it with ✖)", () => {
    const { output, cwd } = loadSpec("node24.22-multifile-failing");
    const before = parseTestOutcomes(output, cwd);
    // The two lines as node 22.23.4 printed them for a failing todo test (fixture node24.22-unplaceable-failing's source run
    // on 22.23.4 with --test-reporter=spec, Orca session c9926f89; 24.x prints ⚠ there instead).
    const edited = output.replace(/^(✔ ok d \([^)]*\))$/m, "$1\n✖ todo fails (0.079792ms) # TODO")
      .replace(/^(✖ failing tests:\n)/m, "$1\ntest at test/d.test.js:3:1\n✖ todo fails (0.079792ms) # TODO\n  Error: t\n");
    expect(edited).not.toBe(output);
    expect(parseTestOutcomes(edited, cwd)).toMatchObject({ parseStatus: "complete", identities: before.identities });
  });

  it("#543: a flaky red in a group that touched another test file is judged by its own file, not refused as unidentified", () => {
    const { output, cwd } = loadSpec("node24.22-multifile-failing");
    const red: Observation = { exit: "1", timedOut: false, parse: parseTestOutcomes(output, cwd) };
    const green: Observation = { exit: "0", timedOut: false, parse: parseTestOutcomes("ℹ tests 10\nℹ fail 0\n", cwd) };
    // The group changed source and a test file none of the red tests lives in: an intermittent red it does not own.
    expect(judgeObservations([red, green], ["src/x.js", "test/d.test.js"])).toMatchObject({ verdict: "pass", classification: "intermittent" });
    // The group changed the file a red test lives in: that test is the group's.
    expect(judgeObservations([red, green], ["test/b.test.js"])).toMatchObject({ verdict: "fail", classification: "intermittent-introduced" });
  });

  it("two tests with the same leaf in different suites stay two tests (a base failure does not stand in for a new one)", () => {
    const { output, cwd } = loadSpec("node24.22-multifile-failing");
    const paths = parseTestOutcomes(output, cwd).identities.filter((identity) => identity.testPath.at(-1) === "fails")
      .map((identity) => testIdKey(identity.file, identity.testPath));
    expect(paths).toHaveLength(4);
    expect(new Set(paths).size).toBe(4);
  });
});

describe("what a test is", () => {
  it("names the test files of the four runners and Go", () => {
    for (const path of ["a.test.ts", "src/b.spec.js", "test/c.js", "tests/d.py", "test_top.py", "pkg/x_test.go", "y_test.py", "__tests__/z.js"]) expect(isTestPath(path), path).toBe(true);
    for (const path of ["src/index.ts", "latest.py", "contest.go", "README.md"]) expect(isTestPath(path), path).toBe(false);
  });
  it("names test support that is not a test", () => {
    for (const path of ["conftest.py", "tests/conftest.py", "tests/helpers/server.js", "vitest.setup.ts", "jest.config.js", "pytest.ini"]) expect(isTestSupportPath(path), path).toBe(true);
    for (const path of ["tests/a.test.js", "src/index.ts", "test_top.py"]) expect(isTestSupportPath(path), path).toBe(false);
  });
  it("the comparison key ignores the failure message", () => {
    expect(testIdKey("a.test.js", ["s", "t"])).toBe(testIdKey("a.test.js", ["s", "t"]));
    expect(testIdKey("a.test.js", ["s", "t"])).not.toBe(testIdKey("a.test.js", ["s t"]));
  });
});

describe("the whole-re-run judgment", () => {
  const id = (file: string, name: string) => ({ key: testIdKey(file, [name]), file, testPath: [name], diagnosticHash: "0".repeat(64) });
  const red = (...identities: ReturnType<typeof id>[]): Observation => ({ exit: "1", timedOut: false, parse: { identities, parseStatus: "complete", reportedFailures: identities.length, blockCount: 1 } });
  const unreadable: Observation = { exit: "1", timedOut: false, parse: { identities: [], parseStatus: "ambiguous", reportedFailures: null, blockCount: 1 } };
  const green: Observation = { exit: "0", timedOut: false, parse: { identities: [], parseStatus: "complete", reportedFailures: 0, blockCount: 1 } };
  const timeout: Observation = { exit: "timeout 10 ms", timedOut: true, parse: { identities: [], parseStatus: "unsupported", reportedFailures: null, blockCount: 0 } };
  const flaky = id("test/a.test.js", "flaky");

  it("red in every run is consistent and fails", () => {
    expect(judgeObservations([red(flaky), red(flaky), red(flaky)], [])).toMatchObject({ verdict: "fail", classification: "consistent", greenRun: null });
  });
  it("a re-run cut by its time bound is unobserved, and fails", () => {
    expect(judgeObservations([red(flaky), red(flaky), timeout], [])).toMatchObject({ verdict: "fail", classification: "unobserved" });
  });
  it("a green re-run with no owned test passes as intermittent", () => {
    expect(judgeObservations([red(flaky), green], ["src/x.ts"])).toMatchObject({ verdict: "pass", classification: "intermittent", greenRun: 1 });
  });
  it("no green re-run is a fail, whatever the change", () => {
    expect(judgeObservations([red(flaky), red(flaky)], ["src/x.ts"]).verdict).toBe("fail");
  });
  it("a test in a file the change touched is introduced, even when it was red only in a re-run", () => {
    const owned = id("test/new.test.js", "new");
    expect(judgeObservations([red(flaky), red(owned), green], ["test/new.test.js"])).toMatchObject({ verdict: "fail", classification: "intermittent-introduced", owned: [owned] });
  });
  it("touched test support makes any intermittent test introduced", () => {
    expect(judgeObservations([red(flaky), green], ["tests/helpers/server.js"])).toMatchObject({ verdict: "fail", classification: "intermittent-introduced", touchedTestFiles: ["tests/helpers/server.js"] });
  });
  it("unreadable reds pass only when the change touched no test file", () => {
    expect(judgeObservations([unreadable, green], ["src/x.ts"])).toMatchObject({ verdict: "pass", classification: "intermittent-unidentified" });
    expect(judgeObservations([unreadable, green], ["src/x.ts", "test/b.test.js"])).toMatchObject({ verdict: "fail", classification: "intermittent-unidentified-touched", touchedTestFiles: ["test/b.test.js"] });
  });
  it("unknown ownership keeps today's red", () => {
    expect(judgeObservations([red(flaky), green], null)).toMatchObject({ verdict: "fail", classification: "ownership-unavailable" });
  });
});

describe("the module can move into ccloop verbatim", () => {
  it("imports only Node built-ins", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "src", "testOutcomes", "testOutcomes.ts"), "utf8");
    const imports = [...source.matchAll(/^import (?:.* from )?"([^"]+)";$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) expect(specifier, specifier).toMatch(/^node:/);
  });
});
