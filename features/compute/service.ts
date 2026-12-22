import { createHash } from "node:crypto";
import {
  jobList,
  jobState,
  keySchema,
  parseJSON,
  safeParse,
} from "./domain.ts";
import { inputs, save, InputChanged } from "./store.ts";
import { gateway, GatewayError } from "./transport.ts";

export function worker(
  base: string,
  transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
  storage = { inputs, save },
  signal?: AbortSignal,
) {
  const request = gateway(base, transport, signal);
  async function status(id: string) {
    const result = safeParse(parseJSON((await request(id, "GET")).bytes));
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
    async list() {
      return jobList(parseJSON((await request(null, "GET")).bytes));
    },
    async submit(key: string, argv: string[], names: string[], output: string) {
      if (!keySchema.test(key))
        throw Error("Provide a stable job key, for example render-42.");
      const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
      const files = await storage.inputs(names, output);
      async function launch() {
        const body = JSON.stringify({ argv, inputs: files.sizes, output });
        if (Buffer.byteLength(body) > 16384)
          throw Error("Shorten the command.");
        try {
          const reservation = await request(id, "POST", "", body);

          if (reservation.code === 200) {
            const state = jobState(parseJSON(reservation.bytes));
            if (state !== "uploading") return { id, state, replayed: true };
            const current = await status(id);
            if (current.state !== "uploading")
              return { id, state: current.state, replayed: true };
            if (
              !current.uploaded ||
              Object.keys(current.uploaded).length !== names.length ||
              names.some(
                (n) =>
                  !Object.hasOwn(current.uploaded ?? {}, n) ||
                  current.uploaded?.[n] !== 0,
              )
            )
              return {
                id,
                state,
                replayed: true,
                action:
                  "Cannot verify previously uploaded bytes. Check status, then discard an abandoned upload and restage all files.",
              };
          } else if (reservation.code !== 201)
            throw Error("Unexpected reservation.");
          await files.send(async (name, offset, data) => {
            await request(id, "PUT", "/" + name + "/" + offset, data);
          });
          await request(id, "POST", "/start");
          return { id, state: "submitted" };
        } catch (error) {
          if (error instanceof InputChanged)
            throw Error(
              "Input changed during upload for job " +
                id +
                ". Check status, discard the abandoned upload, then restage the original files.",
            );
          if (
            error instanceof GatewayError &&
            error.status >= 400 &&
            error.status < 500
          )
            throw Error("Job " + id + ". " + error.message);
          return {
            id,
            state: "unknown",
            action:
              (error instanceof GatewayError ? error.message + " " : "") +
              "Check status before retrying with the same key. Never restart locally.",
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
      if (!result.generation)
        throw Error(
          "This worker does not report a result version, so the download cannot be verified. The output is unchanged. Ask the platform team to upgrade the compute worker, then collect again before the job expires.",
        );
      const localCleaned = await storage.save(
        destination,
        result.size,
        async (offset) => {
          const bytes = (await request(id, "GET", "/output/" + offset)).bytes;
          if (offset + bytes.length === result.size) {
            const current = await status(id);
            if (
              current.state !== "done" ||
              current.generation !== result.generation ||
              current.size !== result.size
            )
              throw Error(
                "Result changed during collection. Check status before retrying.",
              );
          }
          return bytes;
        },
        signal,
      );
      return {
        ...result,
        destination,
        localCleaned,
        cleaned: false,
        action:
          "Verify the saved file, then discard this completed job to release its slot.",
      };
    },
  };
}
