import path from "node:path";
import { fileURLToPath } from "node:url";

// Plain object: vitest itself is only installed in the packages.
export default {
  test: { environment: "node" },
  resolve: { alias: { "@": path.dirname(fileURLToPath(import.meta.url)) } },
};
