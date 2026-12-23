# ori-feature-catalog

A public catalog of [ori](https://openrouter.ai/ori) features that any intern can load
remotely. Each directory under `features/` is one self-contained feature.

This is a catalog, not a feature set: it is the list you pick *from*. The features an
individual intern actually runs — its own `features/` directory — are that intern's
feature set.

## Use the catalog

Point `--features` at the **repo root**, not at an individual feature:

```sh
ori dev --features github.com/OpenRouterLabs/ori-feature-catalog
```

`--features` takes a *features root*, and a bare repo root resolves to its nested
`features/`. Normalization descends one level only, so pointing at
`.../ori-feature-catalog/features/google-workspace` would treat that directory as the
root and enumerate `src` and `skills` as features, not `google-workspace`.

Pin a tag or commit SHA with `@<ref>`; omit it to track the default branch:

```sh
ori dev --features github.com/OpenRouterLabs/ori-feature-catalog@v1.0.0
```

Ori fetches the tree over HTTPS, caches it under `.ori/remote-features/`, and runs
`bun install` in the cache entry so each feature's own dependencies resolve.

Because the root resolves to `features/`, this loads **every** feature in the catalog.
There is no per-feature selection today.

## Keep your own features too

A single `--features <remote>` **replaces** the workspace's local features root rather
than composing with it, so your own `features/` will not load.

To run the catalog alongside your own features, declare it in `ori.md` instead. Declared
sources compose in the order `[declared…, local, …--features flags]`, and a later source
wins on a duplicate feature id. Your workspace's own root is appended after the declared
ones, so a local `features/<id>` shadows a catalog feature of the same id — which is how
you fork anything here: create a directory with the same name.

## Features

- **[google-workspace](features/google-workspace)** — Gmail, Calendar, Drive, Docs, and
  Sheets as the person the intern is talking to, through their own linked Google account.
  Five skills, one per app (`gmail`, `google-calendar`, `google-drive`, `google-docs`,
  `google-sheets`), over one shared command, plus a prompt rule. Holds no credential:
  OpenRouter authenticates each request as the person the conversation came from,
  whether they wrote from Slack or from the dashboard. The intern names another
  person's account only with `--account`, and only an account whose owner shared it with that
  intern.
- **[memory](features/memory)** — cross-session memory: `memory_save`, `memory_recall`, and
  `memory_forget` over plain markdown logs in the intern workspace (`memory/log/<month>.md`,
  union-merged), plus a `## Memory` prompt section with pins and open todos, capped near
  500 tokens and frozen per session to keep the prompt cache warm. Three kinds: `pin`,
  `todo`, `note`. The `memory_save` description carries the rule for what belongs in a
  memory and what belongs in the task that uses it.
- **[artifacts](features/artifacts)** — save work as a self-contained HTML page in the
  workspace under `artifacts/<name>/` and reply with its link: three commands the skill
  drives (`artifacts-o-save`, `artifacts-o-list`, `artifacts-o-delete`), one `artifacts` skill, and
  a prompt fragment. The command layer is the `ori artifact` builtin moved into the
  feature: the same inlining pipeline (CDN files put inside the page, the network-block
  CSP written into its head, the 16 MiB limit, the same refusal codes) and the same
  workspace store (`v<N>.html` plus `artifact.json`, per-name save locks, versions never
  overwritten), reached through the feature's own commands instead of the ori CLI.
- **[preview](features/preview)** — warm localhost previews of the intern's connected
  GitHub repositories, with a persistent headless Chromium: `preview-status`,
  `preview-warm`, `preview-screenshot` (before/after pairs for a fix, posted to the Slack
  thread), and `preview-save-recipe`, an every-minute warm-up schedule, and a prompt
  fragment. Repository code runs sandboxed as its own uid behind the platform's host
  firewall, with an allowlisted env. Contributes only on a hosted intern with
  `ORI_PREVIEW_ENABLED=1` or `ORI_PREVIEW_REPOS` set.
- **[working-with-github](features/working-with-github)** — GitHub for an intern
  workspace in either access mode. Ambient mode (`GH_APP_ID` unset): REST-first
  access through the host's proxy credential — read the repo before answering,
  capability probing, repo discovery, and acting as the person asking where the
  host supports it. App mode: mints a short-lived GitHub App installation token
  per command (only against allowlisted installation owners — `GH_APP_ALLOWED_ORGS`,
  else the owner of `GITHUB_REPO`), changes its own code from a worktree with
  signed commits, files issues, merges its own pull requests, and cleans up merged
  worktrees. Two skills (`register-gh-app`, `cleanup-worktrees`), two schedules
  (`gh-auth-health` probes ambient reachability with no App set, `worktree-cleanup`).

Slack is provided by Ori's built-in Slack feature, not by this catalog. Use the
built-in implementation for Slack chat and skills. Existing checkouts pinned to an
older catalog revision still contain the catalog copy; update the revision to stop
loading it.

## Develop

```sh
bun install
bun test
```

`bun run typecheck` needs the ori SDK present. `ori` is an optional `file:.ori/sdk`
dependency and `.ori/` is git-ignored, so run `ori init .` first — without it tsc reports
`Cannot find module 'ori'` plus a cascade of implicit-any errors from the same cause.

## Add a feature

This catalog is for the TypeScript runtime only. Rust-runtime features
(`@ori/mini-features`) belong in `OpenRouterIncubator/ori` under
`runtime-rust/builtin-features/`; CI rejects them here. See [AGENTS.md](AGENTS.md).

1. Create `features/<id>/` with a `package.json` and a `feature.ts` default export.
2. Keep it self-contained — no imports from sibling features or from the repo root.
3. Declare every runtime dependency in the feature's own `package.json`.
4. Document required environment variables in the feature's `README.md`.
