import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Client, ModalSubmitInteraction } from "discord.js";

const { openTicket, getGuildConfig } = vi.hoisted(() => ({
  openTicket: vi.fn(),
  getGuildConfig: vi.fn(),
}));

vi.mock("@sentinel/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentinel/database")>()),
  getGuildConfig,
}));
vi.mock("@sentinel/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sentinel/core")>();
  actual.ticketService.openTicket = openTicket;
  return actual;
});

import { customId, defaultGuildConfig } from "@sentinel/shared";
import { handleComponent, handleModal } from "./interaction-router.js";

function base(customId: string) {
  const replies: string[] = [];
  const interaction = {
    customId,
    deferred: false,
    replied: false,
    guild: { id: "g1", ownerId: "owner" },
    user: { id: "u1" },
    member: { permissions: { has: () => false, any: () => false }, roles: { cache: new Map() } },
    deferUpdate: vi.fn(async () => void (interaction.deferred = true)),
    deferReply: vi.fn(async () => void (interaction.deferred = true)),
    editReply: vi.fn(async (payload: { embeds: { data: { title?: string; description?: string } }[] }) => {
      replies.push(`${payload.embeds[0]?.data.title} ${payload.embeds[0]?.data.description}`);
    }),
  };
  return { interaction, replies };
}

describe("interactions that used to crash the shard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGuildConfig.mockResolvedValue(defaultGuildConfig());
  });

  it.each(["staff", "owner", "bot_owner"])("denies the %s help tab to a normal member", async (tier) => {
    const { interaction, replies } = base(customId("help", "tier"));
    const select = Object.assign(interaction, { values: [tier], isStringSelectMenu: () => true });
    await handleComponent(select as never, {} as Client, {} as never);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Accès refusé");
  });

  it("answers the member when the ticket cannot be opened", async () => {
    openTicket.mockRejectedValue(new Error("Tu as déjà un ticket ouvert."));
    const { interaction, replies } = base(customId("ticket", "modal", "support"));
    const modal = Object.assign(interaction, { fields: { getTextInputValue: () => "aide" } });
    await handleModal(modal as unknown as ModalSubmitInteraction, {} as Client);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("Tu as déjà un ticket ouvert.");
  });
});
