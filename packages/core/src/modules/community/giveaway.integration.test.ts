import { DiscordAPIError, type Client } from "discord.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getOrCreateGuild, prisma } from "@sentinel/database";
import { GiveawayService } from "./GiveawayService.js";
import { PollService } from "./PollService.js";

describe.skipIf(!process.env.DATABASE_URL)("giveaways and polls", () => {
  const guildId = `test-give-${Date.now()}`;
  const giveaways = new GiveawayService();
  const past = new Date(Date.now() - 1000);
  const create = (endsAt: Date, entries: string[] = []) =>
    prisma.giveaway.create({
      data: { guildId, channelId: "c1", messageId: "m1", prize: "Prix", winners: 2, endsAt, creatorId: "u0", entries },
    });
  const send = vi.fn().mockResolvedValue(undefined);
  const client = (fetch: () => Promise<unknown>, guilds = [guildId]) =>
    ({ channels: { fetch }, guilds: { cache: new Map(guilds.map((id) => [id, {}])) } }) as unknown as Client;
  const online = client(async () => ({ isTextBased: () => true, send }));
  const offline = client(() => Promise.reject(new Error("ECONNRESET")));

  beforeAll(async () => {
    await getOrCreateGuild(guildId);
  });
  afterAll(async () => {
    await prisma.guild.delete({ where: { id: guildId } });
    await prisma.$disconnect();
  });

  it("keeps everyone who enters at the same moment, once each", async () => {
    const { id } = await create(new Date(Date.now() + 60_000));
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`);
    await Promise.all([...users, ...users].map((u) => giveaways.enter(id, u)));
    const { entries } = await prisma.giveaway.findUniqueOrThrow({ where: { id } });
    expect([...(entries as string[])].sort()).toEqual([...users].sort());
  });

  it("draws once even when ended twice at the same time", async () => {
    const { id } = await create(past, ["a", "b", "c", "d", "e"]);
    const drawn = await Promise.all([giveaways.end(online, id), giveaways.end(online, id)]);
    expect(drawn.filter(Boolean)).toHaveLength(1);
    expect(new Set(drawn.find(Boolean)).size).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits for Discord to be back, and for the shard that runs the server", async () => {
    const { id } = await create(past, ["a"]);
    const ended = async () => (await prisma.giveaway.findUniqueOrThrow({ where: { id } })).ended;
    await giveaways.tick(offline);
    await giveaways.tick(client(async () => null, ["another"]));
    expect(await ended()).toBe(false);
    await giveaways.tick(online);
    expect(await ended()).toBe(true);
  });

  it("ends without announcement when the channel is gone", async () => {
    const { id } = await create(past, ["a"]);
    const gone = new DiscordAPIError({ code: 10003, message: "Unknown Channel" }, 10003, 404, "GET", "", {});
    await giveaways.tick(client(() => Promise.reject(gone)));
    expect((await prisma.giveaway.findUniqueOrThrow({ where: { id } })).ended).toBe(true);
  });

  it("closes a poll only once Discord answers", async () => {
    const { id } = await prisma.poll.create({
      data: { guildId, channelId: "c1", messageId: "m1", question: "?", options: ["a", "b"], endsAt: past, createdBy: "u0" },
    });
    const ended = async () => (await prisma.poll.findUniqueOrThrow({ where: { id } })).ended;
    const polls = new PollService();
    await polls.tick(offline);
    await polls.tick(client(async () => null, ["another"]));
    expect(await ended()).toBe(false);
    await polls.tick(client(async () => null));
    expect(await ended()).toBe(true);
  });
});
