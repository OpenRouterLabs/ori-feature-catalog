export const limit = 1024 ** 3;
export const chunk = 4 * 1024 ** 2;
export const filename = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
export const jobId = /^[a-f0-9]{32}$/;

export function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || value !== url.origin)
    throw Error("Configure a bare HTTPS worker origin.");
  return url.origin;
}

export type Status =
  | { state: "uploading" | "running" }
  | { state: "failed"; log: string }
  | { state: "done"; size: number; log: string };

export function safeParse(
  value: unknown,
): { success: true; data: Status } | { success: false; error: string } {
  if (value && typeof value === "object" && "state" in value) {
    const log =
      "log" in value && typeof value.log === "string"
        ? value.log.slice(-8192)
        : "";
    if (value.state === "running" || value.state === "uploading") {
      return { success: true, data: { state: value.state } };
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
      return { success: true, data: { state: "done", log, size: value.size } };
    }
  }
  return {
    success: false,
    error: "Unexpected worker response. Check status before retrying.",
  };
}
