import { EventEmitter } from "node:events";
import type { Client } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ remember: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@sentinel/core", () => ({
  rememberTempVoice: m.remember,
  runSafely: (_label: string, task: () => Promise<unknown>) => void task().catch(() => undefined),
}));
vi.mock("@sentinel/database", () => ({
  getGuildConfig: vi.fn().mockResolvedValue({ tempVoice: { hubChannelId: "hub" } }),
  updateGuildConfig: vi.fn(),
  prisma: {},
}));

import { registerCommunityListeners } from "./CommunityListeners.js";

describe("temporary voice channels", () => {
  afterEach(() => vi.useRealTimers());

  it("tells the anti-nuke who owns the channel, and still moves the member when that fails", async () => {
    vi.useFakeTimers();
    m.remember.mockRejectedValueOnce(new Error("redis down"));
    const client = new EventEmitter();
    registerCommunityListeners(client as unknown as Client);
    const setChannel = vi.fn().mockResolvedValue(undefined);
    const guild = { id: "g1", channels: { create: vi.fn().mockResolvedValue({ id: "vc1" }) } };
    const member = { id: "alice", displayName: "Alice", user: { bot: false }, voice: { setChannel } };
    client.emit("voiceStateUpdate", { guild, channelId: null }, { guild, channelId: "hub", member, channel: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(m.remember).toHaveBeenCalledWith("vc1", "alice");
    expect(setChannel).toHaveBeenCalledWith("vc1");
  });
});
