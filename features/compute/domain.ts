export const limit = 12 * 1024 ** 3;
export const chunk = 4 * 1024 ** 2;
export const filename = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
export const jobId = /^[a-f0-9]{32}$/;

export function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || value !== url.origin)
    throw Error("Configure a bare HTTPS worker origin.");
  return url.origin;
}

function logTail(value: string) {
  const bytes = new TextEncoder().encode(value.slice(-8192));
  let start = Math.max(0, bytes.length - 8192);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    bytes.subarray(start),
  );
}

export type Status =
  | {
      state:
        | "running"
        | "pending"
        | "queued"
        | "starting"
        | "unknown"
        | "expired";
    }
  | { state: "uploading"; uploaded?: Record<string, number> }
  | { state: "failed"; log: string }
  | { state: "done"; size: number; log: string; generation?: string };

export function safeParse(
  value: unknown,
): { success: true; data: Status } | { success: false; error: string } {
  if (value && typeof value === "object" && "state" in value) {
    const log =
      "log" in value && typeof value.log === "string" ? logTail(value.log) : "";
    if (
      value.state === "starting" ||
      value.state === "unknown" ||
      value.state === "expired" ||
      value.state === "running" ||
      value.state === "pending" ||
      value.state === "queued"
    ) {
      return { success: true, data: { state: value.state } };
    }
    if (value.state === "uploading") {
      if (!("uploaded" in value))
        return { success: true, data: { state: "uploading" } };
      const offsets = value.uploaded;
      if (offsets && typeof offsets === "object" && !Array.isArray(offsets)) {
        const uploaded: Record<string, number> = Object.create(null);
        for (const [name, offset] of Object.entries(offsets)) {
          if (
            !filename.test(name) ||
            typeof offset !== "number" ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            offset > limit
          )
            return {
              success: false,
              error: "Invalid upload offset. Check status before resuming.",
            };
          uploaded[name] = offset;
        }
        return { success: true, data: { state: "uploading", uploaded } };
      }
    }
    if (value.state === "failed")
      return { success: true, data: { state: "failed", log } };
    if (
      value.state === "done" &&
      "size" in value &&
      typeof value.size === "number" &&
      Number.isSafeInteger(value.size) &&
      value.size > 0 &&
      value.size <= limit
    ) {
      const version =
        "generation" in value &&
        typeof value.generation === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(value.generation)
          ? { generation: value.generation }
          : {};
      return {
        success: true,
        data: { state: "done", log, size: value.size, ...version },
      };
    }
  }
  return {
    success: false,
    error: "Unexpected worker response. Check status before retrying.",
  };
}

export const keySchema = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function parseJSON(data: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw Error(
      "Invalid compute response. Use list to check your jobs before retrying.",
    );
  }
}

export function jobState(row: unknown) {
  if (row && typeof row === "object" && "state" in row) {
    const state = row.state;
    if (
      state === "uploading" ||
      state === "starting" ||
      state === "expired" ||
      state === "unknown" ||
      state === "queued" ||
      state === "pending" ||
      state === "running" ||
      state === "done" ||
      state === "failed"
    )
      return state;
  }
  throw Error("Unexpected compute state. Check status before retrying.");
}

export function jobList(data: unknown) {
  if (
    !data ||
    typeof data !== "object" ||
    !("jobs" in data) ||
    !Array.isArray(data.jobs)
  )
    throw Error(
      "Invalid job list. Retry list or check an individual job by ID.",
    );
  return {
    jobs: data.jobs.map((row: unknown) => {
      if (
        !row ||
        typeof row !== "object" ||
        !("id" in row) ||
        typeof row.id !== "string" ||
        !jobId.test(row.id) ||
        !("ageSeconds" in row) ||
        typeof row.ageSeconds !== "number" ||
        !Number.isSafeInteger(row.ageSeconds) ||
        row.ageSeconds < 0
      )
        throw Error(
          "Invalid job entry. Retry list or check an individual job by ID.",
        );
      return { id: row.id, state: jobState(row), ageSeconds: row.ageSeconds };
    }),
  };
}
