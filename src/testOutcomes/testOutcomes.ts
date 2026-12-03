/**
 * Test outcomes across runners, and the whole-re-run judgment (spec 2026-12-02-test-outcomes-across-runners-and-flaky-design.md,
 * Revision 1, V1-a and V1-b).
 *
 * Self-contained on purpose: this file imports only Node built-ins, so it can later move verbatim into ccloop (the V1-c
 * slice) and be shared by ccloop's in-run verifier and Orca's gates. A test pins the import list.
 *
 * What it reads is the runner's DEFAULT output, the one the user's command printed -- never an output Orca asked for. Four
 * dialects: node:test TAP, vitest's default reporter, jest's default reporter, pytest's default terminal report. Each
 * dialect reconciles what it parsed with the runner's own counts: a red block is `complete` only when the distinct failing
 * tests it names equal the runner's failure count and the runner reports no non-test error (vitest `Errors` or a failed
 * suite, jest "Test suite failed to run" or an unmet coverage threshold, pytest `error`s). Anything else is `ambiguous`;
 * an output with no recognized summary is `unsupported`. Nothing is guessed (Rule 5: code decides, no model).
 *
 * A fifth: node:test's spec reporter, which node 24.x prints by default even into a pipe (Orca session f2558b8e,
 * 2026-12-03). Its `failing tests:` list gives each failure's file (`test at <file>:L:C`) and leaf name only; the describe
 * path comes from the one tree line that prints the same leaf with the same duration. Any entry that cannot be placed that
 * way makes the whole red `ambiguous` with no identities (#543, Orca session c9926f89).
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface AcceptanceFailureIdentity {
  /** sha256(file, testPath, diagnosticHash): the stored key. Comparisons use `testIdKey` (file and test path only). */
  key: string;
  file: string;
  testPath: string[];
  diagnosticHash: string;
}

export type FailureIdentityParseStatus = "complete" | "unsupported" | "ambiguous";
export type OutcomeDialect = "node-tap" | "node-spec" | "vitest" | "jest" | "pytest";

export interface FailureIdentityParse {
  identities: AcceptanceFailureIdentity[];
  parseStatus: FailureIdentityParseStatus;
  /** The runners' own failure count (summed over the blocks), null when a block did not print one. */
  reportedFailures: number | null;
  blockCount: number;
}

export interface TestOutcomeParse extends FailureIdentityParse {
  dialects: OutcomeDialect[];
  /** How many tests the runners say they ran; null when any recognized block printed no total. */
  tests: number | null;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
/** CSI sequences and OSC 8 hyperlinks (vitest and jest print both on a terminal; a pipe usually has neither). */
const TERMINAL = /\u001B\[[0-9;?]*[A-Za-z]|\u001B\]8;[^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const strip = (text: string): string => text.replace(TERMINAL, "");

/** The key two runs share for the same test, whatever its failure message said. */
export function testIdKey(file: string, testPath: readonly string[]): string {
  return sha256(`${file}\0${testPath.join("\0")}`);
}

const TEST_DIRECTORY = /(^|\/)(?:test|tests|__tests__|spec)\//;
const TEST_FILE = /(?:\.(?:test|spec)\.[^/]+$)|(?:_test\.go$)|(?:(?:^|\/)test_[^/]*\.py$)|(?:_test\.py$)/i;
const SUPPORT_FILE = /(?:(?:^|\/)conftest\.py$)|(?:(?:^|\/)[^/]*\.setup\.[^/]+$)|(?:(?:^|\/)(?:vitest|jest|pytest)\.config\.[^/]+$)|(?:(?:^|\/)pytest\.ini$)/i;

/** A file a runner treats as a test: a test-named file, or any file under a test directory. */
export function isTestPath(path: string): boolean {
  return TEST_FILE.test(path) || TEST_DIRECTORY.test(path);
}

/**
 * A file that shapes how tests run without being a test itself: fixtures and helpers under a test directory, `conftest.py`,
 * `*.setup.*`, a runner's own config. A change touching one may make any test intermittent, so ownership counts it.
 */
export function isTestSupportPath(path: string): boolean {
  return SUPPORT_FILE.test(path) || (TEST_DIRECTORY.test(path) && !TEST_FILE.test(path));
}

function realpathAllowMissing(value: string): string | null {
  let current = resolve(value);
  const suffix: string[] = [];
  while (true) {
    try { return join(realpathSync(current), ...suffix); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      const parent = dirname(current);
      if (parent === current) return null;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * A repository-relative path for `value`, or null when it is outside `cwd` or a URL -- or, with `mustExist`, names no file
 * that exists. The TAP reader keeps the rule #508 shipped (a missing file is still a path); the other dialects need the file.
 */
function repoPath(value: string, cwd: string, mustExist = false): string | null {
  const slash = value.trim().replaceAll("\\", "/");
  if (slash === "" || slash.startsWith("file://")) return null;
  const canonicalCwd = realpathAllowMissing(cwd);
  if (canonicalCwd === null) return null;
  const candidate = isAbsolute(value) ? value : join(canonicalCwd, slash.replace(/^\.\//, ""));
  const canonicalCandidate = realpathAllowMissing(candidate);
  if (canonicalCandidate === null || (mustExist && !existsSync(canonicalCandidate))) return null;
  const normalized = relative(canonicalCwd, canonicalCandidate).split(sep).join("/").replaceAll("\\", "/");
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) return null;
  return normalized;
}

function normalizeText(value: string, cwd: string): string {
  let text = value.replaceAll(resolve(cwd), "<cwd>");
  const canonicalCwd = realpathAllowMissing(cwd);
  if (canonicalCwd !== null) text = text.replaceAll(canonicalCwd, "<cwd>");
  return text.replaceAll("\\", "/").replace(/:\d+(?::\d+)?(?=['"\s)]|$)/g, ":<position>").replace(/\b\d+(?:\.\d+)?\s*m?s\b/gi, "<duration>").trim();
}

function identityOf(file: string, testPath: string[], diagnostic: string): AcceptanceFailureIdentity {
  const diagnosticHash = sha256(diagnostic);
  return { key: sha256(`${file}\0${testPath.join("\0")}\0${diagnosticHash}`), file, testPath, diagnosticHash };
}

const byIdentity = (a: AcceptanceFailureIdentity, b: AcceptanceFailureIdentity): number =>
  a.file.localeCompare(b.file) || a.testPath.join("\0").localeCompare(b.testPath.join("\0")) || a.key.localeCompare(b.key);

// ---------------------------------------------------------------------------------------------------------------------
// node:test TAP (moved verbatim from acceptanceFailureIdentity.ts, #508/#558; the file must now exist in the tree)

interface SubtestFrame { indent: number; name: string }
interface FailureFrame { indent: number; name: string; file: string; testPath: string[]; diagnostic: string[]; fileFailure: boolean }

const SUBTEST = /^\s*# Subtest: (.+?)\s*$/;
const NOT_OK = /^\s*not ok\s+\d+(?:\s+-\s*(.*?))?\s*$/;
const DIAGNOSTIC_FIELD = /^\s{2,}(error|failureType|code|actual|expected|operator|message|cause|location|type):\s*(.*)$/;
const BLOCK_SCALAR = /^[|>][-+]?$/;
const FAILURE_SUFFIX = /\.(?:test|spec)\.[^/]+$/i;
const TAP_TEST_DIRECTORY = /(^|\/)(?:test|tests|__tests__|spec)\//;

const tapFileName = (value: string): boolean => TAP_TEST_DIRECTORY.test(value) || FAILURE_SUFFIX.test(value);

function normalizedDiagnostic(lines: readonly string[], cwd: string): string | null {
  const selected: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const match = DIAGNOSTIC_FIELD.exec(line);
    if (match === null) continue;
    const field = match[1]!;
    if (field === "location" || field === "type") continue;
    let value = match[2]!.trim();
    if (BLOCK_SCALAR.test(value)) {
      const indent = /^\s*/.exec(line)![0].length;
      const body: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1]!;
        if (next.trim() === "" || /^\s*/.exec(next)![0].length <= indent) break;
        body.push(next.trim());
        index += 1;
      }
      value = body.join("\n").trim();
    }
    if (value === "" || value === "subtestsFailed") continue;
    value = value.replaceAll(resolve(cwd), "<cwd>");
    const canonicalCwd = realpathAllowMissing(cwd);
    if (canonicalCwd !== null) value = value.replaceAll(canonicalCwd, "<cwd>");
    value = value.replaceAll("\\", "/");
    value = value.replace(/:\d+(?::\d+)?(?=['"\s]|$)/g, ":<position>");
    value = value.replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, "<duration>");
    selected.push(`${match[1]}:${value}`);
  }
  if (selected.length === 0) return null;
  return selected.sort().join("\n");
}

function locationFile(lines: readonly string[], cwd: string): string | null {
  for (const line of lines) {
    const match = /^\s{2,}location:\s*'(.+?):\d+:\d+'\s*$/.exec(line);
    if (match === null) continue;
    const file = repoPath(match[1]!, cwd);
    if (file !== null) return file;
  }
  return null;
}

function tapBlock(output: string, cwd: string): FailureIdentityParse {
  const text = strip(output);
  if (!/^TAP version \d+\s*$/m.test(text)) return { identities: [], parseStatus: "unsupported", reportedFailures: null, blockCount: 1 };
  const frames: SubtestFrame[] = [];
  const childFiles = new Set<string>();
  const identities: AcceptanceFailureIdentity[] = [];
  const seenTestPaths = new Set<string>();
  let failure: FailureFrame | null = null;
  let malformed = false;
  let reportedFailures: number | null = null;

  const addFailure = (current: FailureFrame): void => {
    if (current.diagnostic.some((line) => /^\s{2,}type:\s*'suite'\s*$/.test(line))
      && current.diagnostic.some((line) => /^\s{2,}failureType:\s*'subtestsFailed'\s*$/.test(line))) return;
    const diagnostic = normalizedDiagnostic(current.diagnostic, cwd);
    if (diagnostic === null) { malformed = true; return; }
    const pathKey = `${current.file}\0${current.testPath.join("\0")}`;
    if (seenTestPaths.has(pathKey)) { malformed = true; return; }
    seenTestPaths.add(pathKey);
    identities.push(identityOf(current.file, current.testPath, diagnostic));
    if (current.testPath.length > 0) childFiles.add(current.file);
  };
  const resolveFailure = (current: FailureFrame): void => {
    const fileFrame = [...frames].reverse().find((frame) => tapFileName(frame.name));
    const candidateFile = tapFileName(current.name) ? current.name : fileFrame?.name ?? locationFile(current.diagnostic, cwd);
    if (candidateFile === undefined || candidateFile === null) { malformed = true; return; }
    const file = repoPath(candidateFile, cwd);
    if (file === null) { malformed = true; return; }
    const fileFailure = tapFileName(current.name);
    const testPath = fileFailure ? [] : [...frames.filter((frame) => frame.name !== candidateFile).map((frame) => frame.name), current.name];
    if (testPath.some((part) => part === "")) { malformed = true; return; }
    current.file = file;
    current.fileFailure = fileFailure;
    current.testPath = testPath;
    if (fileFailure && childFiles.has(file)) return;
    addFailure(current);
  };
  const finishFailure = (): void => {
    if (failure === null) return;
    resolveFailure(failure);
    failure = null;
  };

  for (const line of text.split(/\r?\n/)) {
    const summary = /^# fail (\d+)\s*$/.exec(line);
    if (summary !== null) reportedFailures = Number(summary[1]);
    if (failure !== null) {
      if (/^\s*\.\.\.\s*$/.test(line)) { finishFailure(); continue; }
      (failure as FailureFrame).diagnostic.push(line);
      continue;
    }
    const subtest = SUBTEST.exec(line);
    if (subtest !== null) {
      const indent = /^\s*/.exec(line)![0].length;
      while (frames.at(-1) !== undefined && frames.at(-1)!.indent >= indent) frames.pop();
      frames.push({ indent, name: subtest[1]!.trim() });
      continue;
    }
    const notOk = NOT_OK.exec(line);
    if (notOk === null) continue;
    const indent = /^\s*/.exec(line)![0].length;
    while (frames.at(-1) !== undefined && frames.at(-1)!.indent >= indent) frames.pop();
    failure = { indent, file: "", testPath: [], diagnostic: [], fileFailure: false, name: (notOk[1] ?? "").trim() };
  }
  finishFailure();
  if (reportedFailures === null || reportedFailures !== identities.length) malformed = true;
  identities.sort(byIdentity);
  return { identities, parseStatus: malformed ? "ambiguous" : "complete", reportedFailures, blockCount: 1 };
}

/** node:test TAP only, every `TAP version` block (the parser #508 shipped; kept for its callers). */
export function failureIdentitiesOf(output: string, reporter: "node-test-tap-v1", cwd: string): FailureIdentityParse {
  void reporter;
  const text = strip(output);
  const starts = [...text.matchAll(/^TAP version \d+\s*$/gm)];
  if (starts.length === 0) return { identities: [], parseStatus: "unsupported", reportedFailures: null, blockCount: 0 };
  const blocks = starts.map((match, index) => tapBlock(text.slice(match.index ?? 0, starts[index + 1]?.index ?? text.length), cwd));
  return combine(blocks);
}

function combine(blocks: readonly FailureIdentityParse[]): FailureIdentityParse {
  const identities = new Map<string, AcceptanceFailureIdentity>();
  for (const block of blocks) for (const identity of block.identities) identities.set(identity.key, identity);
  const reportedFailures = blocks.every((block) => block.reportedFailures !== null)
    ? blocks.reduce((total, block) => total + block.reportedFailures!, 0) : null;
  return {
    identities: [...identities.values()].sort(byIdentity),
    parseStatus: blocks.some((block) => block.parseStatus !== "complete") ? "ambiguous" : "complete",
    reportedFailures, blockCount: blocks.reduce((total, block) => total + block.blockCount, 0),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// node:test spec reporter: `ℹ tests N` and `ℹ fail N`, then `✖ failing tests:` with `test at <file>:L:C` and `✖ <leaf> (<duration>)`
// per failure. The leaf's describe path is read from the tree above the summary: the one line printing exactly that leaf and
// duration, and the `▶ <suite>` lines it is indented under. Anything else -- a second summary, a cancelled test, a leaf
// printed twice or never, a line that breaks the indentation, a count that does not match -- names no test at all.
const SPEC_ENTRY = /^test at (.+):\d+:\d+\s*$/;
const SPEC_FAILURE = /^✖ (.+) \(\d+(?:\.\d+)?m?s\)$/;
const indentOf = (line: string): number => /^ */.exec(line)![0].length;

function nodeSpecIdentities(lines: readonly string[], summaryAt: number, failed: number, cwd: string): AcceptanceFailureIdentity[] | null {
  const markers = lines.flatMap((line, index) => (/^✖ failing tests:\s*$/.test(line) && index > summaryAt ? [index] : []));
  if (failed === 0) return [];
  if (markers.length !== 1) return null;
  const tree = lines.slice(0, summaryAt);
  const identities = new Map<string, AcceptanceFailureIdentity>();
  for (let index = markers[0]! + 1; index < lines.length; index += 1) {
    const entry = SPEC_ENTRY.exec(lines[index]!);
    if (entry === null) continue;
    const header = (lines[index + 1] ?? "").trimEnd();
    if (/\) # TODO$/.test(header)) continue; // a failing todo test is listed but is not a failure
    const leaf = SPEC_FAILURE.exec(header)?.[1];
    const file = repoPath(entry[1]!, cwd, true);
    if (leaf === undefined || file === null) return null;
    const at = tree.flatMap((line, row) => (line.slice(indentOf(line)) === header ? [row] : []));
    if (at.length !== 1) return null;
    const indent = indentOf(tree[at[0]!]!);
    const previous = tree[at[0]! - 1] ?? "";
    // A suite, or a test with subtests, closes below its children (or right under its own `▶` line): not a leaf.
    if (indentOf(previous) > indent || previous === `${" ".repeat(indent)}▶ ${leaf}`) return null;
    const testPath = indent === 0 && leaf === entry[1] ? [] : [leaf];
    for (let row = at[0]! - 1, need = indent; need > 0; row -= 1) {
      if (row < 0) return null;
      const line = tree[row]!;
      if (indentOf(line) >= need && line.trim() !== "") continue;
      const suite = /^( *)▶ (.+)$/.exec(line);
      if (suite === null || suite[1]!.length !== need - 2) return null;
      testPath.unshift(suite[2]!);
      need -= 2;
    }
    const body = lines.slice(index + 2).find((line) => line.trim() !== "") ?? "";
    // Two entries with one path collapse here, and the count below then refuses the run.
    identities.set(testIdKey(file, testPath), identityOf(file, testPath, normalizeText(SPEC_ENTRY.test(body) ? "" : body, cwd)));
  }
  return identities.size === failed ? [...identities.values()].sort(byIdentity) : null;
}

function nodeSpecBlock(text: string, cwd: string): DialectParse | null {
  const totals = [...text.matchAll(/^ℹ tests (\d+)\s*$/gm)];
  const fails = [...text.matchAll(/^ℹ fail (\d+)\s*$/gm)];
  if (totals.length === 0 || fails.length === 0) return null;
  // Every invocation's failures (`node --test || node --test` prints two summaries): an earlier red is not hidden.
  const failed = fails.reduce((total, match) => total + Number(match[1]), 0);
  const counts = { reportedFailures: failed, blockCount: totals.length, tests: Number(totals.at(-1)![1]) };
  const cancelled = [...text.matchAll(/^ℹ cancelled (\d+)\s*$/gm)].reduce((total, match) => total + Number(match[1]), 0);
  const lines = text.split(/\r?\n/);
  const identities = totals.length === 1 && fails.length === 1 && cancelled === 0
    ? nodeSpecIdentities(lines, lines.findIndex((line) => /^ℹ tests \d+\s*$/.test(line)), failed, cwd) : null;
  return identities === null
    ? { identities: [], parseStatus: failed === 0 ? "complete" : "ambiguous", ...counts }
    : { identities, parseStatus: "complete", ...counts };
}

// ---------------------------------------------------------------------------------------------------------------------
// vitest default reporter: ` FAIL  <file> > <suite> > <test>`; a suite that failed to load is ` FAIL  <file> [ <file> ]`.

interface DialectParse extends FailureIdentityParse { tests: number | null }

function countOf(summary: string, word: string): number {
  const match = new RegExp(`(\\d+) ${word}\\b`).exec(summary);
  return match === null ? 0 : Number(match[1]);
}

function vitestBlock(text: string, cwd: string): DialectParse | null {
  const testsLine = /^\s*Tests\s{2,}(.*?)\((\d+)\)\s*$/m.exec(text);
  const filesLine = /^\s*Test Files\s{2,}(.*?)\((\d+)\)\s*$/m.exec(text);
  if (testsLine === null || filesLine === null) return null;
  const failed = countOf(testsLine[1]!, "failed"), failedFiles = countOf(filesLine[1]!, "failed");
  const errors = /^\s*Errors\s{2,}(\d+) errors?\b/m.exec(text);
  let malformed = errors !== null && Number(errors[1]) > 0;
  const identities = new Map<string, AcceptanceFailureIdentity>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s?FAIL {2}.*\s\[ .* \]\s*$/.test(line)) { malformed = true; continue; }
    const match = /^\s?FAIL {2}(\S.*?) > (.+?)\s*$/.exec(line);
    if (match === null) continue;
    const file = repoPath(match[1]!, cwd, true);
    if (file === null) { malformed = true; continue; }
    const testPath = match[2]!.split(" > ");
    const identity = identityOf(file, testPath, normalizeText(lines[index + 1] ?? "", cwd));
    if (!identities.has(testIdKey(file, testPath))) identities.set(testIdKey(file, testPath), identity);
  }
  const distinctFiles = new Set([...identities.values()].map((identity) => identity.file)).size;
  if (identities.size !== failed || distinctFiles !== failedFiles) malformed = true;
  return { identities: [...identities.values()].sort(byIdentity), parseStatus: malformed ? "ambiguous" : "complete",
    reportedFailures: failed, blockCount: 1, tests: Number(testsLine[2]) };
}

// jest default reporter (stderr): `FAIL <file>`, then `  ● <suite> › <test>` per failing test.
function jestBlock(text: string, cwd: string): DialectParse | null {
  const testsLine = /^Tests:\s+(.*?)(\d+) total\s*$/m.exec(text);
  if (testsLine === null) return null;
  const failed = countOf(testsLine[1]!, "failed");
  const suitesLine = /^Test Suites:\s+(.*?)\d+ total\s*$/m.exec(text);
  const failedSuites = suitesLine === null ? 0 : countOf(suitesLine[1]!, "failed");
  let malformed = /^Jest: .*threshold/im.test(text);
  const identities = new Map<string, AcceptanceFailureIdentity>();
  let file: string | null | undefined;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const header = /^(PASS|FAIL) (\S.*?)(?: \(\d+(?:\.\d+)? m?s\))?\s*$/.exec(line);
    if (header !== null) { file = header[1] === "FAIL" ? repoPath(header[2]!, cwd, true) : undefined; if (file === null) malformed = true; continue; }
    const bullet = /^ {2}● (.+?)\s*$/.exec(line);
    if (bullet === null || file === undefined) continue;
    if (/^(?:Validation|Deprecation) Warning:?$/.test(bullet[1]!)) continue;
    if (bullet[1] === "Test suite failed to run") { malformed = true; continue; }
    if (file === null) continue;
    const testPath = bullet[1]!.split(" › ");
    const next = lines.slice(index + 1).find((candidate) => candidate.trim() !== "") ?? "";
    if (!identities.has(testIdKey(file, testPath))) identities.set(testIdKey(file, testPath), identityOf(file, testPath, normalizeText(next, cwd)));
  }
  const distinctFiles = new Set([...identities.values()].map((identity) => identity.file)).size;
  if (identities.size !== failed || distinctFiles !== failedSuites) malformed = true;
  return { identities: [...identities.values()].sort(byIdentity), parseStatus: malformed ? "ambiguous" : "complete",
    reportedFailures: failed, blockCount: 1, tests: Number(testsLine[2]) };
}

// pytest default terminal report: the short summary's `FAILED <nodeid> - <message>` lines and the final `== … in Xs ==` line.
function pytestBlock(text: string, cwd: string): DialectParse | null {
  const summaries = [...text.matchAll(/^=+ (.+?) in \d+(?:\.\d+)?s(?: \([^)]*\))? =+\s*$/gm)];
  const summary = summaries.at(-1)?.[1];
  if (summary === undefined || !/\b(?:passed|failed|errors?|skipped|xfailed|xpassed|deselected|no tests ran)\b/.test(summary)) return null;
  const failed = countOf(summary, "failed");
  let malformed = countOf(summary, "error") + countOf(summary, "errors") > 0 || /^ERROR /m.test(text);
  const identities = new Map<string, AcceptanceFailureIdentity>();
  for (const match of text.matchAll(/^FAILED (\S+?)(?: - (.*))?\s*$/gm)) {
    const [path, ...rest] = match[1]!.split("::");
    const file = repoPath(path!, cwd, true);
    if (file === null || rest.length === 0) { malformed = true; continue; }
    if (!identities.has(testIdKey(file, rest))) identities.set(testIdKey(file, rest), identityOf(file, rest, normalizeText(match[2] ?? "", cwd)));
  }
  if (identities.size !== failed) malformed = true;
  const tests = ["passed", "failed", "skipped", "xfailed", "xpassed"].reduce((total, word) => total + countOf(summary, word), 0);
  return { identities: [...identities.values()].sort(byIdentity), parseStatus: malformed ? "ambiguous" : "complete",
    reportedFailures: failed, blockCount: 1, tests };
}

/**
 * Every recognized runner block in one command's output (stdout then stderr, as the check recorded them). Two non-TAP
 * dialects in one output cannot be told apart line by line, so that is `ambiguous`.
 */
export function parseTestOutcomes(output: string, cwd: string): TestOutcomeParse {
  const text = strip(output);
  const dialects: OutcomeDialect[] = [];
  const parts: DialectParse[] = [];
  const tap = failureIdentitiesOf(text, "node-test-tap-v1", cwd);
  if (tap.blockCount > 0) {
    dialects.push("node-tap");
    const totals = [...text.matchAll(/^# tests (\d+)$/gm)];
    parts.push({ ...tap, tests: totals.length === 0 ? null : Number(totals.at(-1)![1]) });
  }
  const others: Array<[OutcomeDialect, DialectParse | null]> = [["node-spec", nodeSpecBlock(text, cwd)], ["vitest", vitestBlock(text, cwd)], ["jest", jestBlock(text, cwd)], ["pytest", pytestBlock(text, cwd)]];
  const found = others.filter(([, parse]) => parse !== null) as Array<[OutcomeDialect, DialectParse]>;
  for (const [dialect, parse] of found) { dialects.push(dialect); parts.push(parse); }
  if (parts.length === 0) return { identities: [], parseStatus: "unsupported", reportedFailures: null, blockCount: 0, dialects, tests: null };
  const combined = combine(parts);
  const tests = parts.every((part) => part.tests !== null) ? parts.reduce((total, part) => total + part.tests!, 0) : null;
  return { ...combined, ...(found.length > 1 ? { parseStatus: "ambiguous" as const } : {}), dialects, tests };
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole-re-run judgment (V1-b). Pure: the caller ran the observations.

export interface Observation {
  exit: string;
  parse: FailureIdentityParse;
  /** True when this run was cut by its time bound (its exit says so too). */
  timedOut: boolean;
}

export type JudgedClassification =
  /** Red first, a whole re-run of the unchanged command exited 0, every red run named its tests, none of them owned. */
  | "intermittent"
  /** As `intermittent`, but some red run's tests could not be read, and the change touched no test or support file. */
  | "intermittent-unidentified"
  /** Red first, a re-run exited 0, but a red test lives in a file the change touched (or the change touched test support). */
  | "intermittent-introduced"
  /** Red first, a re-run exited 0, some red run named no tests, and the change touched test or support files. */
  | "intermittent-unidentified-touched"
  /** Red in every run. */
  | "consistent"
  /** No re-run exited 0 and at least one was cut by its time bound: not observed either way. */
  | "unobserved"
  /** A re-run exited 0 but the change's own paths could not be read, so ownership is unknown: today's red stands. */
  | "ownership-unavailable";

export interface Judgment {
  verdict: "pass" | "fail";
  classification: JudgedClassification;
  /** Every failing test any red run named (union, by `testIdKey`). */
  identities: AcceptanceFailureIdentity[];
  /** The identities in files the change touched. */
  owned: AcceptanceFailureIdentity[];
  /** The test and support files the change touched (listed when they decide the verdict). */
  touchedTestFiles: string[];
  /** The index of the re-run that exited 0, when one did. */
  greenRun: number | null;
}

/**
 * The rule: a command whose first run is red passes only when (1) a whole re-run of the unchanged command exited 0, and
 * (2) no failing test any run named is in a file the change touched, and the change touched no test support, and (3) when
 * some red run's tests could not be read, the change touched no test or support file at all. Precondition: the first
 * observation is red (a green first run is never judged).
 * `changed` is the change's own paths; it is read only when (1) holds.
 */
export function judgeObservations(observations: readonly Observation[], changed: readonly string[] | null): Judgment {
  const red = observations.filter((observation) => observation.exit !== "0");
  const identities = new Map<string, AcceptanceFailureIdentity>();
  for (const observation of red) for (const identity of observation.parse.identities) identities.set(testIdKey(identity.file, identity.testPath), identity);
  const all = [...identities.values()].sort(byIdentity);
  // The caller judges only a red first run, so a green observation is always a re-run.
  const greenIndex = observations.findIndex((observation) => observation.exit === "0");
  const base = { identities: all, owned: [] as AcceptanceFailureIdentity[], touchedTestFiles: [] as string[], greenRun: greenIndex < 0 ? null : greenIndex };
  if (greenIndex < 0) {
    const unobserved = observations.slice(1).some((observation) => observation.timedOut);
    return { ...base, verdict: "fail", classification: unobserved ? "unobserved" : "consistent" };
  }
  if (changed === null) return { ...base, verdict: "fail", classification: "ownership-unavailable" };
  const changedSet = new Set(changed);
  const touchedTestFiles = [...changedSet].filter((path) => isTestPath(path) || isTestSupportPath(path)).sort();
  const support = touchedTestFiles.filter(isTestSupportPath);
  const owned = all.filter((identity) => changedSet.has(identity.file));
  if (owned.length > 0 || (support.length > 0 && all.length > 0)) {
    return { ...base, verdict: "fail", classification: "intermittent-introduced", owned, touchedTestFiles };
  }
  const unidentified = red.some((observation) => observation.parse.parseStatus !== "complete" || observation.parse.identities.length === 0);
  if (unidentified) {
    return touchedTestFiles.length > 0
      ? { ...base, verdict: "fail", classification: "intermittent-unidentified-touched", touchedTestFiles }
      : { ...base, verdict: "pass", classification: "intermittent-unidentified" };
  }
  return { ...base, verdict: "pass", classification: "intermittent" };
}
