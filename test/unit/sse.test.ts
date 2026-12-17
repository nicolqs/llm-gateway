import { expect, test } from "vitest";
import { parseSse } from "../../src/streaming/sse.ts";

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

async function collect(parts: string[]) {
  const out = [];
  for await (const ev of parseSse(streamOf(parts))) out.push(ev);
  return out;
}

test("parses events split at arbitrary byte boundaries", async () => {
  const full = 'event: a\ndata: {"x":1}\n\n: comment\n\ndata: line1\ndata: line2\r\n\r\ndata: [DONE]\n\n';
  for (let cut = 1; cut < full.length; cut++) {
    const evs = await collect([full.slice(0, cut), full.slice(cut)]);
    expect(evs).toEqual([
      { event: "a", data: '{"x":1}' },
      { event: undefined, data: "line1\nline2" },
      { event: undefined, data: "[DONE]" },
    ]);
  }
});

test("keeps multi-byte characters split across chunks intact", async () => {
  const bytes = new TextEncoder().encode("data: héllo→\n\n");
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of bytes) c.enqueue(new Uint8Array([b]));
      c.close();
    },
  });
  const out = [];
  for await (const ev of parseSse(stream)) out.push(ev.data);
  expect(out).toEqual(["héllo→"]);
});

test("emits a final event without a trailing blank line", async () => {
  expect(await collect(["data: tail"])).toEqual([{ event: undefined, data: "tail" }]);
});
