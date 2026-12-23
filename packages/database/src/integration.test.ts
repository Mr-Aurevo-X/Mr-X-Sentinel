import { describe, it, expect, beforeAll } from "vitest";
import {
  prisma,
  getOrCreateGuild,
  getGuildConfig,
  invalidateGuildConfigCache,
  updateGuildConfig,
} from "./index.js";

const runIntegration = Boolean(process.env.DATABASE_URL);

describe.skipIf(!runIntegration)("database integration", () => {
  const guildId = `test-${Date.now()}`;
  const userId = `u-${Date.now()}`;

  beforeAll(async () => {
    await prisma.$connect();
    await getOrCreateGuild(guildId);
  });

  it("creates guild with default config", async () => {
    const guild = await getOrCreateGuild(guildId);
    expect(guild.id).toBe(guildId);
    const cfg = await getGuildConfig(guildId);
    expect(cfg.locale).toBe("fr");
    expect(cfg.features.music).toBe(false);
    expect(cfg.antiNuke.monitorOnly).toBe(true);
  });

  it("upserts user wallet", async () => {
    const created = await prisma.userWallet.upsert({
      where: { guildId_userId: { guildId, userId } },
      create: { guildId, userId, cash: 100, bank: 0 },
      update: { cash: 200 },
    });
    expect(created.cash).toBe(100);

    const updated = await prisma.userWallet.upsert({
      where: { guildId_userId: { guildId, userId } },
      create: { guildId, userId, cash: 0, bank: 0 },
      update: { cash: 200 },
    });
    expect(updated.cash).toBe(200);
  });

  it("keeps every patch when several settings are written at once", async () => {
    const arm = { ...(await getGuildConfig(guildId)).antiNuke, monitorOnly: false };
    for (let round = 0; round < 5; round++) {
      await updateGuildConfig(guildId, { antiNuke: { ...arm, monitorOnly: true } });
      await Promise.all([
        updateGuildConfig(guildId, { counting: { channelId: "c", nextNumber: round + 1, lastUserId: null, highScore: 0 } }),
        updateGuildConfig(guildId, { antiNuke: arm }),
        updateGuildConfig(guildId, { birthday: { channelId: `b${round}`, entries: {} } }),
      ]);
      invalidateGuildConfigCache(guildId);
      const cfg = await getGuildConfig(guildId);
      expect([cfg.antiNuke.monitorOnly, cfg.counting.nextNumber, cfg.birthday.channelId]).toEqual([
        false,
        round + 1,
        `b${round}`,
      ]);
    }
  });

  it("can compute a patch from what is stored, one writer at a time", async () => {
    const birthday = (id: string) =>
      updateGuildConfig(guildId, ({ birthday }) => ({
        birthday: { ...birthday, entries: { ...birthday.entries, [id]: "12-25" } },
      }));
    await Promise.all(["a", "b", "c", "d", "e"].map(birthday));
    expect(Object.keys((await getGuildConfig(guildId)).birthday.entries).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("sees the patch on the next getGuildConfig after update", async () => {
    await updateGuildConfig(guildId, { locale: "en" });
    const cfg = await getGuildConfig(guildId);
    expect(cfg.locale).toBe("en");
  });
});
