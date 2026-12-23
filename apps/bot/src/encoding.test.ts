import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// A file saved in another encoding compiles, but members read "Enregistr\ufffd".
it("every source file is valid UTF-8", () => {
  const src = dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(50);
  expect(files.filter((f) => readFileSync(join(src, f), "utf8").includes("\ufffd"))).toEqual([]);
});
