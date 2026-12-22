import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { symlink, unlink, readFile, writeFile } from "node:fs/promises";
import { chunk, filename, limit, origin, safeParse } from "./domain.ts";
import { worker } from "./service.ts";
import { cleanup, inputs, save } from "./store.ts";

function response(bytes: Uint8Array | string, status = 200) {
  return new Response(typeof bytes === "string" ? bytes : new Uint8Array(bytes), {
    status,
    headers: { "content-length": String(Buffer.byteLength(bytes)) },
  });
}

const host = "https://worker.example";
const id = "a".repeat(32);

test("only accept a bare secure origin and well-formed result sizes", () => {
  expect(origin(host)).toBe(host);
  for (const bad of [
    "http://worker.example",
    host + "/x",
    host + "?query",
    "https://a@worker.example",
  ]) {
    expect(() => origin(bad)).toThrow();
  }
  for (const size of [0, NaN, Infinity, null, -1, limit + 1, "100", 1.1]) {
    expect(safeParse({ state: "done", size }).success).toBe(false);
  }
  expect(safeParse({ state: "running" })).toEqual({
    success: true,
    data: { state: "running" },
  });
  expect(safeParse({ state: "failed", log: "x".repeat(10000) })).toEqual({
    success: true,
    data: { state: "failed", log: "x".repeat(8192) },
  });
});

test("property: path syntax never enters a flat name", () => {
  let seed = 42;
  for (let i = 0; i < 500; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const base = seed.toString(16);
    expect(filename.test(base)).toBe(true);
    for (const bad of ["/", "\\", "%2f", "?", "#", "\0", "\n"])
      expect(filename.test(base + bad + base)).toBe(false);
  }
});

test("stream multi-chunk input and output, then release only after successful publication", async () => {
  const name = randomUUID() + ".mov",
    dest = randomUUID() + ".mp4";
  const data = Buffer.alloc(chunk + 2, 42);
  data[chunk] = 9;
  await writeFile(name, data);
  const calls: string[] = [];
  const client = worker(host, async (url, init) => {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeDefined();
    const suffix = new URL(url).pathname.split("/").slice(3).join("/");
    calls.push(init.method + " " + suffix);
    if (init.method === "PUT") {
      const offset = Number(suffix.split("/")[1]);
      expect(init.body).toEqual(
        new Uint8Array(data.subarray(offset, offset + chunk)),
      );
    }
    if (init.method === "GET") {
      if (!suffix)
        return response(JSON.stringify({ state: "done", size: data.length }));
      const offset = Number(suffix.split("/")[1]);
      return response(data.subarray(offset, offset + chunk));
    }
    return response("{}");
  });
  try {
    const job = await client.submit(["cp", name, "out"], [name], "out");
    expect(job.state).toBe("submitted");
    expect(await client.collect(job.id, dest)).toMatchObject({ cleaned: true });
    expect(await readFile(dest)).toEqual(data);
    expect(calls).toEqual([
      "POST ",
      "PUT " + name + "/0",
      "PUT " + name + "/" + chunk,
      "POST start",
      "GET ",
      "GET output/0",
      "GET output/" + chunk,
      "DELETE ",
    ]);
  } finally {
    await unlink(name);
    await unlink(dest).catch(() => undefined);
  }
});

test("no traversal, symlinks, overwritten files or partial outputs", async () => {
  const name = randomUUID(),
    alias = randomUUID();
  await writeFile(name, "old");
  await symlink(name, alias);
  try {
    await expect(inputs([alias], "out")).rejects.toThrow();
    await expect(inputs(["../bad"], "out")).rejects.toThrow();
    await expect(inputs([name], name)).rejects.toThrow();
    await expect(
      save(name, 1, async () => new Uint8Array(1)),
    ).rejects.toThrow();
    await expect(
      save(name, 2, async () => new Uint8Array(1)),
    ).rejects.toThrow();
    expect(await readFile(name, "utf8")).toBe("old");
  } finally {
    await unlink(alias);
    await unlink(name);
  }
});

test("ambiguous start returns a handle, never retries or falls back", async () => {
  let count = 0;
  const urls: string[] = [];
  const client = worker(host, async (url) => {
    urls.push(url);
    if (++count === 2) throw Error("lost");
    return response("{}");
  });
  const result = await client.submit(["false"], [], "out");
  expect(result.state).toBe("unknown");
  expect(urls).toEqual([
    host + "/jobs/" + result.id,
    host + "/jobs/" + result.id + "/start",
  ]);
  expect(count).toBe(2);
  await expect(client.status("../")).rejects.toThrow();
  expect(count).toBe(2);
});

test("an unavailable worker fails closed", async () => {
  const client = worker(host, async () => response("{}", 409));
  await expect(client.submit(["false"], [], "out")).rejects.toThrow("busy");
  await expect(
    worker(host, async () => response("bad")).status(id),
  ).rejects.toThrow();
  await expect(
    worker(host, async () => response("{}")).status(id),
  ).rejects.toThrow();
});

test("ambiguous reservation and failed staging cleanup return the original handle", async () => {
  const input = randomUUID();
  await writeFile(input, "a");
  try {
    for (const loseReservation of [true, false]) {
      const calls: string[] = [];
      const client = worker(host, async (url) => {
        calls.push(url);
        if (loseReservation || calls.length > 1) throw Error("lost");
        return response("{}");
      });
      const result = await client.submit(["false"], [input], "out");
      expect(result.state).toBe("unknown");
      expect(calls[0]).toBe(host + "/jobs/" + result.id);
      expect(calls.length).toBe(loseReservation ? 1 : 3);
    }
  } finally {
    await unlink(input);
  }
});

test("short output remains available remotely without publishing a partial file", async () => {
  const dest = randomUUID(),
    methods: string[] = [];
  const client = worker(host, async (url, init) => {
    methods.push(String(init.method));
    return url.endsWith("/0")
      ? response("a")
      : response('{"state":"done","size":2}');
  });
  await expect(client.collect(id, dest)).rejects.toThrow("Incomplete");
  expect(await Bun.file(dest).exists()).toBe(false);
  expect(methods).toEqual(["GET", "GET"]);
});

test("keep complete Unicode characters within the byte cap", () => {
  for (const state of ["done", "failed"]) {
    const result = safeParse({ state, size: 1, log: "字".repeat(8192) + "🙂" });
    expect(result.success && "log" in result.data && result.data.log).toBe(
      "字".repeat(2729) + "🙂",
    );
  }
});

test("all cleanup actions run even after an error", async () => {
  let removed = false;
  expect(
    await cleanup(
      async () => {
        throw Error("close");
      },
      async () => {
        removed = true;
      },
    ),
  ).toBe(false);
  expect(removed).toBe(true);
});

test("cleanup warnings preserve both accepted and ambiguous job IDs", async () => {
  for (const lost of [true, false]) {
    const urls: string[] = [];
    const client = worker(
      host,
      async (url) => {
        urls.push(url);
        if (lost && url.endsWith("/start")) throw Error("lost");
        return response("{}");
      },
      {
        inputs: async () => ({
          sizes: {},
          close: async () => false,
          send: async () => {},
        }),
        save,
      },
    );
    const result = await client.submit(["false"], [], "out");
    expect(result).toMatchObject({
      state: lost ? "unknown" : "submitted",
      cleanupWarning: expect.any(String),
    });
    expect(urls[0]).toBe(host + "/jobs/" + result.id);
  }
});

test("temporary cleanup failure still releases a published output", async () => {
  const methods: string[] = [];
  const client = worker(
    host,
    async (_, init) => {
      methods.push(String(init.method));
      return response('{"state":"done","size":3}');
    },
    { inputs, save: async () => false },
  );
  expect(await client.collect(id, "out")).toMatchObject({
    destination: "out",
    localCleaned: false,
    cleaned: true,
  });
  expect(methods).toEqual(["GET", "DELETE"]);
});

test("discard targets only the requested job and requires confirmed deletion", async () => {
  for (const status of [200, 204, 202, 403, 404, 409, 503]) {
    const calls: string[] = [];
    const client = worker(host, async (url, init) => {
      calls.push(String(init.method) + " " + url);
      return new Response(null, { status });
    });
    if (status === 200 || status === 204) {
      expect(await client.discard(id)).toEqual({ discarded: id });
    } else {
      await expect(client.discard(id)).rejects.toThrow("not confirmed");
    }
    await expect(client.discard("../other")).rejects.toThrow();
    expect(calls).toEqual(["DELETE " + host + "/jobs/" + id]);
  }
});

test("discard keeps the server verdict when stream cleanup fails", async () => {
  for (const status of [200, 409]) {
    const client = worker(host, async () =>
      new Response(new ReadableStream({ cancel() { throw Error("close failed"); } }), { status }),
    );
    if (status === 200) expect(await client.discard(id)).toEqual({ discarded: id });
    else await expect(client.discard(id)).rejects.toThrow("not confirmed");
  }
});
