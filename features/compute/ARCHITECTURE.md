# Compute boundaries

The manifest gates the prompt and tools together. The origin is operator
configuration. No model-controlled host, network redirect or local execution
path exists.

* feature.ts registers the world-state hint and typed tools.
* domain.ts validates names, result sizes and worker states.
* store.ts pins input file descriptors, refuses symlinks, and links a fully
  synced temporary output into place without replacing an existing name.
* service.ts transfers bounded chunks sequentially. Reservation, staging,
  execution and collection are separate. A lost start response preserves the
  job ID. The worker owns admission, process limits and expiry.

The service must isolate jobs by authenticated intern on every operation.
Never route multiple interns directly to a single-tenant worker. The backend must enforce deadlines independently of this process.

## Stable tool contract

Keep submit(argv, inputs, output), status(id), collect(id, destination) and
discard(id) independent of the provider. Treat IDs as opaque. A new storage
or execution backend can map these handles internally and implement the same
four operations behind feature.ts. Keep image selection, mounts, worker
addresses, account identity and storage credentials outside tool arguments.
