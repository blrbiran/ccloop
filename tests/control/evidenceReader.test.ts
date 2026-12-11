import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { ArtifactRefV1 } from "../../src/control/protocol.js";
import { controlContract, FIXTURE_SELECTION, startEnvelope } from "./agentsFixture.js";

const binary = resolve("dist/cli.js");
const OPEN_BYTES = 128 * 1024;
const REQUEST_BYTES = 1024;
const LEGACY_BYTES = 16 * 1024 * 1024;
const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const buildCommit = async () => JSON.parse(await readFile(resolve("dist/build-info.json"), "utf8")).commit;

const fixtureRoots: string[] = [];

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ccloop-reader-")));
  fixtureRoots.push(root);
  const sourceDir = join(root, "source-中");
  const evidenceDir = join(sourceDir, "control", "evidence");
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const agents = join(root, "agents.json");
  await writeFile(agents, "{}\n", { mode: 0o600 });
  const input = startEnvelope({ sourceDir, targetRepo: root, contract: controlContract(root), agent: FIXTURE_SELECTION, configHash: "a".repeat(64) });
  const evidence = async (artifactId: string, bytes: Buffer | string) => {
    const path = join(evidenceDir, `${artifactId}.bin`);
    await writeFile(path, bytes, { mode: 0o600 });
    return { path, ref: { artifactId, hash: sha256(bytes) } };
  };
  return { root, agents, input, evidence, open: (refs: unknown[]) => ({ type: "open", protocol: 1, input, refs }) };
}

function start(method: string, agents?: string, env = process.env) {
  const args = agents === undefined ? [] : ["--agents", agents];
  return spawn(process.execPath, [binary, "control", method, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
}

function waitForExit(child: ChildProcessByStdio<Writable, Readable, Readable>) {
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  return new Promise<{ code: number | null; stderr: string }>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => done({ code, stderr }));
  });
}

async function unary(method: string, input: unknown, agents?: string) {
  const child = start(method, agents);
  const exited = waitForExit(child);
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stdin.end(frame(input));
  return { ...await exited, stdout };
}

const readers = new Map<ReturnType<typeof start>, ReturnType<typeof waitForExit>>();
afterEach(async () => {
  for (const [child, exited] of readers) {
    child.kill();
    await exited;
  }
  readers.clear();
  await Promise.all(fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function session(agents: string, env?: NodeJS.ProcessEnv) {
  const child = start("evidence-reader", agents, env);
  const exited = waitForExit(child);
  readers.set(child, exited);
  child.stdin.on("error", () => { /* Report child exit through the reply or exit promise. */ });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function line(): Promise<string> {
    const next = await lines.next();
    if (next.done) throw new Error(`expected a reply; peer exited with ${JSON.stringify(await exited)}`);
    return next.value;
  }
  return {
    line,
    send: (value: unknown) => child.stdin.write(frame(value)),
    write: (bytes: Buffer | string) => child.stdin.write(bytes),
    end: () => child.stdin.end(),
    reply: async () => JSON.parse(await line()),
    async finish(code: number, stderr = "") {
      expect((await lines.next()).done, "unexpected extra response").toBe(true);
      expect(await exited).toEqual({ code, stderr });
    },
  };
}

type Reader = ReturnType<typeof session>;
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function ready(reader: Reader) {
  expect(await reader.reply()).toEqual({ type: "ready", protocol: 1, commit: await buildCommit() });
}

async function close(reader: Reader) {
  reader.send({ type: "close" });
  expect(await reader.reply()).toEqual({ type: "closed" });
  await reader.finish(0);
}

async function unaryEvidence(f: Fixture, ref: unknown, input = f.input) {
  return unary("read-evidence", { input, ref }, f.agents);
}

async function refuses(reader: Reader, ordinal: number, expected: Awaited<ReturnType<typeof unary>>, code: 1 | 2, stderr: string) {
  expect(expected).toEqual({ code, stdout: "", stderr });
  reader.send({ type: "read", ordinal });
  expect(await reader.reply()).toEqual({ type: "refused", ordinal, code, stderr });
}

async function builtReader(): Promise<typeof import("../../src/control/evidenceReaderV1.js")> {
  return import(pathToFileURL(resolve("dist/src/control/evidenceReaderV1.js")).href);
}

it("decodes a split UTF-8 open and counts each subsequent frame independently", async () => {
  const { runEvidenceReader } = await builtReader();
  const f = await fixture();
  const { ref } = await f.evidence("evidence-split", "proof");
  const open = Buffer.from(frame(f.open([ref, ref])));
  const splitAt = open.indexOf(Buffer.from("中")) + 1;
  expect(splitAt).toBeGreaterThan(1);
  const read = frame({ type: "read", ordinal: 0 });
  const input = Readable.from([
    open.subarray(0, splitAt),
    Buffer.concat([open.subarray(splitAt), Buffer.from(" ".repeat(REQUEST_BYTES - read.length) + read + frame({ type: "close" }))]),
  ]);
  const replies: string[] = [];
  const output = new Writable({ write(chunk: Buffer, _encoding, callback) { replies.push(chunk.toString("utf8")); callback(); } });
  expect(await runEvidenceReader(["evidence-reader", "--agents", f.agents], input, output)).toBe(0);
  expect(replies).toEqual([
    frame({ type: "ready", protocol: 1, commit: await buildCommit() }),
    frame({ type: "item", ordinal: 0, result: { ...ref, base64: "cHJvb2Y=" } }),
    frame({ type: "closed" }),
  ]);
});

it("does not dispatch buffered requests after its input fails", async () => {
  const { runEvidenceReader } = await builtReader();
  const f = await fixture();
  const { ref } = await f.evidence("evidence-buffered", "ready");
  const input = new PassThrough();
  const replies: unknown[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const reply = JSON.parse(chunk.toString("utf8"));
      replies.push(reply);
      if (reply.type === "ready") input.destroy(new Error("fixture-input-error"));
      callback();
    },
  });
  const running = runEvidenceReader(["evidence-reader", "--agents", f.agents], input, output);
  input.write(frame(f.open([ref, ref])) + frame({ type: "read", ordinal: 0 }) + frame({ type: "close" }));
  await expect(running).rejects.toThrow(/^control-evidence-reader-input-failed$/);
  expect(replies).toEqual([{ type: "ready", protocol: 1, commit: await buildCommit() }]);
});

it("advertises the built peer's commit separately and preserves exact legacy features and unknown-command bytes", async () => {
  const f = await fixture();
  const commit = await buildCommit();
  expect(commit).toMatch(/^[a-f0-9]{40}$/);
  expect(await unary("evidence-reader-capability", {}, f.agents)).toEqual({ code: 0, stderr: "", stdout: frame({ protocol: 1, commit }) });
  expect(await unary("evidence-reader-capability", { extra: true }, f.agents)).toEqual({ code: 2, stderr: "control-request-invalid\n", stdout: "" });
  expect(await unary("evidence-reader-capability", {})).toEqual({ code: 1, stderr: "control-command-invalid\n", stdout: "" });
  expect(await unary("evidence-reader-capability", {}, "relative.json")).toEqual({ code: 2, stderr: "agents-table-invalid: table path is not absolute\n", stdout: "" });
  expect(await unary("features", {})).toEqual({ code: 0, stderr: "",
    stdout: '{"protocol":1,"tokenPolicy":"optional-v1","savedResultRecovery":"v1","agentInstallationUpdate":"v1","transcripts":"v1","attemptRef":"v1","memory":"v1"}\n' });
  expect(await unary("unknown-method", {}, f.agents)).toEqual({ code: 1, stderr: "control-command-invalid\n", stdout: "" });
});

it("answers each ordinal on an open pipe, matches unary bytes and re-reads repeated refs", async () => {
  const f = await fixture();
  const first = await f.evidence("evidence-first", "first\n");
  const baseline = await unaryEvidence(f, first.ref);
  expect(baseline).toEqual({ code: 0, stderr: "", stdout: frame({ ...first.ref, base64: "Zmlyc3QK" }) });
  const reader = session(f.agents);
  reader.send(f.open([first.ref, first.ref]));
  await ready(reader);
  reader.send({ type: "read", ordinal: 0 });
  expect(await reader.line()).toBe(`{"type":"item","ordinal":0,"result":${baseline.stdout.trimEnd()}}`);
  await writeFile(first.path, "changed");
  await refuses(reader, 1, await unaryEvidence(f, first.ref), 2, "control-evidence-hash-mismatch\n");
  await close(reader);
});

it("checks and opens only the requested member, leaving an unsent third unread after a refusal", async () => {
  const f = await fixture();
  const first = await f.evidence("evidence-first", "first");
  const second = { artifactId: "../invalid", hash: "a".repeat(64) };
  const third = await f.evidence("evidence-third", "third");
  // Observe actual opens in the real CLI without changing their flags, results or timing conditions.
  const trace = join(f.root, "opens");
  const hook = join(f.root, "trace.mjs");
  await writeFile(trace, "", { mode: 0o600 });
  await writeFile(hook, `
    import { appendFileSync, promises } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = promises.open;
    promises.open = (path, ...args) => {
      if (typeof path === 'string' && path.endsWith('.bin')) appendFileSync(${JSON.stringify(trace)}, path + '\\n');
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `, { mode: 0o600 });
  const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
  const reader = session(f.agents, env);
  reader.send(f.open([first.ref, second, third.ref]));
  await ready(reader);
  expect(await readFile(trace, "utf8")).toBe("");
  reader.send({ type: "read", ordinal: 0 });
  expect(await reader.reply()).toEqual({ type: "item", ordinal: 0, result: { ...first.ref, base64: "Zmlyc3Q=" } });
  expect(await readFile(trace, "utf8")).toBe(`${first.path}\n`);
  await refuses(reader, 1, await unaryEvidence(f, second), 2, "control-request-invalid\n");
  await close(reader);
  expect(await readFile(trace, "utf8")).toBe(`${first.path}\n`);
});

it.each([
  ["absent", "control-evidence-invalid", async (f: Fixture, _path: string, ref: ArtifactRefV1) => ({ ...ref, artifactId: "evidence-absent" })],
  ["foreign ID", "control-evidence-ref-invalid", async (_f: Fixture, _path: string, ref: ArtifactRefV1) => ({ ...ref, artifactId: "manifest-foreign" })],
  ["symlink", "control-evidence-invalid", async (f: Fixture, path: string, ref: ArtifactRefV1) => {
    const target = join(f.root, "same-bytes");
    await rename(path, target);
    await symlink(target, path);
    return ref;
  }],
] as const)("preserves the unary refusal for %s evidence", async (_case, code, alter) => {
  const f = await fixture();
  const { path, ref } = await f.evidence("evidence-first", "first");
  const refused = await alter(f, path, ref);
  const reader = session(f.agents);
  reader.send(f.open([refused, ref]));
  await ready(reader);
  await refuses(reader, 0, await unaryEvidence(f, refused), 2, `${code}\n`);
  await close(reader);
});

it.each(["missing source", "symlink source", "symlink agents path"] as const)("revalidates a %s between ordinals", async (change) => {
  const f = await fixture();
  const { ref } = await f.evidence("evidence-first", "first");
  const reader = session(f.agents);
  reader.send(f.open([ref, ref]));
  await ready(reader);
  reader.send({ type: "read", ordinal: 0 });
  expect(await reader.reply()).toEqual({ type: "item", ordinal: 0, result: { ...ref, base64: "Zmlyc3Q=" } });
  const path = change === "symlink agents path" ? f.agents : f.input.work.sourceDir;
  const moved = `${path}-moved`;
  await rename(path, moved);
  if (change !== "missing source") await symlink(moved, path);
  const error = change === "symlink agents path" ? "agents-table-invalid: table path is not a canonical regular file" : "control-request-invalid";
  await refuses(reader, 1, await unaryEvidence(f, ref), 2, `${error}\n`);
  await close(reader);
});

it("leaves source-path authorization for the ordinal even when the path does not exist at open", async () => {
  const f = await fixture();
  const { ref } = await f.evidence("evidence-first", "first");
  const path = f.input.work.sourceDir;
  const moved = `${path}-moved`;
  await rename(path, moved);
  const reader = session(f.agents);
  reader.send(f.open([ref, ref]));
  await ready(reader);
  await rename(moved, path);
  reader.send({ type: "read", ordinal: 0 });
  expect(await reader.reply()).toEqual({ type: "item", ordinal: 0, result: { ...ref, base64: "Zmlyc3Q=" } });
  await close(reader);
});

it("accepts two replies at the complete legacy encoded cap and refuses raw and encoded overflows independently", async () => {
  const f = await fixture();
  // Choose an ID length so that the remaining base64 budget is a whole number of quartets.
  let id = "evidence-boundary";
  const overhead = () => Buffer.byteLength(frame({ artifactId: id, hash: "a".repeat(64), base64: "" }));
  id += "x".repeat((LEGACY_BYTES - overhead()) % 4);
  const rawAtEncodedLimit = (LEGACY_BYTES - overhead()) / 4 * 3;
  const { ref } = await f.evidence(id, Buffer.alloc(rawAtEncodedLimit, 0x61));
  const encoded = await f.evidence("evidence-encoded", Buffer.alloc(LEGACY_BYTES, 0x62));
  const raw = await f.evidence("evidence-raw", Buffer.alloc(LEGACY_BYTES + 1, 0x63));
  const baseline = await unaryEvidence(f, ref);
  expect(baseline.code, baseline.stderr).toBe(0);
  expect(Buffer.byteLength(baseline.stdout)).toBe(LEGACY_BYTES);
  const reader = session(f.agents);
  reader.send(f.open([ref, ref, encoded.ref]));
  await ready(reader);
  for (const ordinal of [0, 1]) {
    reader.send({ type: "read", ordinal });
    const line = await reader.line();
    const wrapped = `{"type":"item","ordinal":${ordinal},"result":${baseline.stdout.trimEnd()}}\n`;
    expect(Buffer.byteLength(line + "\n")).toBeLessThanOrEqual(LEGACY_BYTES + 256);
    expect(sha256(line + "\n")).toBe(sha256(wrapped));
  }
  await refuses(reader, 2, await unaryEvidence(f, encoded.ref), 2, "control-response-too-large\n");
  await close(reader);
  const other = session(f.agents);
  other.send(f.open([raw.ref, ref]));
  await ready(other);
  await refuses(other, 0, await unaryEvidence(f, raw.ref), 2, "control-evidence-too-large\n");
  await close(other);
}, 20_000);

function padFrame(value: unknown, length: number): string {
  const line = frame(value);
  return `${" ".repeat(length - Buffer.byteLength(line))}${line}`;
}

it("counts frame bytes including LF and accepts a fragmented UTF-8 open at the exact limit", async () => {
  const f = await fixture();
  const { ref } = await f.evidence("evidence-first", "first");
  const open = Buffer.from(padFrame(f.open(Array.from({ length: 8 }, () => ref)), OPEN_BYTES));
  const split = open.indexOf(Buffer.from("中")) + 1;
  const reader = session(f.agents);
  reader.write(open.subarray(0, split));
  reader.write(open.subarray(split));
  await ready(reader);
  const read = padFrame({ type: "read", ordinal: 0 }, REQUEST_BYTES);
  reader.write(read.slice(0, -1));
  reader.write("\n");
  expect(await reader.reply()).toEqual({ type: "item", ordinal: 0, result: { ...ref, base64: "Zmlyc3Q=" } });
  await close(reader);
});

it.each([
  ["unknown open key", (f: Fixture) => frame({ ...f.open([{}, {}]), extra: true }), "control-evidence-reader-frame-invalid"],
  ["wrong protocol", (f: Fixture) => frame({ ...f.open([{}, {}]), protocol: 2 }), "control-evidence-reader-frame-invalid"],
  ["one ref", (f: Fixture) => frame(f.open([{}])), "control-evidence-reader-frame-invalid"],
  ["nine refs", (f: Fixture) => frame(f.open(Array.from({ length: 9 }, () => ({})))), "control-evidence-reader-frame-invalid"],
  ["invalid JSON", () => "{\n", "control-evidence-reader-frame-invalid"],
  ["invalid UTF-8", () => Buffer.from([0xff, 0x0a]), "control-evidence-reader-frame-invalid"],
  ["open LF one byte over", (f: Fixture) => padFrame(f.open([{}, {}]), OPEN_BYTES + 1), "control-evidence-reader-frame-too-large"],
  ["unterminated oversized open", () => " ".repeat(OPEN_BYTES), "control-evidence-reader-frame-too-large"],
] as const)("rejects %s before EOF", async (_case, bytes, error) => {
  const f = await fixture();
  const reader = session(f.agents);
  reader.write(bytes(f));
  await reader.finish(1, `${error}\n`);
});

it.each([
  ["future ordinal", { type: "read", ordinal: 1 }],
  ["new ref", { type: "read", ordinal: 0, ref: {} }],
  ["new envelope", { type: "read", ordinal: 0, input: {} }],
  ["second open", { type: "open", protocol: 1, input: {}, refs: [{}, {}] }],
  ["ordinal as string", { type: "read", ordinal: "0" }],
  ["extra close key", { type: "close", input: {} }],
] as const)("rejects a %s in the open session", async (_case, request) => {
  const f = await fixture();
  const reader = session(f.agents);
  reader.send(f.open([{}, {}]));
  await ready(reader);
  reader.send(request);
  await reader.finish(1, "control-evidence-reader-frame-invalid\n");
});

it.each(["repeat", "read after refusal", "past last ordinal"] as const)("rejects %s without dispatching another item", async (kind) => {
  const f = await fixture();
  const { ref } = await f.evidence("evidence-first", "first");
  const reader = session(f.agents);
  reader.send(f.open([ref, kind === "read after refusal" ? null : ref, ...(kind === "read after refusal" ? [ref] : [])]));
  await ready(reader);
  reader.send({ type: "read", ordinal: 0 });
  expect(await reader.reply()).toEqual({ type: "item", ordinal: 0, result: { ...ref, base64: "Zmlyc3Q=" } });
  if (kind === "read after refusal") await refuses(reader, 1, await unaryEvidence(f, null), 2, "control-request-invalid\n");
  if (kind === "past last ordinal") {
    reader.send({ type: "read", ordinal: 1 });
    expect(await reader.reply()).toEqual({ type: "item", ordinal: 1, result: { ...ref, base64: "Zmlyc3Q=" } });
  }
  reader.send({ type: "read", ordinal: kind === "repeat" ? 0 : 2 });
  await reader.finish(1, "control-evidence-reader-frame-invalid\n");
});

it("rejects an oversized request before its LF arrives and an incomplete close at EOF", async () => {
  const f = await fixture();
  const oversized = session(f.agents);
  oversized.send(f.open([{}, {}]));
  await ready(oversized);
  oversized.write(" ".repeat(REQUEST_BYTES));
  await oversized.finish(1, "control-evidence-reader-frame-too-large\n");
  const partial = session(f.agents);
  partial.send(f.open([{}, {}]));
  await ready(partial);
  partial.write('{"type":"close"}');
  partial.end();
  await partial.finish(1, "control-evidence-reader-unexpected-eof\n");
});
