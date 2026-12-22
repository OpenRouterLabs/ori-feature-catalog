import { constants } from "node:fs";
import { open, link, unlink, statfs } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { chunk, filename, limit } from "./domain.ts";

export async function cleanup(...actions: (() => Promise<unknown>)[]) {
  const results = await Promise.allSettled(
    actions.map(async (action) => action()),
  );
  return results.every((result) => result.status === "fulfilled");
}

export class InputChanged extends Error {}

export async function inputs(names: string[], output: string) {
  if (
    names.length > 16 ||
    new Set([...names, output]).size !== names.length + 1 ||
    ![...names, output].every((n) => filename.test(n))
  ) {
    throw Error("Choose distinct flat workspace filenames.");
  }
  const files = new Map<string, Awaited<ReturnType<typeof open>>>();
  const close = () =>
    cleanup(...[...files.values()].map((f) => () => f.close()));
  try {
    let total = 0;
    const sizes = new Map<string, number>();
    const revisions=new Map<string,bigint>();
    for (const name of names) {
      const file = await open(
        name,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      files.set(name, file);
      const info = await file.stat({bigint:true});
      revisions.set(name,info.ctimeNs);
      total += Number(info.size);
      if (!info.isFile() || !info.size || total > limit)
        throw Error("Use nonempty regular files totaling at most 12 GiB.");
      sizes.set(name, Number(info.size));
    }
    return {
      sizes: Object.fromEntries(sizes),
      close,
      async send(
        put: (name: string, offset: number, bytes: Uint8Array) => Promise<void>,
      ) {
        for (const [name,file] of files) {
          const size=sizes.get(name);
          if (!size) throw Error("Missing file size. Restage inputs.");
          for(let offset=0;offset<size;){
            const buffer = new Uint8Array(Math.min(chunk, size - offset));
            const { bytesRead } = await file.read(
              buffer,
              0,
              buffer.length,
              offset,
            );
            if (!bytesRead) throw new InputChanged("Input changed.");
            await put(name, offset, buffer.subarray(0, bytesRead));
            offset += bytesRead;
          }
        }
        for (const [name,file] of files) {
          const after=await file.stat({bigint:true});
          if (after.ctimeNs!==revisions.get(name) || Number(after.size)!==sizes.get(name)) throw new InputChanged("Input changed.");
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function save(
  name: string,
  size: number,
  get: (offset: number) => Promise<Uint8Array>,
  signal?: AbortSignal,
  available = async () => {
    const fs = await statfs(".");
    return fs.bavail * fs.bsize;
  },
) {
  if (
    !filename.test(name) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > limit
  ) {
    throw Error("Choose a new flat workspace filename and check output size.");
  }
  signal?.throwIfAborted();
  const free=await available();
  if (free < size)
    throw Error(
      `Not enough local disk. Output needs ${size} bytes and the workspace has ${free} bytes free. Free space and retry collect before expiry, or render a smaller output. The remote output is unchanged.`,
    );
  const tmp = ".compute-" + randomUUID();
  const file = await open(tmp, "wx", 0o600);
  let cleaned = false;
  try {
    for (let offset = 0; offset < size; ) {
      signal?.throwIfAborted();
      const data = await get(offset);
      if (data.length !== Math.min(chunk, size - offset))
        throw Error("Incomplete output. Retry collection.");
      await file.writeFile(data);
      offset += data.length;
    }
    await file.sync();
    signal?.throwIfAborted();
    await link(tmp, name);
    try {
      const directory = await open(".", constants.O_RDONLY | constants.O_DIRECTORY);
      try { await directory.sync(); } finally { await directory.close(); }
    } catch {
      throw Error("Destination created but directory sync failed. Verify the file before discarding. Retry collection under a new name if needed.");
    }
  } finally {
    cleaned = await cleanup(
      () => file.close(),
      () => unlink(tmp),
    );
  }
  return cleaned;
}
