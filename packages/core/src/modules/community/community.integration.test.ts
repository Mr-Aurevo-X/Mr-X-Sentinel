import { DiscordAPIError, ReactionEmoji, type Client } from "discord.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getOrCreateGuild, prisma } from "@sentinel/database";
import { GiveawayService } from "./GiveawayService.js";
import { PollService } from "./PollService.js";
import { ReactionRoleService } from "./ReactionRoleService.js";

describe.skipIf(!process.env.DATABASE_URL)("giveaways, polls and reaction roles", () => {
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
  const gone = new DiscordAPIError({ code: 10003, message: "Unknown Channel" }, 10003, 404, "GET", "", {});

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

  // Channels are in discord.js's cache: during an outage it is the message that fails, not the channel.
  it("announces the same winners once Discord is back", async () => {
    const { id } = await create(past, ["a", "b", "c", "d", "e", "f", "g", "h"]);
    const row = () => prisma.giveaway.findUniqueOrThrow({ where: { id } });
    send.mockRejectedValueOnce(new Error("ECONNRESET"));
    await giveaways.tick(online);
    const drawn = await row();
    expect(drawn.ended).toBe(false);
    send.mockClear();
    await giveaways.tick(client(async () => null, ["another"])); // not this shard's server
    expect((await row()).ended).toBe(false);
    await giveaways.tick(online);
    expect(await row()).toMatchObject({ ended: true, winnerIds: drawn.winnerIds });
    expect(send).toHaveBeenCalledTimes(1);
    for (const winner of drawn.winnerIds as string[]) {
      expect(JSON.stringify(send.mock.calls[0])).toContain(`<@${winner}>`);
    }
  });

  it("closes at once when ended early, even if the announcement does not get through", async () => {
    const { id } = await create(new Date(Date.now() + 3_600_000), ["early"]);
    send.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(giveaways.end(online, id)).rejects.toThrow("ECONNRESET");
    expect(await giveaways.enter(id, "late")).toBe(false);
    await giveaways.tick(online);
    expect(await prisma.giveaway.findUniqueOrThrow({ where: { id } })).toMatchObject({ ended: true, winnerIds: ["early"] });
  });

  it("gives up announcing after a day", async () => {
    const { id } = await create(new Date(Date.now() - 25 * 3_600_000), ["a"]);
    send.mockRejectedValueOnce(new Error("ECONNRESET"));
    await giveaways.tick(online);
    expect((await prisma.giveaway.findUniqueOrThrow({ where: { id } })).ended).toBe(true);
  });

  it("ends without announcement when the channel is gone", async () => {
    const { id } = await create(past, ["a"]);
    await giveaways.tick(client(() => Promise.reject(gone)));
    expect((await prisma.giveaway.findUniqueOrThrow({ where: { id } })).ended).toBe(true);
  });

  it("closes a poll only once its result is shown", async () => {
    const { id } = await prisma.poll.create({
      data: { guildId, channelId: "c1", messageId: "m1", question: "?", options: ["a", "b"], endsAt: past, createdBy: "u0" },
    });
    const ended = async () => (await prisma.poll.findUniqueOrThrow({ where: { id } })).ended;
    const message = { reactions: { cache: new Map(), removeAll: vi.fn().mockResolvedValue(undefined) }, edit: vi.fn() };
    const fetchMessage = vi.fn().mockResolvedValue(message);
    const server = client(async () => ({ isTextBased: () => true, messages: { fetch: fetchMessage } }));
    const polls = new PollService();
    fetchMessage.mockRejectedValueOnce(new Error("ECONNRESET"));
    await polls.tick(server);
    expect(await ended()).toBe(false);
    message.edit.mockRejectedValueOnce(new Error("ECONNRESET"));
    await polls.tick(server);
    expect(await ended()).toBe(false);
    message.edit.mockResolvedValue(undefined);
    await Promise.all([polls.close(server, id), polls.close(server, id)]);
    expect(await ended()).toBe(true);
    expect(message.edit).toHaveBeenCalledTimes(2);
  });

  it("closes a poll whose message was deleted", async () => {
    const { id } = await prisma.poll.create({
      data: { guildId, channelId: "c1", messageId: "m1", question: "?", options: ["a", "b"], endsAt: past, createdBy: "u0" },
    });
    await new PollService().tick(
      client(async () => ({ isTextBased: () => true, messages: { fetch: () => Promise.reject(gone) } })),
    );
    expect((await prisma.poll.findUniqueOrThrow({ where: { id } })).ended).toBe(true);
  });

  it("treats a renamed emoji as the same one", async () => {
    const reactionRoles = new ReactionRoleService();
    await reactionRoles.add(guildId, "c1", "renamed", "<:old:55>", "r1");
    await expect(reactionRoles.add(guildId, "c1", "renamed", "<:new:55>", "r2")).rejects.toThrow(/déjà/);
    await reactionRoles.add(guildId, "c1", "renamed", "<:new:155>", "r2");
    await reactionRoles.remove(guildId, "renamed", "<:new:55>");
    const left = (await reactionRoles.list(guildId)).filter((row) => row.messageId === "renamed");
    expect(left.map((row) => row.emoji)).toEqual(["<:new:155>"]);
  });

  it.each(["<:party:123>", "<a:party:123>"])("gives the reaction role of %s, even renamed since", async (typed) => {
    const reactionRoles = new ReactionRoleService();
    await reactionRoles.add(guildId, "c1", `m-${typed}`, typed, "r1");
    const add = vi.fn().mockResolvedValue(undefined);
    const guild = {
      id: guildId,
      roles: {
        everyone: { permissions: { bitfield: 0n } },
        cache: new Map([["r1", { id: "r1", name: "R", managed: false, permissions: { bitfield: 0n } }]]),
      },
      members: { fetch: async () => ({ roles: { add } }) },
    };
    const react = (id: string) =>
      reactionRoles.handleReaction(
        { message: { id: `m-${typed}`, guild }, emoji: Reflect.construct(ReactionEmoji, [{ message: { client: online } }, { id, name: "fiesta" }]) } as never,
        { id: "u1", bot: false } as never,
        true,
        online,
      );
    await react("9123");
    expect(add).not.toHaveBeenCalled();
    await react("123");
    expect(add).toHaveBeenCalledWith("r1", expect.any(String));
  });
});
