import { Collection, type GuildMember } from "discord.js";
import { describe, expect, it, vi } from "vitest";

vi.mock("@sentinel/database", () => ({ getGuildConfig: vi.fn().mockResolvedValue({ levels: {} }) }));

import { getRewardRoleName } from "@sentinel/core";
import { LevelRewardService } from "./LevelRewardService.js";

describe("level reward roles", () => {
  const role = (id: string, name: string) => ({ id, name });
  const older = [role("r10", getRewardRoleName(10)), role("r20", getRewardRoleName(20))];
  const next = role("r30", getRewardRoleName(30));

  function memberWith(held: { id: string; name: string }[]) {
    const all = new Collection([...older, next].map((r) => [r.id, r]));
    const roles = {
      cache: new Collection(held.map((r) => [r.id, r])),
      add: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const guild = { id: "g1", members: { me: { permissions: { has: () => true } } }, roles: { cache: all } };
    return { member: { id: "u1", guild, roles } as unknown as GuildMember, roles };
  }

  // Given a list, discord.js writes the member's whole cached role list back, bringing back a role
  // removed a moment before (for instance an administrator role the permission guard took away).
  it("removes older roles one by one", async () => {
    const { member, roles } = memberWith(older);
    await new LevelRewardService().apply(member, 30);
    expect(roles.remove.mock.calls.map(([target]) => target)).toEqual(["r10", "r20"]);
    expect(roles.add).toHaveBeenCalledWith(next, expect.any(String));
  });

  it("also does so when no reward is left", async () => {
    const { member, roles } = memberWith(older);
    await new LevelRewardService().apply(member, 0);
    expect(roles.remove.mock.calls.map(([target]) => target)).toEqual(["r10", "r20"]);
  });
});
