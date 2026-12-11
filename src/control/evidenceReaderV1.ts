import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { controlAgentsPath, evidenceReaderIdentity, runControlPayload } from "./command.js";
import { MAX_CONTROL_BYTES } from "./evidence.js";

// Protocol 1 limits count the LF. The item limit leaves room around the complete legacy response.
const OPEN_BYTES = 128 * 1024;
const REQUEST_BYTES = 1024;
const ITEM_BYTES = MAX_CONTROL_BYTES + 256;
const REFUSAL_BYTES = 128 * 1024;

// Open owns the transport shape and order. The unary pipeline owns all envelope and member validation.
const openSchema = z.object({
  type: z.literal("open"),
  protocol: z.literal(1),
  input: z.custom<object>((value) => value !== null && typeof value === "object" && !Array.isArray(value)),
  refs: z.array(z.unknown()).min(2).max(8),
}).strict();
const requestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("read"), ordinal: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("close") }).strict(),
]);

function invalidFrame(): Error {
  return new Error("control-evidence-reader-frame-invalid");
}

async function* requestFrames(input: Readable): AsyncGenerator<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let parts: Buffer[] = [];
  let bytes = 0;
  let limit = OPEN_BYTES;
  for await (const chunk of input.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.length : newline;
      bytes += end - offset;
      // Reserve LF even when it has yet to arrive. Overflow never reaches concat or decoding.
      if (bytes + 1 > limit) throw new Error("control-evidence-reader-frame-too-large");
      if (end > offset) parts.push(chunk.subarray(offset, end));
      if (newline === -1) break;

      let frame: unknown;
      try {
        frame = JSON.parse(decoder.decode(Buffer.concat(parts, bytes))) as unknown;
      } catch {
        throw invalidFrame();
      }
      offset = newline + 1;
      parts = [];
      bytes = 0;
      limit = REQUEST_BYTES;
      yield frame;
    }
  }
}

async function writeFrame(output: Writable, line: string, limit: number): Promise<void> {
  if (Buffer.byteLength(line) > limit) throw new Error("control-evidence-reader-response-too-large");
  await new Promise<void>((done, fail) => {
    output.write(line, (error) => error ? fail(new Error("control-evidence-reader-output-failed")) : done());
  });
}

export async function runEvidenceReader(argv: string[], input: Readable, output: Writable): Promise<number> {
  controlAgentsPath(argv);
  const readArgv = ["read-evidence", ...argv.slice(1)];
  let scope: z.infer<typeof openSchema> | undefined;
  let nextOrdinal = 0;
  let refused = false;
  const stopReading = () => input.destroy();
  output.on("error", stopReading);
  try {
    for await (const frame of requestFrames(input)) {
      // A chunk can already contain another request when the stream fails during an awaited write.
      if (input.errored !== null) throw input.errored;
      if (scope === undefined) {
        const open = openSchema.safeParse(frame);
        if (!open.success) throw invalidFrame();
        scope = open.data;
        await writeFrame(output, `${JSON.stringify({ type: "ready", ...await evidenceReaderIdentity() })}\n`, REQUEST_BYTES);
        continue;
      }

      const request = requestSchema.safeParse(frame);
      if (!request.success) throw invalidFrame();
      if (request.data.type === "close") {
        await writeFrame(output, '{"type":"closed"}\n', REQUEST_BYTES);
        return 0;
      }
      const { ordinal } = request.data;
      if (refused || ordinal !== nextOrdinal || ordinal >= scope.refs.length) throw invalidFrame();

      const { input: envelope, refs } = scope;
      const result = await runControlPayload(readArgv, () => ({ input: envelope, ref: refs[ordinal] }));
      if (result.code === 0) {
        // Unary already validated and counted this JSON plus LF. Reuse the encoded object verbatim.
        await writeFrame(output, `{"type":"item","ordinal":${ordinal},"result":${result.stdout.slice(0, -1)}}\n`, ITEM_BYTES);
        nextOrdinal += 1;
      } else {
        await writeFrame(output, `${JSON.stringify({ type: "refused", ordinal, code: result.code, stderr: result.stderr })}\n`, REFUSAL_BYTES);
        refused = true;
      }
    }
    throw new Error("control-evidence-reader-unexpected-eof");
  } catch (error) {
    if (input.errored !== null) throw new Error("control-evidence-reader-input-failed");
    throw error;
  } finally {
    output.off("error", stopReading);
    input.destroy();
  }
}
