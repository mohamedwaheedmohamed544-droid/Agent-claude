/**
 * Request body limits: enforced on actual bytes while streaming, independent of Content-Length.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { BODY_INITIAL_BYTES, CappedByteBuffer, publicRoute, readBodyText, readJson } from "@/lib/api";

const URL_ = "http://localhost/api/test-body";

/** A request whose body is streamed in the given chunks, with an optional (possibly false) Content-Length. */
function streamed(chunks: Uint8Array[], contentLength?: string, opts: { failAfter?: number } = {}) {
  let i = 0;
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (opts.failAfter !== undefined && i >= opts.failAfter) { ctrl.error(new Error("connection reset")); return; }
      if (i < chunks.length) { pulled++; ctrl.enqueue(chunks[i++]); } else ctrl.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }); // pull only when the reader asks
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (contentLength !== undefined) headers["content-length"] = contentLength;
  const req = new Request(URL_, { method: "POST", body, headers, duplex: "half" } as RequestInit);
  return { req, state: () => ({ pulled, cancelled }) };
}
const enc = (s: string) => new TextEncoder().encode(s);
const json = (n: number) => `"${"a".repeat(n - 2)}"`; // a JSON string literal of exactly n bytes

describe("readBodyText / readJson byte limits", () => {
  it("accepts a body exactly at the limit and refuses one byte more", async () => {
    expect(await readJson(new NextRequest(URL_, { method: "POST", body: json(100) }), 100)).toBe("a".repeat(98));
    await expect(readJson(new NextRequest(URL_, { method: "POST", body: json(101) }), 100)).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
  });

  it("counts UTF-8 bytes, not characters", async () => {
    const arabic = "م".repeat(40); // 40 characters, 80 bytes
    const body = JSON.stringify({ t: arabic }); // 8 + 80 bytes = 88 bytes, 48 characters
    expect(new TextEncoder().encode(body).byteLength).toBe(88);
    await expect(readJson(new NextRequest(URL_, { method: "POST", body }), 60)).rejects.toMatchObject({ status: 413 });
    expect(await readJson(new NextRequest(URL_, { method: "POST", body }), 88)).toEqual({ t: arabic });
    // A multibyte character split across chunks is decoded correctly.
    const b = enc(body);
    const { req } = streamed([b.slice(0, 9), b.slice(9)]);
    expect(await readJson(req as NextRequest, 88)).toEqual({ t: arabic });
  });

  it("enforces the limit without Content-Length and stops reading early", async () => {
    const chunk = enc("x".repeat(64));
    const { req, state } = streamed(Array.from({ length: 100 }, () => chunk));
    await expect(readBodyText(req, 200)).rejects.toMatchObject({ status: 413 });
    expect(state().cancelled).toBe(true);
    expect(state().pulled).toBeLessThan(10); // did not drain the remaining ~6 KB
  });

  it("does not trust an understated Content-Length", async () => {
    const { req, state } = streamed([enc("y".repeat(150)), enc("y".repeat(150))], "10");
    await expect(readBodyText(req, 200)).rejects.toMatchObject({ status: 413 });
    expect(state().cancelled).toBe(true);
  });

  it("refuses an oversized declared Content-Length before reading", async () => {
    const { req, state } = streamed([enc("{}")], "999999999");
    await expect(readBodyText(req, 1000)).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
    expect(state().pulled).toBe(0);
  });

  it("rejects a malformed Content-Length", async () => {
    for (const v of ["abc", "-5", "1e3", "12 34"]) {
      const { req } = streamed([enc("{}")], v);
      await expect(readBodyText(req, 1000)).rejects.toMatchObject({ status: 400, code: "bad_request" });
    }
  });

  it("treats an empty body as {} and malformed JSON as a SyntaxError", async () => {
    expect(await readJson(new NextRequest(URL_, { method: "POST" }))).toEqual({});
    expect(await readJson(new NextRequest(URL_, { method: "POST", body: "" }))).toEqual({});
    await expect(readJson(new NextRequest(URL_, { method: "POST", body: "{bad" }))).rejects.toBeInstanceOf(SyntaxError);
  });

  it("decodes invalid and truncated UTF-8 exactly like Request.text()", async () => {
    const bytes = new Uint8Array([0x22, 0xd9, 0x85, 0xff, 0x22, 0xd9]); // "م<invalid>" + truncated sequence
    const expected = await new Request(URL_, { method: "POST", body: bytes }).text();
    const { req } = streamed([bytes.slice(0, 2), bytes.slice(2, 4), bytes.slice(4)]);
    expect(await readBodyText(req, 100)).toBe(expected);
    expect(expected).toContain("\uFFFD");
  });

  it("turns a stream failure into a 400, not a crash", async () => {
    const { req } = streamed([enc('{"a":'), enc("1}")], undefined, { failAfter: 1 });
    await expect(readBodyText(req, 1000)).rejects.toMatchObject({ status: 400, message: "The request body could not be read" });
  });
});

describe("Through the route wrapper (standard error format)", () => {
  const route = publicRoute(async ({ req }) => ({ got: await readJson(req, 50) }), { csrf: false });
  const call = (body: string) => route(new NextRequest(URL_, { method: "POST", body }), { params: Promise.resolve({}) });

  it("returns 413 payload_too_large, 400 for malformed JSON, and 200 within the limit", async () => {
    const big = await call(JSON.stringify({ t: "z".repeat(100) }));
    expect(big.status).toBe(413);
    expect((await big.json()).error).toMatchObject({ code: "payload_too_large", message: "Request body too large" });
    const bad = await call("{oops");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("bad_request");
    const ok = await call('{"a":1}');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ got: { a: 1 } });
  });
});

describe("Byte buffer bound", () => {
  it("never allocates beyond the cap, preserves byte order while growing, and refuses to pass the cap", () => {
    const cap = 10_000;
    const b = new CappedByteBuffer(cap, 100);
    let expected = 0;
    for (let i = 0; i < 97; i++) {
      const chunk = new Uint8Array(103).fill(i % 251);
      b.append(chunk);
      expected += 103;
      expect(b.capacity).toBeLessThanOrEqual(cap);
      expect(b.length).toBe(expected);
    }
    const bytes = b.bytes();
    expect(bytes[0]).toBe(0);
    expect(bytes[103 * 50]).toBe(50);
    expect(bytes[bytes.length - 1]).toBe(96);
    const room = cap - b.length;
    b.append(new Uint8Array(room)); // exactly to the cap
    expect(b.capacity).toBe(cap);
    expect(() => b.append(new Uint8Array(1))).toThrowError(/too large/);
    expect(new CappedByteBuffer(50, 1_000_000).capacity).toBe(50); // a declared length never allocates past the cap
  });

  it("reassembles many small chunks and handles an overstated Content-Length", async () => {
    const text = JSON.stringify({ note: "تقرير شهري ".repeat(200) + "done" });
    const bytes = enc(text);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.slice(i, i + 7)); // splits multibyte characters
    const { req } = streamed(chunks);
    expect(await readJson(req as NextRequest, bytes.length)).toEqual(JSON.parse(text));
    const over = streamed([enc('{"a":1}')], "5000"); // declared larger than the real body (still within the limit)
    expect(await readJson(over.req as NextRequest, 10_000)).toEqual({ a: 1 });
  });
});

describe("Allocation is driven by received bytes, not Content-Length", () => {
  /** Records the sizes of byte buffers allocated with `new Uint8Array(n)` while `fn` runs. */
  async function allocations<T>(fn: () => Promise<T>): Promise<{ result: T; sizes: number[] }> {
    const Original = globalThis.Uint8Array;
    const sizes: number[] = [];
    class Recording extends Original {
      constructor(...args: unknown[]) {
        if (typeof args[0] === "number") sizes.push(args[0]);
        super(...(args as [ArrayBuffer]));
      }
    }
    globalThis.Uint8Array = Recording as unknown as Uint8ArrayConstructor;
    try {
      return { result: await fn(), sizes };
    } finally {
      globalThis.Uint8Array = Original;
    }
  }

  it("an overstated but valid Content-Length does not trigger a large initial allocation", async () => {
    const max = 4 * 1024 * 1024;
    const { req } = streamed([enc('{"a":1}')], String(max)); // declares 4 MB, sends 7 bytes
    const { result, sizes } = await allocations(() => readJson(req as NextRequest, max));
    expect(result).toEqual({ a: 1 });
    expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(BODY_INITIAL_BYTES);
  });

  it("grows only as bytes arrive and never beyond the limit", async () => {
    const max = 200_000;
    const chunk = enc("x".repeat(40_000));
    const { req } = streamed([chunk, chunk, chunk, chunk, chunk], String(max)); // exactly 200,000 bytes
    const { result, sizes } = await allocations(() => readBodyText(req, max));
    expect(result.length).toBe(200_000);
    expect(Math.max(...sizes)).toBe(max);
    expect(sizes.every((n) => n <= max)).toBe(true);
  });

  it("a growth step keeps old < new ≤ cap, so the old/new overlap stays below 2 × cap", () => {
    const cap = 100_000;
    const b = new CappedByteBuffer(cap, 1_000);
    b.append(new Uint8Array(99_000)); // one large chunk: capacity jumps to exactly what is needed
    expect(b.capacity).toBe(99_000);
    const old = b.capacity;
    b.append(new Uint8Array(1_000)); // nearly full buffer grows to the cap: the worst-case overlap
    expect(b.capacity).toBe(cap);
    expect(old + b.capacity).toBeLessThan(2 * cap);
    expect(old + b.capacity).toBeGreaterThan(1.5 * cap); // why the earlier "≤ 1.5 × maxBytes" claim was wrong
  });
});
