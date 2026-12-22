import { setTimeout as sleep } from "node:timers/promises";

import { chunk, jobId, origin, parseJSON } from "./domain.ts";

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function fallback(code: number, method: string) {
  if (code === 429 && method === "DELETE")
    return "Check this job's status, then retry discard with the same ID. Do not discard other jobs to make room.";
  if (code === 429)
    return "Compute capacity reached (3 jobs per intern). Use list, collect and discard a finished job or discard an unneeded one, then retry with the same key.";
  if (code === 401 || code === 403)
    return "Access denied. Check this intern’s compute access with the platform team.";
  if (code === 404 || code === 410)
    return "Job unavailable or expired. Use list to find current jobs before resubmitting.";
  if (code === 413)
    return "Request too large. Reduce the command or split the input.";
  if (code === 409)
    return "Worker busy, job incomplete or key conflict. Use list and status. Use a new key only for a different job.";
  if (code === 400 || code === 422)
    return "Check command arguments, input names and output filename.";
  if (method === "DELETE") return "Check status before retrying discard.";
  return "Compute unavailable. Check list and status before retrying.";
}

async function read(response: Response, max: number) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max)
        throw Error("Oversized compute response. Check job status.");
      parts.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return data;
}

async function detail(response: Response) {
  try {
    const body = parseJSON(await read(response, 16384));
    if (
      body &&
      typeof body === "object" &&
      "error" in body &&
      typeof body.error === "string"
    ) {
      const text = body.error.trim();
      if (
        /(?:authorization|bearer|basic\s|token|password|secret|cookie|api[_-]?key|https?:\/\/|[\u0000-\u001f\u007f])/i.test(
          text,
        )
      )
        return "";
      return text.slice(0, 2048);
    }
  } catch {
    /* Non-JSON intermediary errors use the HTTP fallback. */
  }
  return "";
}

export function gateway(
  base: string,
  transport: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  retryMs = 2000,
) {
  const host = origin(base);
  async function once(
    id: string | null,
    method: string,
    suffix = "",
    body?: string | Uint8Array,
  ) {
    if (id !== null && !jobId.test(id))
      throw Error("Use list to find a valid job ID.");
    signal?.throwIfAborted();
    const response = await transport(
      host + "/jobs" + (id === null ? "" : "/" + id) + suffix,
      {
        method,
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
          : AbortSignal.timeout(60000),
        headers: {
          Authorization: "Bearer __ori_compute__",
          "Accept-Encoding": "identity",
          ...(typeof body === "string"
            ? { "Content-Type": "application/json" }
            : {}),
        },
        ...(body === undefined
          ? {}
          : { body: body instanceof Uint8Array ? new Uint8Array(body) : body }),
      },
    ).catch(() => {
      throw Error(
        "Compute connection interrupted. Check list and status before retrying.",
      );
    });
    if (
      !response.ok ||
      (method === "DELETE" && ![200, 204].includes(response.status))
    ) {
      const detailText = await detail(response);
      const guidance = fallback(response.status, method);
      const message =
        response.status === 429 && detailText
          ? detailText + " " + guidance
          : detailText || guidance;
      throw new GatewayError(
        response.status,
        (method === "DELETE" ? "Discard not confirmed. " : "") +
          "Compute " +
          response.status +
          ": " +
          message,
      );
    }
    if (method === "DELETE" || method === "PUT" || suffix === "/start") {
      void response.body?.cancel().catch(() => undefined);
      return { code: response.status, bytes: new Uint8Array() };
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding && encoding !== "identity") {
      void response.body?.cancel().catch(() => undefined);
      throw Error(
        "Compute response was re-encoded in transit, so its bytes cannot be verified. Report this to the platform team.",
      );
    }
    return {
      code: response.status,
      bytes: await read(
        response,
        suffix.startsWith("/output/") ? chunk : 65536,
      ),
    };
  }
  return async function request(...call: Parameters<typeof once>) {
    const [, method, suffix = ""] = call;
    const transfer = method === "PUT" || suffix.startsWith("/output/");
    for (let attempt = 1; ; attempt++) {
      try {
        return await once(...call);
      } catch (error) {
        // The gateway answers 503 while its transfer slots are full. A chunk names its
        // offset, so sending it again cannot write it twice.
        const busy = error instanceof GatewayError && error.status === 503;
        if (!transfer || !busy || attempt === 5) throw error;
        await sleep(retryMs * attempt, undefined, { signal });
      }
    }
  };
}
