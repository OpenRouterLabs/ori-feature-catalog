import { randomUUID } from "node:crypto";
import { chunk, jobId, origin, safeParse } from "./domain.ts";
import { inputs, save } from "./store.ts";

class Rejected extends Error {}

export function worker(
  base: string,
  transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
  storage = { inputs, save },
) {
  const host = origin(base);
  async function request(
    id: string,
    method: string,
    suffix = "",
    body?: string | Uint8Array,
  ) {
    if (!jobId.test(id)) throw Error("Use the job ID from submit.");
    const response = await transport(host + "/jobs/" + id + suffix, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: "Bearer __ori_compute__",
        "Accept-Encoding": "identity",
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof Uint8Array ? new Uint8Array(body) : body }),
    });
    if (method === "DELETE") {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 200 || response.status === 204)
        return new Uint8Array();
      throw Error("Discard not confirmed. Check job status before retrying.");
    }
    const size = Number(response.headers.get("content-length") ?? -1);
    const max = suffix.startsWith("/output/") ? chunk : 65536;
    if (
      !response.ok ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > max ||
      response.headers.has("content-encoding")
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw new (
        response.status >= 400 && response.status < 500 ? Rejected : Error
      )(
        response.status === 409
          ? "Worker busy or job incomplete. Check status or wait for expiry."
          : "Worker request failed. Check job status and worker configuration.",
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== size)
      throw Error("Worker response interrupted. Check job status.");
    return bytes;
  }
  async function status(id: string) {
    const result = safeParse(
      JSON.parse(new TextDecoder().decode(await request(id, "GET"))),
    );
    if (!result.success) throw Error(result.error);
    return result.data;
  }
  const discard = async (id: string) => {
    await request(id, "DELETE");
    return { discarded: id };
  };
  return {
    status,
    discard,
    async submit(argv: string[], names: string[], output: string) {
      const id = randomUUID().replaceAll("-", "");
      const files = await storage.inputs(names, output);
      async function launch() {
        const body = JSON.stringify({ argv, inputs: files.sizes, output });
        if (Buffer.byteLength(body) > 16384)
          throw Error("Shorten the command.");
        const uncertain = {
          id,
          state: "unknown",
          action: "Check status. Discard an incomplete upload before retrying.",
        };
        try {
          await request(id, "POST", "", body);
        } catch (error) {
          if (error instanceof Rejected) throw error;
          return uncertain;
        }
        try {
          await files.send(async (name, offset, data) => {
            await request(id, "PUT", "/" + name + "/" + offset, data);
          });
        } catch {
          if (!(await discard(id).catch(() => undefined))) return uncertain;
          throw Error(
            "Upload failed. Check input files and worker availability.",
          );
        }
        try {
          await request(id, "POST", "/start");
          return { id, state: "submitted" };
        } catch {
          return {
            id,
            state: "unknown",
            action: "Check status before retrying.",
          };
        }
      }
      let cleaned = false;
      let result;
      try {
        result = await launch();
      } finally {
        cleaned = await files.close();
      }
      return cleaned
        ? result
        : {
            ...result,
            cleanupWarning:
              "Input cleanup failed. Check the job ID before retrying.",
          };
    },
    async collect(id: string, destination: string) {
      const result = await status(id);
      if (result.state !== "done") return result;
      const localCleaned = await storage.save(
        destination,
        result.size,
        (offset) => request(id, "GET", "/output/" + offset),
      );
      const cleaned = await discard(id).then(
        () => true,
        () => false,
      );
      return { ...result, destination, cleaned, localCleaned };
    },
  };
}
