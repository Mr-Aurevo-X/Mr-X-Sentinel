import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";

const db = vi.hoisted(() => ({
  shopItem: { findFirst: vi.fn() },
  reactionRole: { findFirst: vi.fn() },
  userWallet: { upsert: vi.fn(), updateManyAndReturn: vi.fn() },
}));

vi.mock("@sentinel/database", () => ({ prisma: db, getGuildConfig: vi.fn() }));
vi.mock("../services/LogService.js", () => ({ logService: { log: vi.fn() } }));

import { ReactionRoleService } from "./community/ReactionRoleService.js";
import { ShopService } from "./economy/ShopService.js";

const client = {} as Client;

function memberIn(rolePermissions: bigint) {
  const everyone = { id: "g1", permissions: { bitfield: 0n } };
  const role = { id: "r1", name: "Rôle", managed: false, permissions: { bitfield: rolePermissions } };
  const guild = {
    id: "g1",
    roles: { everyone, cache: new Map<string, unknown>([["g1", everyone], ["r1", role]]) },
    members: { fetch: vi.fn() },
  };
  const member = {
    id: "u1",
    guild,
    roles: { cache: new Map(), add: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) },
  };
  guild.members.fetch.mockResolvedValue(member);
  return member;
}

function reactionOn(member: ReturnType<typeof memberIn>) {
  return { message: { id: "m1", guild: member.guild }, emoji: { id: null, name: "✅" } };
}

describe("roles handed out by the bot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.shopItem.findFirst.mockResolvedValue({ id: "i1", name: "Rôle", price: 10, roleId: "r1" });
    db.reactionRole.findFirst.mockResolvedValue({ roleId: "r1" });
    db.userWallet.upsert.mockResolvedValue({ cash: 100 });
    db.userWallet.updateManyAndReturn.mockResolvedValue([{ cash: 90 }]);
  });

  it("refuses to sell an administrator role and does not charge the member", async () => {
    const member = memberIn(8n);
    await expect(new ShopService().buy(member as never, "i1", client)).rejects.toThrow(
      /permissions sensibles/,
    );
    expect(db.userWallet.updateManyAndReturn).not.toHaveBeenCalled();
    expect(member.roles.add).not.toHaveBeenCalled();
  });

  it("still sells an ordinary role", async () => {
    const member = memberIn(0n);
    await new ShopService().buy(member as never, "i1", client);
    expect(member.roles.add).toHaveBeenCalledWith("r1", expect.any(String));
  });

  it("does not give an administrator role from a reaction", async () => {
    const member = memberIn(8n);
    await new ReactionRoleService().handleReaction(
      reactionOn(member) as never, { id: "u1", bot: false } as never, true, client,
    );
    expect(member.roles.add).not.toHaveBeenCalled();
  });

  it("gives an ordinary role from a reaction and can always take a role back", async () => {
    const safe = memberIn(0n);
    await new ReactionRoleService().handleReaction(
      reactionOn(safe) as never, { id: "u1", bot: false } as never, true, client,
    );
    expect(safe.roles.add).toHaveBeenCalledWith("r1", expect.any(String));

    const admin = memberIn(8n);
    await new ReactionRoleService().handleReaction(
      reactionOn(admin) as never, { id: "u1", bot: false } as never, false, client,
    );
    expect(admin.roles.remove).toHaveBeenCalledWith("r1", expect.any(String));
  });
});
