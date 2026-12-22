# Compute

Install this directory as features/compute on a Linux Ori intern with the
mini-features runner. The runner supplies the SDK. The feature stays off until
ORI_COMPUTE_ORIGIN is configured as a bare HTTPS origin without a trailing slash.
Use a dedicated worker per intern or a pool that authenticates each intern
and checks job ownership on every request. Provision the matching ori_compute
vault secret restricted to the compute service. Never share credentials between
interns. Use a private route with no caching or compression.

Stage only authorized, non-sensitive files at the workspace root. The tool
sends the exact argv and selected filenames and bytes to the configured host.
The model sees the last 8 KiB of combined output. No shell expansion is implied.

1. Call `mcp__compute__submit` with `{"argv":["ffmpeg","-i","in.mov","out.mp4"],"inputs":["in.mov"],"output":"out.mp4"}`.
2. Check `mcp__compute__status` with the returned id. Avoid tight polling.
3. When done, call `mcp__compute__collect` with id and a fresh destination
   filename. On failure inspect the log and release with `mcp__compute__discard`.
   A busy worker refuses new submissions. If a start times out, check the id
   before trying again. If remote cleanup fails, the result expires on the worker. A false
   localCleaned means the destination was published but a local temporary
   link may remain. A cleanupWarning on submission preserves the job ID.

To stop a running command, call `mcp__compute__discard` with its id. This also
deletes staged inputs and results. Older workers may refuse cancellation.
If cancellation is uncertain, check status before retrying or resubmitting.

The standalone worker allows one job at a time, 15 minutes each for staging, execution and result retention.
Up to 16 flat inputs totaling 1 GiB and one nonempty output up to 1 GiB.
Keep inputs unchanged during upload and allow local disk space for output.
Disable with `[features.compute]` and `enabled = false` in the intern settings.
