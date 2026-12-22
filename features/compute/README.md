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

1. Call `mcp__compute__submit` with `{"key":"render-42","argv":["ffmpeg","-i","in.mov","out.mp4"],"inputs":["in.mov"],"output":"out.mp4"}`.
2. After a restart use `mcp__compute__list` to find jobs by ID, state and age. Check `mcp__compute__status` with the returned id. Avoid tight polling.
3. When done, call `mcp__compute__collect` with id and a fresh destination
   filename. Verify the result, then explicitly discard the finished job to
   release its slot. Collection never deletes remote files automatically.
   Check status before discarding. Do not delete a replacement job. A false
   localCleaned means the destination was published but a local temporary
   link may remain. A cleanupWarning on submission preserves the job ID.

To stop a running command, call `mcp__compute__discard` with its id. This also
deletes staged inputs and results. Older workers may refuse cancellation.
If cancellation is uncertain, check status before retrying or resubmitting.

The standalone worker allows one job at a time, 15 minutes each for staging, execution and result retention.
Up to 16 flat inputs totaling 12 GiB and one nonempty output up to 12 GiB.
Keep inputs unchanged during upload and allow local disk space for output.
Disable with `[features.compute]` and `enabled = false` in the intern settings.


## Shared gateway

Use a unique stable key per logical job and keep the same command and files
on retry. The first 32 lowercase hex characters of SHA-256(key) identify
the job within the authenticated intern. The raw key stays local. The gateway
must atomically reserve a fresh ID (201), return existing state on replay
(200), or reject a changed specification (409). Nonempty partial uploads require discard and restaging. Completed or
running jobs are returned without another start. A standalone worker may reject duplicates and lack listing support.
Do not rely on deduplication after a job has been deleted or expired.
If all three slots are occupied, list jobs, collect a completed result or
discard unneeded work before retrying. Never discard another task’s job.


## Video example

The command has no network access. Send compressed clips, run FFmpeg filters
and encoding together, and collect just the finished MP4. Do not pre-extract
frames locally. The original clips stay on the intern, so reserve room for
the inputs plus the output. There is no direct object-store import or export.

12 GiB is the client ceiling. Standalone workers can impose a lower limit.
Every download requires a stable generation in done status, which the client
rechecks before publication. Upgrade workers that lack it before setting
ORI_COMPUTE_ORIGIN, because their finished outputs cannot be collected. Do not reuse a key for different input bytes.
