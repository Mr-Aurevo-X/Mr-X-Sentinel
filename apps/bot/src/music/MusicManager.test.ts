import { EventEmitter } from "node:events";
import { logger, logService } from "@sentinel/core";
import type { ChatInputCommandInteraction, Client } from "discord.js";
import { KazagumoPlayer } from "kazagumo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMusic } from "../commands/handlers/music.js";
import { MusicManager, musicManager } from "./MusicManager.js";

function fakeClient(): Client {
  return Object.assign(new EventEmitter(), {
    user: { id: "123" },
    guilds: { cache: new Map() },
    ws: { shards: new Map() },
  }) as unknown as Client;
}

describe("MusicManager", () => {
  let manager: MusicManager;

  beforeEach(() => {
    vi.stubEnv("LAVALINK_PASSWORD", "test");
    manager = new MusicManager();
  });

  afterEach(() => {
    for (const name of [...(manager.kazagumo?.shoukaku.nodes.keys() ?? [])]) {
      manager.kazagumo?.shoukaku.removeNode(name);
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("registers the Lavalink node once Discord is ready", () => {
    const client = fakeClient();
    manager.init(client);
    client.emit("clientReady" as never);
    expect(manager.kazagumo?.shoukaku.nodes.size).toBe(1);
  });

  it("does not throw when Lavalink is unreachable", () => {
    manager.init(fakeClient());
    expect(() => manager.kazagumo!.shoukaku.emit("error", "main", new Error("ECONNREFUSED"))).not.toThrow();
  });

  it("adds the node back after Shoukaku drops it, and frees the players it left behind", async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient();
      manager.init(client);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.kazagumo!.shoukaku.nodes.size).toBe(0); // not logged in yet

      const addNode = vi.spyOn(manager.kazagumo!.shoukaku, "addNode").mockImplementation(() => undefined);
      manager.kazagumo!.shoukaku.id = "123";
      const destroy = vi.fn(async () => Promise.reject(new Error("ECONNREFUSED")));
      manager.kazagumo!.players.set("g1", { guildId: "g1", destroy } as never);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(addNode).toHaveBeenCalledWith(expect.objectContaining({ name: "main", auth: "test" }));
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(manager.kazagumo!.players.size).toBe(0);

      addNode.mockClear();
      manager.kazagumo!.shoukaku.nodes.set("main", { disconnect: vi.fn() } as never);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(addNode).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves queue progress to Kazagumo and only leaves voice when the queue is empty", async () => {
    manager.init(fakeClient());
    const player = {
      guildId: "g1",
      loop: "none",
      play: vi.fn(),
      destroy: vi.fn(async () => undefined),
      queue: { length: 1 },
    };

    manager.kazagumo!.emit("playerEnd" as never, player as never);
    expect(player.play).not.toHaveBeenCalled();
    expect(player.destroy).not.toHaveBeenCalled();

    manager.set247("g1", true);
    manager.kazagumo!.emit("playerEmpty" as never, player as never);
    expect(player.destroy).not.toHaveBeenCalled();

    manager.set247("g1", false);
    manager.kazagumo!.emit("playerEmpty" as never, player as never);
    expect(player.destroy).toHaveBeenCalledTimes(1);
  });

  it("is no longer paused after a skip: Lavalink resumes by itself", () => {
    manager.init(fakeClient());
    const player = { guildId: "g1", loop: "none", paused: true, queue: { current: {} }, skip: vi.fn() };
    manager.kazagumo!.players.set("g1", player as never);
    manager.skip("g1");
    expect(player.skip).toHaveBeenCalledTimes(1);
    expect(player.paused).toBe(false);
  });

  it("skips to the next track even when the current one is on repeat, and stays on repeat", () => {
    manager.init(fakeClient());
    const lavalink = Object.assign(new EventEmitter(), {
      stopTrack: vi.fn(() => lavalink.emit("end", { reason: "stopped" })),
      setGlobalVolume: vi.fn(),
    });
    const options = { guildId: "g1", voiceId: "v1", textId: "t1", deaf: true, volume: 100 };
    const player = new KazagumoPlayer(manager.kazagumo!, lavalink as never, options as never, {});
    const play = vi.spyOn(player, "play").mockResolvedValue(player);
    manager.kazagumo!.players.set("g1", player);
    manager.setLoop("g1", "track");
    player.queue.current = { title: "A" } as never;
    player.queue.push({ title: "B" } as never);

    manager.skip("g1");
    expect(Array.from(player.queue, (t) => t.title)).toEqual(["B"]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(player.loop).toBe("track");
  });

  it("leaves at once when 24/7 is turned off with nothing left to play", () => {
    const destroy = vi.fn(async () => undefined);
    const idle = { guildId: "g1", destroy, queue: Object.assign([], { current: null }) };
    manager.init(fakeClient());
    manager.kazagumo!.players.set("g1", { ...idle, queue: Object.assign([], { current: {} }) } as never);
    manager.leaveIfIdle("g1");
    expect(destroy).not.toHaveBeenCalled();
    manager.kazagumo!.players.set("g1", idle as never);
    manager.set247("g1", true);
    manager.leaveIfIdle("g1");
    expect(destroy).not.toHaveBeenCalled();
    manager.set247("g1", false);
    manager.leaveIfIdle("g1");
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("frees the players of a lost session when Lavalink answers again", async () => {
    manager.init(fakeClient());
    const destroy = vi.fn(async () => undefined);
    manager.kazagumo!.players.set("g1", { guildId: "g1", destroy } as never);
    manager.kazagumo!.shoukaku.emit("ready", "main", true, false); // session resumed: nothing lost
    expect(destroy).not.toHaveBeenCalled();
    manager.kazagumo!.shoukaku.emit("ready", "main", false, false);
    await Promise.resolve();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("warns once per outage, not at every attempt", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    manager.init(fakeClient());
    const { shoukaku } = manager.kazagumo!;
    for (let i = 0; i < 5; i++) shoukaku.emit("error", "main", new Error("ECONNREFUSED"));
    expect(warn).toHaveBeenCalledTimes(1);
    shoukaku.emit("ready", "main", false, false);
    shoukaku.emit("error", "main", new Error("ECONNREFUSED"));
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("MusicManager.play", () => {
  let manager: MusicManager;
  const track = { title: "Song", uri: "https://example.com" };

  function fakePlayer(over: Record<string, unknown> = {}) {
    const queue = {
      current: null as unknown,
      add: vi.fn((added: unknown) => void (queue.current ??= added)),
    };
    return {
      guildId: "g1",
      voiceId: "v1",
      playing: false,
      paused: false,
      setLoop: vi.fn(),
      play: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
      queue,
      ...over,
    };
  }

  function setup(opts: { tracks?: unknown[]; existing?: unknown; created?: unknown; botInVoice?: boolean }) {
    manager.init(fakeClient());
    const kazagumo = manager.kazagumo!;
    if (opts.existing) kazagumo.players.set("g1", opts.existing as never);
    const create = vi.spyOn(kazagumo, "createPlayer").mockResolvedValue(opts.created as never);
    const search = vi
      .spyOn(kazagumo, "search")
      .mockResolvedValue({ tracks: opts.tracks ?? [track] } as never);
    const channelId = (opts.botInVoice ?? true) ? "v1" : null;
    const voice = { id: "v1", guild: { id: "g1", shardId: 3, members: { me: { voice: { channelId } } } } };
    const play = () => manager.play({} as Client, voice as never, "test", "u1", "t1");
    return { create, search, play };
  }

  beforeEach(() => {
    vi.stubEnv("LAVALINK_PASSWORD", "test");
    vi.spyOn(logService, "log").mockResolvedValue(undefined as never);
    manager = new MusicManager();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("starts a new player with the saved loop mode on the right shard", async () => {
    const created = fakePlayer();
    const { create, search, play } = setup({ created });
    manager.setLoop("g1", "queue");
    await play();
    expect(created.setLoop).toHaveBeenCalledWith("queue");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ shardId: 3 }));
    expect(created.play).toHaveBeenCalledTimes(1);
    // Kazagumo forwards the requester as Lavalink's userData, which must be a JSON object.
    expect(search).toHaveBeenCalledWith("test", { requester: { id: "u1" } });
  });

  it("does not join voice when nothing is found", async () => {
    const { create, play } = setup({ tracks: [], created: fakePlayer() });
    await expect(play()).rejects.toThrow(/Aucune piste/);
    expect(create).not.toHaveBeenCalled();
  });

  it("leaves voice when a new player cannot start", async () => {
    const created = fakePlayer({ play: vi.fn(async () => Promise.reject(new Error("400"))) });
    const { play } = setup({ created });
    await expect(play()).rejects.toThrow("400");
    expect(created.destroy).toHaveBeenCalledTimes(1);
  });

  // "playing" is false after the bot changed voice channel, although the track goes on.
  it("only queues while there is a current track", async () => {
    for (const state of [{ playing: true }, { paused: true }, { playing: false }]) {
      const existing = fakePlayer(state);
      existing.queue.current = { title: "Current" };
      const { create, play } = setup({ existing });
      await play();
      expect(existing.queue.add).toHaveBeenCalledWith(track);
      expect(existing.play).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("starts at once when nothing is left, whatever the flags say", async () => {
    const existing = fakePlayer({ paused: true });
    const { play } = setup({ existing });
    await play();
    expect(existing.play).toHaveBeenCalledTimes(1);
  });

  it("does not block the next track behind one that cannot start", async () => {
    const existing = fakePlayer();
    existing.play.mockRejectedValueOnce(new Error("400"));
    const { play } = setup({ existing });
    await expect(play()).rejects.toThrow("400");
    await play();
    expect(existing.play).toHaveBeenCalledTimes(2);
  });

  it("joins voice once when two first tracks are asked for together", async () => {
    const created = fakePlayer();
    const { create, play } = setup({ created });
    create.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // time taken to join voice
      manager.kazagumo!.players.set("g1", created as never);
      return created as never;
    });
    await Promise.all([play(), play()]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(created.queue.add).toHaveBeenCalledTimes(2);
    expect(created.play).toHaveBeenCalledTimes(1);
  });

  it("joins again after a moderator disconnected the bot", async () => {
    const existing = fakePlayer({ playing: true });
    const created = fakePlayer();
    const { create, play } = setup({ existing, created, botInVoice: false });
    await play();
    expect(existing.destroy).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(created.play).toHaveBeenCalledTimes(1);
  });
});

describe("/music controls", () => {
  afterEach(() => vi.restoreAllMocks());

  const command = (sub: string, value: number) =>
    ({
      guild: { id: "g1" },
      options: { getSubcommand: () => sub, getInteger: () => value },
    }) as unknown as ChatInputCommandInteraction;

  it("sends the volume as a percentage", async () => {
    const player = { setVolume: vi.fn(async () => undefined) };
    vi.spyOn(musicManager, "getPlayer").mockReturnValue(player as never);
    await handleMusic(command("volume", 50), {} as Client);
    expect(player.setVolume).toHaveBeenCalledWith(50);
  });

  it("reports a seek that Lavalink refuses", async () => {
    const player = { seek: vi.fn(async () => Promise.reject(new Error("The current track isn't seekable"))) };
    vi.spyOn(musicManager, "getPlayer").mockReturnValue(player as never);
    await expect(handleMusic(command("seek", 10), {} as Client)).rejects.toThrow(/seekable/);
  });
});
