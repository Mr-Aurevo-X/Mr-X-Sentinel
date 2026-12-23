import { ChannelType, type ChatInputCommandInteraction } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateGuildConfig } = vi.hoisted(() => ({ updateGuildConfig: vi.fn() }));
vi.mock("@sentinel/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentinel/database")>()),
  getGuildConfig: async () => ({ welcome: {} }),
  updateGuildConfig,
}));

import { reactionRoleService, shopService } from "@sentinel/core";
import { handleConfig } from "./commands/handlers/admin.js";
import { handleReactionRole, handleVerify } from "./commands/handlers/community.js";
import { handleAdminShopAdd } from "./commands/handlers/tickets.js";

function commandWithRole(permissions: bigint, sub = "add"): ChatInputCommandInteraction {
  const role = { id: "r1", name: "Rôle", managed: false, permissions: { bitfield: permissions } };
  const everyone = { id: "g1", permissions: { bitfield: 0n } };
  const channel = {
    id: "c1",
    type: ChannelType.GuildText,
    messages: { fetch: async () => ({ react: async () => undefined }) },
  };
  return {
    guild: { id: "g1", roles: { everyone, cache: new Map<string, unknown>([["r1", role]]) } },
    options: {
      getSubcommand: () => sub,
      getString: () => "x",
      getInteger: () => 10,
      getRole: () => role,
      getChannel: () => channel,
    },
  } as unknown as ChatInputCommandInteraction;
}

describe("commands that let members obtain a role", () => {
  const addItem = vi.spyOn(shopService, "add");
  const addReaction = vi.spyOn(reactionRoleService, "add");

  beforeEach(() => {
    addItem.mockReset().mockResolvedValue({ id: "i1" } as never);
    updateGuildConfig.mockReset();
    addReaction.mockReset().mockResolvedValue({} as never);
  });

  it("refuse an administrator role", async () => {
    await expect(handleAdminShopAdd(commandWithRole(8n))).rejects.toThrow(/permissions sensibles/);
    await expect(handleReactionRole(commandWithRole(8n))).rejects.toThrow(/permissions sensibles/);
    expect(addItem).not.toHaveBeenCalled();
    await expect(handleConfig(commandWithRole(8n, "welcome"))).rejects.toThrow(/permissions sensibles/);
    await expect(handleVerify(commandWithRole(8n, "setup"))).rejects.toThrow(/permissions sensibles/);
    expect(updateGuildConfig).not.toHaveBeenCalled();
    expect(addReaction).not.toHaveBeenCalled();
  });

  it("accept an ordinary role", async () => {
    await handleAdminShopAdd(commandWithRole(0n));
    await handleReactionRole(commandWithRole(0n));
    await handleConfig(commandWithRole(0n, "welcome"));
    await handleVerify(commandWithRole(0n, "setup"));
    expect(updateGuildConfig).toHaveBeenCalledTimes(2);
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledTimes(1);
  });
});
