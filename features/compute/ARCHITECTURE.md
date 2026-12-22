# Compute boundaries

The manifest gates the prompt and tools together. The origin is operator
configuration. No model-controlled host, network redirect or local execution
path exists.

* feature.ts registers the world-state hint and typed tools.
* domain.ts validates names, result sizes and worker states.
* store.ts pins input file descriptors, refuses symlinks, and links a fully
  synced temporary output into place without replacing an existing name.
* service.ts coordinates job lifecycle. transport.ts transfers bounded chunks sequentially. Reservation, staging,
  execution and collection are separate. A lost start response preserves the
  job ID. The gateway scopes deterministic IDs by intern and owns replay, admission, process limits and expiry.

The service must isolate jobs by authenticated intern on every operation.
Never route multiple interns directly to a single-tenant worker. The backend must enforce deadlines independently of this process.

## Stable tool contract

Keep submit(key, argv, inputs, output), list(), status(id), collect(id, destination) and
discard(id) independent of the provider. Treat IDs as opaque. A new storage
or execution backend can map these handles internally and implement the same
five operations behind feature.ts. Keep image selection, mounts, worker
addresses, account identity and storage credentials outside tool arguments.

## Offline jobs and storage

Jobs have no network. Stage compressed inputs and perform the whole transform
on the worker. Submit streams 4 MiB chunks and leaves source files in place.
Replay refuses nonempty prefixes without content proof. Every collection requires a stable generation in done status and rechecks it before publication, so workers must report one before the origin is set. submit and collect run as tasks, because a large transfer outlasts the synchronous tool call deadline.
Collection checks local free space, syncs the file and directory, and leaves
the job intact. Only an explicit discard deletes a job. IDs can be reused,
so a delayed automatic delete could otherwise kill a replacement job.
