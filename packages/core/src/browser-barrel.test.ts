import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(fileURLToPath(import.meta.url));
const barrel = readFileSync(path.join(src, "index.ts"), "utf8");

describe("core browser barrel", () => {
  it("never re-exports a module that imports a node builtin", () => {
    const nodeImports: string[] = [];
    for (const match of barrel.matchAll(/export \* from "\.\/(.+)\.js";/g)) {
      const file = match[1]!;
      const source = readFileSync(path.join(src, `${file}.ts`), "utf8");
      if (/from "node:/.test(source)) nodeImports.push(file);
    }
    expect(nodeImports).toEqual([]);
  });
});
