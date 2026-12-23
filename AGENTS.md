# Catalog rules

Every feature under `features/` is loaded on boot by every TypeScript intern that uses this
catalog. There is no per-feature selection. A feature the TypeScript runtime cannot load is
reported as invalid on each boot and fires the invalid-features alert.

- Only add features that run on the TypeScript runtime.
- Never add a Rust-runtime feature here: nothing that uses `@ori/mini-features`, and no
  `feature.toml`. Rust interns do not load this catalog. Their built-in features live in
  `OpenRouterIncubator/ori` under `runtime-rust/builtin-features/`.
- `catalog.test.ts` enforces this in CI. Do not add exceptions to it.
