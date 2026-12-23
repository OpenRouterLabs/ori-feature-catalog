import { expect, test } from "bun:test";
import { Glob } from "bun";

test("the catalog holds no Rust-runtime features", async () => {
  const offenders: string[] = [];
  let scanned = 0;
  const files = new Glob("features/**/*.{ts,tsx,js,mjs,json,toml}");
  for await (const path of files.scan({ cwd: import.meta.dir, dot: true })) {
    if (path.includes("node_modules/")) continue;
    scanned += 1;
    const source = await Bun.file(`${import.meta.dir}/${path}`).text();
    if (path.endsWith("/feature.toml") || source.includes("@ori/mini-features")) {
      offenders.push(path);
    }
  }
  expect(scanned).toBeGreaterThan(0);
  // TypeScript interns load every feature here and cannot load these. See AGENTS.md.
  expect(offenders).toEqual([]);
});
