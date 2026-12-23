import { logger } from "@sentinel/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installProcessGuards } from "./process-guards.js";

describe("installProcessGuards", () => {
  const before = process.listeners("unhandledRejection");

  afterEach(() => {
    for (const l of process.listeners("unhandledRejection")) {
      if (!before.includes(l)) process.off("unhandledRejection", l);
    }
    vi.restoreAllMocks();
  });

  it("logs a forgotten rejection so it no longer ends the process", () => {
    const error = vi.spyOn(logger, "error").mockImplementation((() => undefined) as never);
    installProcessGuards();
    const added = process.listeners("unhandledRejection").filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);
    added[0]!(new Error("oops"), Promise.resolve());
    expect(error).toHaveBeenCalledTimes(1);
  });
});
