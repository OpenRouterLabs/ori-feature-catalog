import { createHash } from "node:crypto";
import {
  jobList,
  jobState,
  keySchema,
  parseJSON,
  safeParse,
} from "./domain.ts";
import { inputs, save } from "./store.ts";
import { gateway, GatewayError } from "./transport.ts";

export function worker(
  base: string,
  transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
  storage = { inputs, save },
) {
  const request = gateway(base, transport);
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
            const prior = parseJSON(reservation.bytes);
            const state = jobState(prior);
            if (state === "uploading") return { id, state, replayed: true, action: "An upload already exists. Check status. If abandoned, discard it before submitting again." };
            return { id, state, replayed: true };
          }
          if (reservation.code !== 201)
            throw Error("Unexpected reservation. Check job status.");
          await files.send(async (name, offset, data) => {
            await request(id, "PUT", "/" + name + "/" + offset, data);
          });
          await request(id, "POST", "/start");
          return { id, state: "submitted" };
        } catch (error) {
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
      const localCleaned = await storage.save(
        destination,
        result.size,
        async (offset) => (await request(id, "GET", "/output/" + offset)).bytes,
      );
      try {
        await discard(id);
        return { ...result, destination, cleaned: true, localCleaned };
      } catch (error) {
        return {
          ...result,
          destination,
          cleaned: false,
          localCleaned,
          action:
            error instanceof GatewayError
              ? error.message
              : "Output saved. Check status before retrying discard.",
        };
      }
    },
  };
}
