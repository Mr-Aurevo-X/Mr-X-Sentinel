import { EventEmitter } from "node:events";
import { DiscordAPIError, type Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Counting = { channelId: string; nextNumber: number; lastUserId: string | null; highScore: number };

const m = vi.hoisted(() => ({
  remember: vi.fn(),
  isTemp: vi.fn(),
  writeLag: [] as number[],
  afk: vi.fn(),
  config: {} as { tempVoice: { hubChannelId: string | null }; counting: Counting; channels: object },
  findMany: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@sentinel/core", async (original) => ({
  isWorthRetrying: (await original<typeof import("@sentinel/core")>()).isWorthRetrying,
  createTurns: (await original<typeof import("@sentinel/core")>()).createTurns,
  rememberTempVoice: m.remember,
  isTempVoice: m.isTemp,
  runSafely: (_label: string, task: () => Promise<unknown>) => void task().catch(() => undefined),
}));
vi.mock("@sentinel/database", () => ({
  getGuildConfig: vi.fn(async () => structuredClone(m.config)),
  updateGuildConfig: vi.fn(async (_id: string, patch: (stored: typeof m.config) => Partial<typeof m.config>) => {
    await new Promise((resolve) => setTimeout(resolve, m.writeLag.shift() ?? 1));
    Object.assign(m.config, patch(structuredClone(m.config)));
    return structuredClone(m.config);
  }),
  prisma: { afkStatus: { findUnique: m.afk }, reminder: { findMany: m.findMany, update: m.update } },
}));

import { registerCommunityListeners, tickReminders } from "./CommunityListeners.js";

beforeEach(() => {
  m.config = {
    tempVoice: { hubChannelId: "hub" },
    channels: {},
    counting: { channelId: "count", nextNumber: 5, lastUserId: null, highScore: 4 },
  };
  m.remember.mockResolvedValue(undefined);
  m.isTemp.mockResolvedValue(false);
  m.update.mockResolvedValue({});
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("temporary voice channels", () => {
  function join(setChannel: () => Promise<unknown>) {
    vi.useFakeTimers();
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const created = { id: "vc1", delete: vi.fn().mockResolvedValue(undefined) };
    const guild = { id: "g1", channels: { create: vi.fn().mockResolvedValue(created) } };
    const move = vi.fn(setChannel);
    const member = { id: "alice", displayName: "Alice", user: { bot: false }, voice: { setChannel: move } };
    client.emit("voiceStateUpdate", { guild, channelId: null }, { guild, channelId: "hub", member, channel: null });
    return { created, move };
  }

  it("tells the anti-nuke who owns the channel, and still moves the member when that fails", async () => {
    m.remember.mockRejectedValueOnce(new Error("redis down"));
    const { move } = join(async () => undefined);
    await vi.advanceTimersByTimeAsync(10);
    expect(m.remember).toHaveBeenCalledWith("vc1", "alice");
    expect(move).toHaveBeenCalledWith("vc1");
  });

  it("removes the channel when the member left before being moved in", async () => {
    const { created } = join(() => Promise.reject(new Error("Target user is not connected to voice.")));
    await vi.advanceTimersByTimeAsync(10);
    expect(created.delete).toHaveBeenCalledTimes(1);
  });

  function leave(channelId: string, members: number) {
    vi.useFakeTimers();
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const channel = { members: { size: members }, delete: vi.fn().mockResolvedValue(undefined) };
    const guild = { id: "g1" };
    client.emit("voiceStateUpdate", { guild, channelId, channel }, { guild, channelId: null });
    return channel;
  }

  it("are removed once empty even when they were created before the bot restarted", async () => {
    m.isTemp.mockImplementation(async (id: string) => id === "before-restart");
    const [temp, busy, normal] = [leave("before-restart", 0), leave("before-restart", 1), leave("lounge", 0)];
    await vi.advanceTimersByTimeAsync(10);
    expect(temp.delete).toHaveBeenCalledTimes(1);
    expect(busy.delete).not.toHaveBeenCalled();
    expect(normal.delete).not.toHaveBeenCalled();
  });

  it("are still removed after /tempvc off", async () => {
    m.config.tempVoice.hubChannelId = null;
    m.isTemp.mockResolvedValue(true);
    const channel = leave("vc1", 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(channel.delete).toHaveBeenCalledTimes(1);
  });

  it("left empty while the bot was off are removed at start", async () => {
    m.isTemp.mockImplementation(async (id: string) => id !== "lounge");
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const channel = (id: string, size: number, voice = true) => ({
      id,
      isVoiceBased: () => voice,
      members: { size },
      delete: vi.fn().mockResolvedValue(undefined),
    });
    const all = [channel("empty", 0), channel("busy", 1), channel("lounge", 0), channel("text", 0, false)];
    const cache = new Map(all.map((c) => [c.id, c]));
    client.emit("clientReady", { guilds: { cache: new Map([["g1", { id: "g1", channels: { cache } }]]) } });
    await vi.waitFor(() => expect(all[0]!.delete).toHaveBeenCalledTimes(1));
    expect(all.slice(1).flatMap((c) => c.delete.mock.calls)).toEqual([]);
  });
});

describe("reminders", () => {
  const due = { id: "r1", guildId: "g1", userId: "u1", channelId: "c1", message: "@everyone pizza", dueAt: new Date() };

  function tick(fetchChannel: () => Promise<unknown>, reminder = due) {
    m.findMany.mockResolvedValue([reminder]);
    return tickReminders({
      guilds: { cache: new Map([["g1", {}]]) },
      channels: { fetch: vi.fn(fetchChannel) },
    } as unknown as Client);
  }
  const channel = (send: () => Promise<unknown>) => {
    const ch = { isTextBased: () => true, isDMBased: () => false, send: vi.fn(send) };
    return { ch, fetch: async () => ch };
  };
  const refusal = (status: number) =>
    new DiscordAPIError({ code: 10003, message: "Unknown Channel" }, 10003, status, "GET", "", {});

  it("only pings the person who asked, whatever the text says", async () => {
    const { ch, fetch } = channel(async () => undefined);
    await tick(fetch);
    expect(ch.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("pizza"), allowedMentions: { users: ["u1"] } }),
    );
    expect(m.update).toHaveBeenCalledWith({ where: { id: "r1" }, data: { done: true } });
  });

  it("are kept for the next try while Discord does not answer", async () => {
    await tick(() => Promise.reject(new Error("ECONNRESET")));
    await tick(channel(() => Promise.reject(refusal(503))).fetch);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("are given up when Discord refuses, or after a day", async () => {
    await tick(() => Promise.reject(refusal(404)));
    expect(m.update).toHaveBeenCalledTimes(1);
    const old = { ...due, dueAt: new Date(Date.now() - 25 * 3_600_000) };
    await tick(() => Promise.reject(new Error("ECONNRESET")), old);
    expect(m.update).toHaveBeenCalledTimes(2);
  });

  it("are sent once when a round takes longer than the interval", async () => {
    let answer = (_: unknown) => {};
    const { ch } = channel(async () => undefined);
    const slow = tick(() => new Promise((resolve) => (answer = resolve)));
    await vi.waitFor(() => expect(m.findMany).toHaveBeenCalledTimes(1));
    await tick(async () => ch);
    answer(ch);
    await slow;
    expect(ch.send).toHaveBeenCalledTimes(1);
  });

  it("are left to the shard that runs the server", async () => {
    await tick(channel(async () => undefined).fetch);
    expect(m.findMany.mock.calls[0]![0].where.guildId).toEqual({ in: ["g1"] });
  });
});

describe("counting game", () => {
  const say = (client: EventEmitter, author: string, content: string) => {
    const message = {
      author: { id: author, bot: false },
      guild: { id: "g1" },
      channelId: "count",
      content,
      mentions: { users: new Map() },
      channel: { isTextBased: () => true, isDMBased: () => false, send: vi.fn().mockResolvedValue(undefined) },
      react: vi.fn(() => new Promise((resolve) => setTimeout(resolve, 300))), // Discord takes its time
    };
    client.emit("messageCreate", message);
    return message;
  };

  it("accepts the next number while the previous one is still being ticked", async () => {
    vi.useFakeTimers();
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const alice = say(client, "alice", "5");
    await vi.advanceTimersByTimeAsync(50);
    const bob = say(client, "bob", "6");
    await vi.advanceTimersByTimeAsync(1000);
    expect(alice.react).toHaveBeenCalledWith("✅");
    expect(bob.react).toHaveBeenCalledWith("✅");
    expect(m.config.counting).toEqual({ channelId: "count", nextNumber: 7, lastUserId: "bob", highScore: 6 });
  });

  it("judges numbers in the order they were sent, even when the database is slower for the first", async () => {
    vi.useFakeTimers();
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    m.writeLag = [40, 1, 20];
    const sent = [say(client, "alice", "5"), say(client, "bob", "6"), say(client, "alice", "7")];
    await vi.advanceTimersByTimeAsync(1000);
    for (const message of sent) expect(message.react).toHaveBeenCalledWith("✅");
    expect(m.config.counting).toMatchObject({ nextNumber: 8, highScore: 7 });
  });

  it("removes chatter only once the bot has answered that someone is away", async () => {
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const calls: string[] = [];
    m.afk.mockResolvedValueOnce({ reason: "diner" });
    client.emit("messageCreate", {
      author: { id: "alice", bot: false },
      guild: { id: "g1" },
      channelId: "count",
      content: "<@bob> tu joues ?",
      mentions: { users: new Map([["bob", { id: "bob", bot: false }]]) },
      reply: async () => void calls.push("reply"),
      delete: async () => void calls.push("delete"),
    });
    await vi.waitFor(() => expect(calls).toContain("delete"));
    expect(calls).toEqual(["reply", "delete"]);
  });

  it("starts again after a mistake, keeping the record", async () => {
    vi.useFakeTimers();
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const wrong = say(client, "bob", "9");
    await vi.advanceTimersByTimeAsync(1000);
    expect(wrong.react).toHaveBeenCalledWith("❌");
    expect(wrong.channel.send).toHaveBeenCalledWith(expect.stringContaining("Record : **4**"));
    expect(m.config.counting).toEqual({ channelId: "count", nextNumber: 1, lastUserId: null, highScore: 4 });
  });
});
