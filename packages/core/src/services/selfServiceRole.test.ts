import { describe, expect, it } from "vitest";
import { PermissionFlagsBits, PermissionsBitField, type Guild, type PermissionsString } from "discord.js";
import { assertSelfServiceRole, selfServiceRoleProblem } from "./selfServiceRole.js";

type FakeRole = { id: string; name: string; managed?: boolean; permissions: { bitfield: bigint } };

function guildWith(roles: FakeRole[], everyone = 0n): Guild {
  const all = [{ id: "g1", name: "@everyone", permissions: { bitfield: everyone } }, ...roles];
  return {
    id: "g1",
    roles: { cache: new Map(all.map((r) => [r.id, r])), everyone: all[0] },
  } as unknown as Guild;
}

describe("selfServiceRoleProblem", () => {
  it("accepts an ordinary role", () => {
    const guild = guildWith([{ id: "vip", name: "VIP", permissions: { bitfield: 2048n } }]);
    expect(selfServiceRoleProblem(guild, "vip")).toBeNull();
  });

  it.each<PermissionsString>([
    "Administrator",
    "ManageGuild",
    "ManageRoles",
    "ManageChannels",
    "ManageMessages",
    "ManageThreads",
    "ManageNicknames",
    "ManageWebhooks",
    "KickMembers",
    "BanMembers",
    "ModerateMembers",
    "MuteMembers",
    "MoveMembers",
  ])("refuses a role with %s", (flag) => {
    const guild = guildWith([
      { id: "staff", name: "Staff", permissions: { bitfield: PermissionFlagsBits[flag] } },
    ]);
    expect(selfServiceRoleProblem(guild, "staff")).toMatch(/permissions sensibles/);
    expect(() => assertSelfServiceRole(guild, "staff")).toThrow(/permissions sensibles/);
  });

  it("accepts a role with Discord's default permissions, even if @everyone was hardened later", () => {
    const role = { id: "vip", name: "VIP", permissions: { bitfield: PermissionsBitField.Default } };
    expect(selfServiceRoleProblem(guildWith([role]), "vip")).toBeNull();
  });

  it("ignores what @everyone can already do", () => {
    const { ManageNicknames } = PermissionFlagsBits;
    const role = { id: "vip", name: "VIP", permissions: { bitfield: ManageNicknames } };
    expect(selfServiceRoleProblem(guildWith([role], ManageNicknames), "vip")).toBeNull();
  });

  it("refuses managed, unknown and @everyone roles", () => {
    const guild = guildWith([
      { id: "bot", name: "Bot", managed: true, permissions: { bitfield: 0n } },
    ]);
    expect(selfServiceRoleProblem(guild, "bot")).toMatch(/géré/);
    expect(selfServiceRoleProblem(guild, "nope")).toMatch(/introuvable/);
    expect(selfServiceRoleProblem(guild, "g1")).toMatch(/introuvable/);
  });
});
