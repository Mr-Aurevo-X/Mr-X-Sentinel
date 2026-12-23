import { describe, it, expect } from "vitest";
import { hasDangerousPermissions, DANGEROUS_PERM_BITS } from "./permissions.js";

describe("permissions", () => {
  it("flags administrator bit", () => {
    const admin = 8n;
    expect(hasDangerousPermissions(admin)).toBe(true);
  });

  it.each([
    ["kick", 1n << 1n],
    ["timeout", 1n << 40n],
  ])("flags %s: it is enough to use the bot's /ban and /nuke", (_name, bit) => {
    expect(hasDangerousPermissions(bit)).toBe(true);
  });

  it("returns false for send-messages only", () => {
    const perms = 2048n;
    expect(hasDangerousPermissions(perms)).toBe(false);
  });

  it("exports dangerous bits list", () => {
    expect(DANGEROUS_PERM_BITS.length).toBeGreaterThan(3);
  });
});
