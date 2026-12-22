import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { symlink, unlink, readFile, writeFile, utimes } from "node:fs/promises";
import { chunk, filename, limit, origin, safeParse } from "./domain.ts";
import { worker } from "./service.ts";
import { gateway } from "./transport.ts";
import { cleanup, inputs, save } from "./store.ts";

function response(bytes: Uint8Array | string, status = 200) {
  return new Response(
    typeof bytes === "string" ? bytes : new Uint8Array(bytes),
    {
      status,
      headers: { "content-length": String(Buffer.byteLength(bytes)) },
    },
  );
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

test("stream multi-chunk input and output, without deleting the remote job", async () => {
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
        return response(
          JSON.stringify({
            state: "done",
            generation: "original",
            size: data.length,
          }),
        );
      const offset = Number(suffix.split("/")[1]);
      return response(data.subarray(offset, offset + chunk));
    }
    return response("{}", init.method === "DELETE" ? 200 : 201);
  });
  try {
    const job = await client.submit(
      "render-42",
      ["cp", name, "out"],
      [name],
      "out",
    );
    expect(job.state).toBe("submitted");
    expect(await client.collect(job.id, dest)).toMatchObject({
      cleaned: false,
    });
    expect(await readFile(dest)).toEqual(data);
    expect(calls).toEqual([
      "POST ",
      "PUT " + name + "/0",
      "PUT " + name + "/" + chunk,
      "POST start",
      "GET ",
      "GET output/0",
      "GET output/" + chunk,
      "GET ",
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
    return response("{}", 201);
  });
  const result = await client.submit("render-42", ["false"], [], "out");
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
  await expect(
    client.submit("render-42", ["false"], [], "out"),
  ).rejects.toThrow("busy");
  await expect(
    worker(host, async () => response("SECRET")).status(id),
  ).rejects.toThrow();
  await expect(
    worker(host, async () => response("{}")).status(id),
  ).rejects.toThrow();
});

test("ambiguous reservation and interrupted staging return the original handle", async () => {
  const input = randomUUID();
  await writeFile(input, "a");
  try {
    for (const loseReservation of [true, false]) {
      const calls: string[] = [];
      const client = worker(host, async (url) => {
        calls.push(url);
        if (loseReservation || calls.length > 1) throw Error("lost");
        return response("{}", 201);
      });
      const result = await client.submit(
        "render-42",
        ["false"],
        [input],
        "out",
      );
      expect(result.state).toBe("unknown");
      expect(calls[0]).toBe(host + "/jobs/" + result.id);
      expect(calls.length).toBe(loseReservation ? 1 : 2);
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
      : response('{"state":"done","size":2,"generation":"one"}');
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
        return response("{}", 201);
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
    const result = await client.submit("render-42", ["false"], [], "out");
    expect(result).toMatchObject({
      state: lost ? "unknown" : "submitted",
      cleanupWarning: expect.any(String),
    });
    expect(urls[0]).toBe(host + "/jobs/" + result.id);
  }
});

test("temporary cleanup failure retains the remote result", async () => {
  const methods: string[] = [];
  const client = worker(
    host,
    async (_, init) => {
      methods.push(String(init.method));
      return response('{"state":"done","size":3,"generation":"one"}');
    },
    { inputs, save: async () => false },
  );
  expect(await client.collect(id, "out")).toMatchObject({
    destination: "out",
    localCleaned: false,
    cleaned: false,
  });
  expect(methods).toEqual(["GET"]);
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
    const client = worker(
      host,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              if (status === 409) controller.close();
            },
            cancel() {
              throw Error("close failed");
            },
          }),
          { status },
        ),
    );
    if (status === 200)
      expect(await client.discard(id)).toEqual({ discarded: id });
    else await expect(client.discard(id)).rejects.toThrow("not confirmed");
  }
});

test("a fresh client recovers the same job after a restart without uploading or starting again", async () => {
  const calls: string[] = [];
  const request = async (url: string, init: RequestInit) => {
    calls.push(String(init.method) + " " + url);
    if (calls.length === 1) return response("{}", 201);
    if (calls.length === 2) throw Error("start acknowledgement lost");
    return response('{"state":"running"}');
  };
  const first = await worker(host, request).submit("abc", ["true"], [], "out");
  const replay = await worker(host, request).submit("abc", ["true"], [], "out");
  expect(first.state).toBe("unknown");
  expect(first.id).toBe("ba7816bf8f01cfea414140de5dae2223");
  expect(replay).toEqual({ id: first.id, state: "running", replayed: true });
  const reserve = "POST " + host + "/jobs/" + first.id;
  expect(calls).toEqual([reserve, reserve + "/start", reserve]);
});

test("list returns only the typed fields from the authenticated collection", async () => {
  const row = { id, state: "done", ageSeconds: 17 };
  const client = worker(host, async (url, init) => {
    expect([url, init.method]).toEqual([host + "/jobs", "GET"]);
    return response(JSON.stringify({ jobs: [{ ...row, extra: "private" }] }));
  });
  expect(await client.list()).toEqual({ jobs: [row] });
  for (const bad of [
    { ...row, id: "../bad" },
    { ...row, state: "weird" },
    { ...row, ageSeconds: -1 },
  ]) {
    await expect(
      worker(host, async () =>
        response(JSON.stringify({ jobs: [bad] })),
      ).list(),
    ).rejects.toThrow();
  }
});

test("a key is required and retry conflicts expose the gateway action", async () => {
  let calls = 0;
  const client = worker(host, async () => {
    calls++;
    return response('{"error":"Key in use. Choose another key."}', 409);
  });
  await expect(client.submit("", ["true"], [], "out")).rejects.toThrow(
    "stable job key",
  );
  expect(calls).toBe(0);
  await expect(client.submit("abc", ["false"], [], "out")).rejects.toThrow(
    "Key in use. Choose another key.",
  );
  expect(calls).toBe(1);
});

test("429 includes the recovery action even without a gateway body", async () => {
  for (const body of ['{"error":"Collect job 123 first."}', "not JSON"]) {
    const client = worker(host, async () => response(body, 429));
    await expect(client.submit("job", ["false"], [], "out")).rejects.toThrow(
      body.startsWith("{") ? "Collect job 123 first." : "Use list",
    );
  }
});

test("malformed status is redacted and valid service errors reach every operation", async () => {
  await expect(
    worker(host, async () => response("SECRET")).status(id),
  ).rejects.toThrow("Invalid compute response");
  const client = worker(host, async () =>
    response('{"error":"Expired. Submit again."}', 410),
  );
  for (const op of [
    () => client.status(id),
    () => client.list(),
    () => client.collect(id, "out"),
    () => client.discard(id),
  ]) {
    await expect(op()).rejects.toThrow("Expired. Submit again.");
  }
});

test("a failed start returns the job handle and gateway recovery details", async () => {
  const client = worker(host, async (url) =>
    url.endsWith("/start")
      ? response('{"error":"Retry after capacity returns."}', 503)
      : response("{}", 201),
  );
  expect(await client.submit("job", ["false"], [], "out")).toMatchObject({
    state: "unknown",
    action: expect.stringContaining("Retry after capacity returns."),
  });
});

test("a replay never touches an existing upload even when its response is malformed", async () => {
  const file = randomUUID();
  await writeFile(file, "payload");
  try {
    for (const body of ['{"state":"uploading"}', "invalid"]) {
      const calls: string[] = [];
      const client = worker(host, async (url, init) => {
        calls.push(String(init.method) + " " + url);
        return response(body, 200);
      });
      const job = await client.submit("abc", ["true"], [file], "out");
      expect(job.id).toBe("ba7816bf8f01cfea414140de5dae2223");
      expect(job.state).toBe(body === "invalid" ? "unknown" : "uploading");
      expect(calls).toEqual([
        "POST " + host + "/jobs/" + job.id,
        ...(body === "invalid" ? [] : ["GET " + host + "/jobs/" + job.id]),
      ]);
    }
  } finally {
    await unlink(file);
  }
});

test("insufficient workspace space stops collection before downloading", async () => {
  const dest = randomUUID();
  let reads = 0;
  await expect(
    save(
      dest,
      42,
      async () => {
        reads++;
        return new Uint8Array(42);
      },
      undefined,
      async () => 41,
    ),
  ).rejects.toThrow("Not enough local disk");
  expect(reads).toBe(0);
  expect(await Bun.file(dest).exists()).toBe(false);
});

test("aborting during download never publishes the destination", async () => {
  const dest = randomUUID(),
    controller = new AbortController();
  await expect(
    save(
      dest,
      3,
      async () => {
        controller.abort();
        return new Uint8Array(3);
      },
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(await Bun.file(dest).exists()).toBe(false);
});

test("replay refuses unverified prefixes and cancellation prevents start", async () => {
  const file = randomUUID();
  await writeFile(file, "abcdef");
  try {
    for (const stop of [false, true]) {
      const controller = new AbortController(),
        calls: string[] = [];
      const client = worker(
        host,
        async (url, init) => {
          calls.push(String(init.method));
          if (init.method === "GET")
            return response(
              JSON.stringify({
                state: "uploading",
                uploaded: { [file]: stop ? 0 : 3 },
              }),
            );
          if (init.method === "PUT") {
            expect(url.endsWith("/" + file + "/0")).toBe(true);
            expect(init.body).toEqual(new TextEncoder().encode("abcdef"));
            if (stop) controller.abort();
            return response("{}");
          }
          return response('{"state":"uploading"}');
        },
        undefined,
        controller.signal,
      );
      const result = await client.submit("retry", ["true"], [file], "out");
      expect(result.state).toBe(stop ? "unknown" : "uploading");
      expect(calls).toEqual(stop ? ["POST", "GET", "PUT"] : ["POST", "GET"]);
    }
  } finally {
    await unlink(file);
  }
});

test("a truncated input includes the job ID and restaging steps", async () => {
  const file = randomUUID();
  await writeFile(file, "original");
  try {
    const client = worker(host, async () => {
      await writeFile(file, "");
      return response("{}", 201);
    });
    await expect(client.submit("abc", ["true"], [file], "out")).rejects.toThrow(
      /ba7816bf8f01cfea414140de5dae2223.*discard.*restage/,
    );
  } finally {
    await unlink(file);
  }
});

test("list includes startup and unavailable pods", async () => {
  for (const state of ["starting", "expired", "unknown"]) {
    const jobs = [{ id, state, ageSeconds: 4 }];
    expect(
      await worker(host, async () => response(JSON.stringify({ jobs }))).list(),
    ).toEqual({ jobs });
  }
});

test("sensitive gateway errors use the local recovery action", async () => {
  for (const error of [
    "Authorization: Basic dXNlcjpwYXNz",
    "token: Bearer private-value",
    '{"password":"sensitive"}',
    "https://example.com/?signed=1",
  ]) {
    const client = worker(host, async () =>
      response(JSON.stringify({ error }), 429),
    );
    await expect(client.list()).rejects.toThrow("Compute capacity reached");
  }
});

test("12 GiB output ceiling, lifecycle states and generic capacity errors", async () => {
  expect(limit).toBe(12 * 1024 ** 3);
  expect(safeParse({ state: "done", size: limit }).success).toBe(true);
  expect(safeParse({ state: "done", size: limit + 1 }).success).toBe(false);
  for (const state of ["starting", "expired", "unknown"] as const) {
    const remote = worker(host, async () =>
      response(JSON.stringify({ state })),
    );
    expect(await remote.status(id)).toEqual({ state });
    expect(await remote.collect(id, "result")).toEqual({ state });
  }
  const limited = worker(host, async () =>
    response('{"error":"Too many requests."}', 429),
  );
  await expect(limited.list()).rejects.toThrow(
    /Too many requests.*Use list.*same key/,
  );
});

test("collection refuses a replaced or unversioned result of any size", async () => {
  for (const size of [3, chunk + 1]) {
    for (const generation of [undefined, "original"]) {
      let reads = 0;
      let checks = 0;
      const dest = randomUUID();
      const remote = worker(host, async (url) => {
        if (url.endsWith(id)) {
          checks++;
          return response(
            JSON.stringify({
              state: "done",
              size,
              generation: checks === 1 ? generation : "replacement",
            }),
          );
        }
        const offset = Number(url.split("/").at(-1));
        reads++;
        return response(new Uint8Array(Math.min(chunk, size - offset)));
      });
      await expect(remote.collect(id, dest)).rejects.toThrow(
        generation ? "Result changed" : "result version",
      );
      expect(await Bun.file(dest).exists()).toBe(false);
      expect(reads).toBe(generation ? Math.ceil(size / chunk) : 0);
    }
  }
});

test("a re-encoded output is never published", async () => {
  const dest = randomUUID();
  const remote = worker(host, async (url) =>
    url.endsWith(id)
      ? response('{"state":"done","size":3,"generation":"one"}')
      : new Response("abc", { headers: { "content-encoding": "br" } }),
  );
  await expect(remote.collect(id, dest)).rejects.toThrow("re-encoded");
  expect(await Bun.file(dest).exists()).toBe(false);
});

test("a rate-limited discard points at the same job, never at other jobs", async () => {
  const remote = worker(host, async () => response("{}", 429));
  await expect(remote.discard(id)).rejects.toThrow(
    /not confirmed.*retry discard with the same ID/,
  );
});

test("collection reclaims abandoned partial files and leaves active ones", async () => {
  const old = ".compute-" + randomUUID();
  const active = ".compute-" + randomUUID();
  const dest = randomUUID();
  await writeFile(old, "old");
  await writeFile(active, "active");
  const hourAgo = Date.now() / 1000 - 3600;
  await utimes(old, hourAgo, hourAgo);
  try {
    await save(dest, 1, async () => new Uint8Array(1));
    expect(await Bun.file(old).exists()).toBe(false);
    expect(await Bun.file(active).exists()).toBe(true);
  } finally {
    await unlink(active);
    await unlink(dest);
  }
});

test("an equal-length edit after a chunk prevents start", async () => {
  const file = randomUUID();
  await writeFile(file, "before");
  const calls: string[] = [];
  try {
    const remote = worker(host, async (_, init) => {
      calls.push(String(init.method));
      if (init.method === "PUT") {
        await writeFile(file, "edited");
      }
      return response("{}", 201);
    });
    await expect(
      remote.submit("edit", ["true"], [file], "out"),
    ).rejects.toThrow("Input changed");
    expect(calls).toEqual(["POST", "PUT"]);
  } finally {
    await unlink(file);
  }
});

test("a busy gateway delays a chunk, but never repeats a start or a discard", async () => {
  for (const [method, suffix, attempts] of [
    ["PUT", "/in.mov/0", 5],
    ["GET", "/output/0", 5],
    ["POST", "/start", 1],
    ["DELETE", "", 1],
  ] as const) {
    let calls = 0;
    const busy = gateway(
      host,
      async () => (calls++, response("{}", 503)),
      undefined,
      0,
    );
    await expect(busy(id, method, suffix)).rejects.toThrow("503");
    expect(calls).toBe(attempts);
  }
  let calls = 0;
  const recovers = gateway(
    host,
    async () => (++calls < 3 ? response("{}", 503) : response("abc")),
    undefined,
    0,
  );
  expect((await recovers(id, "GET", "/output/0")).bytes).toEqual(
    new TextEncoder().encode("abc"),
  );
});
