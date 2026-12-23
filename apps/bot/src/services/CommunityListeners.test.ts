import { EventEmitter } from "node:events";
import { DiscordAPIError, type Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  remember: vi.fn(),
  isTemp: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@sentinel/core", async (original) => ({
  isRefusedByDiscord: (await original<typeof import("@sentinel/core")>()).isRefusedByDiscord,
  rememberTempVoice: m.remember,
  isTempVoice: m.isTemp,
  runSafely: (_label: string, task: () => Promise<unknown>) => void task().catch(() => undefined),
}));
vi.mock("@sentinel/database", () => ({
  getGuildConfig: vi.fn().mockResolvedValue({ tempVoice: { hubChannelId: "hub" } }),
  updateGuildConfig: vi.fn(),
  prisma: { reminder: { findMany: m.findMany, update: m.update } },
}));

import { registerCommunityListeners, tickReminders } from "./CommunityListeners.js";

beforeEach(() => {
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
