import type { Client, GuildMember } from "discord.js";
import { describe, expect, it, vi } from "vitest";

const { getGuildConfig } = vi.hoisted(() => ({ getGuildConfig: vi.fn() }));
vi.mock("@sentinel/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentinel/database")>()),
  getGuildConfig,
}));

import { logService } from "@sentinel/core";
import { WelcomeAnnouncer } from "./WelcomeAnnouncer.js";

function newcomer(rolePermissions: bigint) {
  const everyone = { id: "g1", permissions: { bitfield: 0n } };
  const role = { id: "r1", name: "Rôle", managed: false, permissions: { bitfield: rolePermissions } };
  return {
    id: "u1",
    user: { tag: "bob" },
    guild: { id: "g1", name: "G", roles: { everyone, cache: new Map<string, unknown>([["r1", role]]) } },
    roles: { add: vi.fn(async () => undefined) },
  };
}

describe("auto-role", () => {
  it("is given only when it does not promote the newcomer", async () => {
    vi.spyOn(logService, "log").mockResolvedValue(undefined as never);
    getGuildConfig.mockResolvedValue({ welcome: { autoRoleId: "r1", welcomeChannelId: null } });
    const safe = newcomer(0n);
    const admin = newcomer(8n);
    await new WelcomeAnnouncer().onMemberJoin({} as Client, safe as unknown as GuildMember);
    await new WelcomeAnnouncer().onMemberJoin({} as Client, admin as unknown as GuildMember);
    expect(safe.roles.add).toHaveBeenCalledTimes(1);
    expect(admin.roles.add).not.toHaveBeenCalled();
  });
});
