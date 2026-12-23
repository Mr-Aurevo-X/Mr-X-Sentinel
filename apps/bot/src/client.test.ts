import { Events } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getGuildConfig, getOrCreateGuild, handleInteraction, logError } = vi.hoisted(() => ({
  getGuildConfig: vi.fn(),
  getOrCreateGuild: vi.fn(),
  handleInteraction: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@sentinel/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentinel/database")>()),
  getGuildConfig,
  getOrCreateGuild,
}));
vi.mock("@sentinel/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentinel/core")>()),
  getRedis: () => ({ connect: async () => undefined }),
  bindGuildConfigPublish: () => undefined,
  startConfigCacheInvalidation: () => undefined,
  flushStats: async () => undefined,
}));
vi.mock("./services/startup-health.js", () => ({ runStartupHealthChecks: async () => undefined }));
vi.mock("./commands/index.js", () => ({ handleInteraction }));

import { logger } from "@sentinel/core";
import { createClient } from "./client.js";
import { musicManager } from "./music/MusicManager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("createClient", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    vi.spyOn(logger, "error").mockImplementation(logError as never);
    logError.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("logs a failed interaction instead of crashing", async () => {
    handleInteraction.mockRejectedValue(new Error("Unknown interaction"));
    createClient().emit(Events.InteractionCreate, {} as never);
    await flush();
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("survives a listener that rejects (database outage)", async () => {
    getGuildConfig.mockRejectedValue(new Error("P1001"));
    const client = createClient();
    client.removeAllListeners(Events.MessageCreate);
    client.on(Events.MessageCreate, async () => {
      await getGuildConfig("g1");
    });
    client.emit(Events.MessageCreate, {} as never);
    await flush();
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("keeps its timers when the database is down at startup", async () => {
    getOrCreateGuild.mockRejectedValue(new Error("P1001"));
    vi.stubEnv("LAVALINK_PASSWORD", "");
    const client = createClient();
    const guilds = new Map([["g1", { id: "g1" }], ["g2", { id: "g2" }]]);
    const before = vi.getTimerCount();
    client.emit(Events.ClientReady, { user: { setActivity: vi.fn() }, guilds: { cache: guilds } } as never);
    await flush();
    expect(vi.getTimerCount() - before).toBeGreaterThanOrEqual(2);
    expect(getOrCreateGuild).toHaveBeenCalledTimes(2);
  });

  it("prepares Lavalink before login, while its clientReady hook can still fire", () => {
    vi.stubEnv("LAVALINK_PASSWORD", "test");
    const init = vi.spyOn(musicManager, "init");
    const client = createClient();
    expect(init).toHaveBeenCalledWith(client);
  });

  it("still starts when music is not configured", () => {
    vi.stubEnv("LAVALINK_PASSWORD", "");
    expect(() => createClient()).not.toThrow();
  });
});
