import { EventEmitter } from "node:events";
import { AuditLogEvent, type Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getGuildConfig: vi.fn(),
  securityEvent: vi.fn(),
  lockdown: vi.fn(),
  restore: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@sentinel/database", () => ({
  getGuildConfig: m.getGuildConfig,
  getGuildSetupComplete: vi.fn().mockResolvedValue(true),
  isWhitelisted: vi.fn().mockResolvedValue({ whitelisted: false, level: null }),
  prisma: { securityEvent: { create: m.securityEvent } },
}));
vi.mock("../redis.js", () => ({
  incrementWindow: vi.fn().mockResolvedValue(1),
  getRedis: vi.fn(),
  REDIS_KEYS: {},
}));
vi.mock("../engine/ThreatEngine.js", () => {
  const decision = { actions: ["LOCKDOWN", "BAN"], severity: "CRITICAL", reason: "nuke", shouldRollback: true };
  return {
    threatEngine: {
      evaluate: () => decision,
      evaluateWithThreshold: async () => decision,
      recordThreat: async () => undefined,
    },
  };
});
vi.mock("../services/LockdownService.js", () => ({ lockdownService: { activate: m.lockdown } }));
vi.mock("../services/QuarantineService.js", () => ({ quarantineService: { quarantine: vi.fn() } }));
vi.mock("../services/ModLogService.js", () => ({ modLogService: { logSecurity: vi.fn() } }));
vi.mock("../services/LogService.js", () => ({ logService: { log: vi.fn() } }));
vi.mock("../services/StatsIngest.js", () => ({ recordAutomodHit: vi.fn() }));
vi.mock("../services/SnapshotService.js", () => ({
  snapshotService: { list: vi.fn().mockResolvedValue([{ id: "s1" }]) },
}));
vi.mock("../queue/restoreQueue.js", () => ({ enqueueRestore: m.restore }));
vi.mock("../logger.js", () => ({ logger: { error: m.logError, warn: vi.fn(), info: vi.fn() } }));

import { defaultGuildConfig } from "@sentinel/shared";
import { AntiNukeModule } from "./AntiNukeModule.js";
import { AntiRaidModule } from "./AntiRaidModule.js";
import { AutomodModule } from "./AutomodModule.js";
import { PermissionGuardModule } from "./PermissionGuardModule.js";

const BOT = "bot-1";

function setup() {
  const client = Object.assign(new EventEmitter(), { user: { id: BOT } });
  const guild = { id: "g1", ownerId: "owner", members: { ban: vi.fn().mockResolvedValue(undefined) } };
  return { client, djs: client as unknown as Client, guild };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("security listeners", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const config = defaultGuildConfig();
    config.antiNuke.monitorOnly = false;
    m.getGuildConfig.mockResolvedValue(config);
  });

  it("anti-nuke ignores what the bot does itself", async () => {
    const { client, djs, guild } = setup();
    new AntiNukeModule(djs).register();
    client.emit("guildAuditLogEntryCreate", { action: AuditLogEvent.ChannelDelete, executorId: BOT }, guild);
    await flush();
    expect(m.lockdown).not.toHaveBeenCalled();
    expect(m.restore).not.toHaveBeenCalled();
    expect(guild.members.ban).not.toHaveBeenCalled();
    expect(m.securityEvent).not.toHaveBeenCalled();
  });

  it("anti-nuke still reacts to someone else", async () => {
    const { client, djs, guild } = setup();
    new AntiNukeModule(djs).register();
    client.emit("guildAuditLogEntryCreate", { action: AuditLogEvent.ChannelDelete, executorId: "evil" }, guild);
    await flush();
    expect(m.lockdown).toHaveBeenCalledTimes(1);
    expect(guild.members.ban).toHaveBeenCalledWith("evil", expect.anything());
  });

  it("permission guard ignores what the bot does itself", async () => {
    const { client, djs, guild } = setup();
    new PermissionGuardModule(djs).register();
    const changes = [{ key: "permissions", old: "0", new: "8" }];
    client.emit("guildAuditLogEntryCreate", { action: AuditLogEvent.RoleUpdate, executorId: BOT, changes }, guild);
    await flush();
    expect(m.securityEvent).not.toHaveBeenCalled();
    client.emit("guildAuditLogEntryCreate", { action: AuditLogEvent.RoleUpdate, executorId: "evil", changes }, guild);
    await flush();
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
  });

  describe("a role edited by someone outside the whitelist", () => {
    const [KICK, BAN, ADMIN, EMBED, TIMEOUT] = [1n << 1n, 1n << 2n, 1n << 3n, 1n << 14n, 1n << 40n];

    async function edit(before: bigint, after: bigint) {
      const { client, djs, guild } = setup();
      const role = { id: "r1", position: 1, managed: false, setPermissions: vi.fn().mockResolvedValue(undefined) };
      Object.assign(guild, { roles: { cache: new Map([["r1", role]]) } });
      Object.assign(guild.members, { me: { roles: { highest: { position: 5 } } } });
      new PermissionGuardModule(djs).register();
      const changes = [{ key: "permissions", old: String(before), new: String(after) }];
      const entry = { action: AuditLogEvent.RoleUpdate, executorId: "evil", targetId: "r1", changes };
      client.emit("guildAuditLogEntryCreate", entry, guild);
      await flush();
      return role.setPermissions.mock.calls.map(([permissions]) => permissions);
    }

    it("never gets back what was taken away from it", async () => {
      expect(await edit(ADMIN | KICK | TIMEOUT, KICK | TIMEOUT)).toEqual([]);
      expect(await edit(BAN | KICK | TIMEOUT, TIMEOUT | EMBED)).toEqual([]);
      expect(m.securityEvent).not.toHaveBeenCalled();
    });

    it("only loses the sensitive permissions that were added", async () => {
      expect(await edit(BAN | KICK, KICK | ADMIN | EMBED)).toEqual([KICK | EMBED]);
      expect(m.securityEvent).toHaveBeenCalledTimes(1);
    });
  });

  it("logs a database outage instead of letting it kill the process", async () => {
    const { client, djs, guild } = setup();
    m.getGuildConfig.mockRejectedValue(new Error("P1001"));
    new AntiNukeModule(djs).register();
    new PermissionGuardModule(djs).register();
    new AntiRaidModule(djs).register();
    new AutomodModule(djs).register();

    const unhandled: unknown[] = [];
    const others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", (err) => unhandled.push(err));
    client.emit("guildAuditLogEntryCreate", { action: AuditLogEvent.RoleUpdate, executorId: "evil" }, guild);
    client.emit("guildMemberAdd", { guild });
    client.emit("messageCreate", { author: { id: "u", bot: false }, guild });
    await flush();
    process.removeAllListeners("unhandledRejection");
    for (const listener of others) process.on("unhandledRejection", listener);

    expect(unhandled).toEqual([]);
    expect(m.logError).toHaveBeenCalledTimes(4);
  });

  it("does not hand an administrator role to newcomers as the unverified role", async () => {
    const { client, djs } = setup();
    const config = defaultGuildConfig();
    config.verification = { ...config.verification, enabled: true, unverifiedRoleId: "adm" };
    m.getGuildConfig.mockResolvedValue(config);
    const everyone = { id: "g1", permissions: { bitfield: 0n } };
    const admin = { id: "adm", name: "Admin", managed: false, permissions: { bitfield: 8n } };
    const add = vi.fn().mockResolvedValue(undefined);
    new AntiRaidModule(djs).register();
    client.emit("guildMemberAdd", {
      id: "u1",
      user: { createdTimestamp: 0, avatar: "a", username: "bob" },
      roles: { add },
      guild: {
        id: "g1",
        roles: { everyone, cache: new Map<string, unknown>([["g1", everyone], ["adm", admin]]) },
      },
    });
    await flush();
    expect(add).not.toHaveBeenCalled();
  });
});
