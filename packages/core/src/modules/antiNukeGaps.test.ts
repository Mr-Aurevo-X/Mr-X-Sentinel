import { EventEmitter } from "node:events";
import { AuditLogEvent, Client, type Guild, type GuildMember, type User } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  config: {} as unknown,
  counters: new Map<string, number>(),
  store: new Map<string, { value: string; expires: number }>(),
  whitelist: new Set<string>(),
  redisStatus: "ready",
  redisLagMs: 0,
  logSecurity: vi.fn(),
  securityEvent: vi.fn(),
  lockdown: vi.fn(),
  restore: vi.fn(),
  quarantine: vi.fn(),
}));

function live(key: string): string | null {
  const entry = m.store.get(key);
  return entry && entry.expires > Date.now() ? entry.value : null;
}

vi.mock("@sentinel/database", () => ({
  getGuildConfig: vi.fn(async () => m.config),
  getGuildSetupComplete: vi.fn().mockResolvedValue(true),
  isWhitelisted: vi.fn(async (_guild: string, user: string) => ({ whitelisted: m.whitelist.has(user), level: null })),
  nextCaseNumber: vi.fn().mockResolvedValue(1),
  prisma: { securityEvent: { create: m.securityEvent }, modCase: { create: vi.fn() } },
}));
vi.mock("../redis.js", () => ({
  incrementWindow: vi.fn(async (key: string) => {
    if (m.redisLagMs) vi.setSystemTime(Date.now() + m.redisLagMs);
    m.counters.set(key, (m.counters.get(key) ?? 0) + 1);
    return m.counters.get(key);
  }),
  addThreatScore: vi.fn(),
  getRedis: () => ({
    status: m.redisStatus,
    exists: async (key: string) => (live(key) === null ? 0 : 1),
    get: async (key: string) => live(key),
    set: async (key: string, value: string, _ex: "EX", ttlSec: number, nx?: "NX") => {
      if (nx && live(key) !== null) return null;
      m.store.set(key, { value, expires: Date.now() + ttlSec * 1000 });
      return "OK";
    },
  }),
}));
vi.mock("../services/LockdownService.js", () => ({ lockdownService: { activate: m.lockdown } }));
vi.mock("../services/QuarantineService.js", () => ({ quarantineService: { quarantine: m.quarantine } }));
vi.mock("../services/ModLogService.js", () => ({ modLogService: { logSecurity: m.logSecurity, logModAction: vi.fn() } }));
vi.mock("../services/StatsIngest.js", () => ({ recordCase: vi.fn() }));
vi.mock("../services/SnapshotService.js", () => ({
  snapshotService: { list: vi.fn().mockResolvedValue([{ id: "s1" }]) },
}));
vi.mock("../queue/restoreQueue.js", () => ({ enqueueRestore: m.restore }));
vi.mock("../logger.js", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { defaultGuildConfig, type SnapshotPayload } from "@sentinel/shared";
import { rememberTempVoice } from "../services/tempVoiceOwners.js";
import { AntiNukeModule } from "./AntiNukeModule.js";
import { ModerationService } from "./ModerationService.js";
import { PermissionGuardModule } from "./PermissionGuardModule.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const mod = { id: "mod", tag: "mod" } as User;

function setup() {
  const guild = {
    id: "g1",
    name: "G",
    ownerId: "owner",
    members: {
      ban: vi.fn().mockResolvedValue(undefined),
      unban: vi.fn().mockResolvedValue(undefined),
      fetch: vi.fn(async (id: string) => ({ id })),
    },
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: "bot" },
    guilds: { fetch: async () => guild },
    users: { fetch: async (id: string) => ({ id, tag: id, createDM: async () => ({ send: vi.fn() }) }) },
  });
  const djs = client as unknown as Client;
  const target = (id: string) =>
    ({
      id,
      guild,
      user: { id, tag: id, createDM: async () => ({ send: vi.fn() }) },
      kick: vi.fn().mockResolvedValue(undefined),
      ban: vi.fn().mockResolvedValue(undefined),
    }) as unknown as GuildMember;
  return { client, djs, guild, target, moderation: new ModerationService(djs) };
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  m.logSecurity.mockResolvedValue(undefined);
  m.redisLagMs = 0;
  m.counters.clear();
  m.store.clear();
  m.whitelist.clear();
  m.redisStatus = "ready";
  const config = defaultGuildConfig();
  config.antiNuke.monitorOnly = false;
  m.config = config;
});

describe("moderation chained through the bot", () => {
  const sanctioned = (guild: { members: { ban: unknown } }) =>
    vi.mocked(guild.members.ban as (id: string) => void).mock.calls.some(([id]) => id === "mod");

  it("stops a moderator at the third quick /ban", async () => {
    const { guild, moderation } = setup();
    await moderation.ban("g1", "a", mod, "x");
    await moderation.ban("g1", "b", mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(false);
    expect(m.securityEvent).not.toHaveBeenCalled();

    await moderation.ban("g1", "c", mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(true);
    expect(m.quarantine).toHaveBeenCalledTimes(1);
    expect(m.lockdown).toHaveBeenCalledTimes(1);
  });

  it("adds up bans by hand and bans through the bot", async () => {
    const { client, djs, guild, moderation } = setup();
    new AntiNukeModule(djs).register();
    const byHand = { action: AuditLogEvent.MemberBanAdd, executorId: "mod", targetId: "a" };
    client.emit("guildAuditLogEntryCreate", byHand, guild);
    client.emit("guildAuditLogEntryCreate", byHand, guild);
    await flush();
    expect(sanctioned(guild)).toBe(false);
    await moderation.ban("g1", "c", mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(true);
  });

  // ioredis queues commands while disconnected and replays them together: they would look like a burst.
  it("does not count while Redis is unreachable", async () => {
    m.redisStatus = "reconnecting";
    const { guild, moderation } = setup();
    for (const id of ["a", "b", "c"]) await moderation.ban("g1", id, mod, "x");
    await flush();
    expect(m.counters.size).toBe(0);
    expect(sanctioned(guild)).toBe(false);
  });

  // Redis frozen with its connection still open: the replies all come at once when it wakes up.
  it("does not hold bans against anyone when Redis answers late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    m.redisLagMs = 60_000;
    const { guild, moderation } = setup();
    for (const id of ["a", "b", "c"]) await moderation.ban("g1", id, mod, "x");
    await flush();
    expect(m.counters.size).toBe(1);
    expect(sanctioned(guild)).toBe(false);
  });

  it("counts one person once, however many times the button is pressed", async () => {
    const { guild, moderation } = setup();
    for (let press = 0; press < 4; press++) await moderation.ban("g1", "troll", mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(false);
    await moderation.ban("g1", "b", mod, "x");
    await moderation.ban("g1", "c", mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(true);
  });

  it("counts softbans with bans", async () => {
    const { guild, moderation, target } = setup();
    await moderation.ban("g1", "a", mod, "x");
    await moderation.softban(target("b"), mod, "x");
    await moderation.softban(target("c"), mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(true);
  });

  it("stops a moderator at the fifth quick /kick", async () => {
    const { guild, moderation, target } = setup();
    for (const id of ["a", "b", "c", "d"]) await moderation.kick(target(id), mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(false);
    await moderation.kick(target("e"), mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(true);
  });

  it("allows a /nuke but not three in a row, and does not bring the old channels back", async () => {
    const { guild, moderation } = setup();
    moderation.reportChannelNuke(guild as unknown as Guild, "c1", mod);
    moderation.reportChannelNuke(guild as unknown as Guild, "c2", mod);
    await flush();
    expect(sanctioned(guild)).toBe(false);
    // Unlike a ban, /nuke has no moderation case, and Discord only names the bot.
    expect(m.securityEvent).toHaveBeenCalledTimes(2);
    expect(m.securityEvent.mock.calls[0]![0].data).toMatchObject({ actorId: "mod", type: "ANTI_NUKE_CHANNEL_DELETE" });
    moderation.reportChannelNuke(guild as unknown as Guild, "c3", mod);
    await flush();
    expect(sanctioned(guild)).toBe(true);
    expect(m.restore).not.toHaveBeenCalled();
  });

  it("does not count a ban Discord refused", async () => {
    const { guild, moderation } = setup();
    guild.members.ban.mockRejectedValue(new Error("Missing Permissions"));
    for (const id of ["a", "b", "c"]) await moderation.ban("g1", id, mod, "x").catch(() => undefined);
    await flush();
    expect(m.lockdown).not.toHaveBeenCalled();
    expect(sanctioned(guild)).toBe(false);
  });

  it("leaves whitelisted staff alone", async () => {
    m.whitelist.add("mod");
    const { guild, moderation } = setup();
    for (const id of ["a", "b", "c", "d"]) await moderation.ban("g1", id, mod, "x");
    await flush();
    expect(sanctioned(guild)).toBe(false);
    expect(m.securityEvent).not.toHaveBeenCalled();
  });

  it("only reports while the anti-nuke is in monitoring mode", async () => {
    m.config = defaultGuildConfig();
    const { guild, moderation } = setup();
    for (const id of ["a", "b", "c"]) await moderation.ban("g1", id, mod, "x");
    await flush();
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
    expect(sanctioned(guild)).toBe(false);
    expect(m.lockdown).not.toHaveBeenCalled();
  });
});

describe("temporary voice channels", () => {
  const deletion = { action: AuditLogEvent.ChannelDelete, targetId: "vc1" };

  it("lets a member delete the one they own", async () => {
    const { client, djs, guild } = setup();
    new AntiNukeModule(djs).register();
    await rememberTempVoice("vc1", "alice");
    client.emit("guildAuditLogEntryCreate", { ...deletion, executorId: "alice" }, guild);
    await flush();
    expect(m.lockdown).not.toHaveBeenCalled();
    expect(guild.members.ban).not.toHaveBeenCalled();
  });

  it("still belongs to its member months later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, djs, guild } = setup();
    new AntiNukeModule(djs).register();
    await rememberTempVoice("vc1", "alice");
    vi.setSystemTime(Date.now() + 90 * 24 * 3600 * 1000);
    client.emit("guildAuditLogEntryCreate", { ...deletion, executorId: "alice" }, guild);
    await flush();
    expect(guild.members.ban).not.toHaveBeenCalled();
  });

  it("are not recreated by a restore: nobody would own the copy", async () => {
    const { restoreFromSnapshot } = await vi.importActual<typeof import("../queue/restoreQueue.js")>(
      "../queue/restoreQueue.js",
    );
    await rememberTempVoice("vc1", "alice");
    const create = vi.fn(async ({ name }: { name: string }) => ({ id: `new-${name}` }));
    const guild = { id: "g1", roles: { cache: new Map() }, channels: { cache: new Map(), create } };
    const channel = (id: string) => ({ id, name: id, type: 2, parentId: null, permissionOverwrites: [] });
    await restoreFromSnapshot(guild as unknown as Guild, {
      roles: [],
      channels: [channel("vc1"), channel("lobby")],
      emojis: [],
    } as unknown as SnapshotPayload);
    expect(create.mock.calls.map(([options]) => options.name)).toEqual(["lobby"]);
  });

  it("still reacts when someone else deletes it, or when its owner deletes another channel", async () => {
    const { client, djs, guild } = setup();
    new AntiNukeModule(djs).register();
    await rememberTempVoice("vc1", "alice");
    client.emit("guildAuditLogEntryCreate", { ...deletion, executorId: "evil" }, guild);
    client.emit("guildAuditLogEntryCreate", { ...deletion, targetId: "general", executorId: "alice" }, guild);
    await flush();
    expect(guild.members.ban).toHaveBeenCalledWith("evil", expect.anything());
    expect(guild.members.ban).toHaveBeenCalledWith("alice", expect.anything());
  });
});

describe("giving a role with dangerous permissions", () => {
  const ROLES = {
    admin: ["100000000000000001", "8", 1],
    admin2: ["100000000000000002", "8", 2],
    vip: ["100000000000000003", "0", 3],
    integration: ["100000000000000004", "8", 4],
    bot: ["100000000000000005", "8", 50],
    top: ["100000000000000006", "8", 99],
  } as const;
  type RoleName = keyof typeof ROLES;
  const G = "200000000000000000";
  const BOB = "300000000000000001";
  const BOT = "300000000000000002";
  const JOINED = "2026-01-01T00:00:00.000Z";

  /** Real discord.js objects: only the requests are replaced, since how a role is removed is the point. */
  function giving(...given: RoleName[]) {
    const client = new Client({ intents: [] });
    client.user = { id: BOT } as Client<true>["user"];
    const everyone = { id: G, name: "@everyone", permissions: "0", position: 0 };
    const roles = Object.entries(ROLES).map(([name, [id, permissions, position]]) => ({
      id,
      name,
      permissions,
      position,
      managed: name === "integration",
    }));
    const user = (id: string) => ({ id, username: id, discriminator: "0", avatar: null });
    type Internals = { _add(data: unknown): Guild };
    const guild = (client.guilds as unknown as Internals)._add({
      id: G,
      owner_id: "owner",
      roles: [everyone, ...roles],
      members: [
        { user: user(BOT), joined_at: JOINED, roles: [ROLES.bot[0]] },
        // The bot has not heard of the new role yet, and still believes in one Bob has lost.
        { user: user(BOB), joined_at: JOINED, roles: [ROLES.admin2[0]] },
      ],
    });
    const removed = vi.spyOn(client.rest, "delete").mockResolvedValue(undefined);
    const rewritten = vi.spyOn(client.rest, "patch").mockResolvedValue(undefined);
    new PermissionGuardModule(client).register();
    const give = async (executorId = "evil") => {
      const changes = [{ key: "$add", new: given.map((name) => ({ id: ROLES[name][0], name })) }];
      client.emit(
        "guildAuditLogEntryCreate",
        { action: AuditLogEvent.MemberRoleUpdate, executorId, targetId: BOB, changes } as never,
        guild,
      );
      await flush();
    };
    const route = (name: RoleName) => `/guilds/${G}/members/${BOB}/roles/${ROLES[name][0]}`;
    return { give, removed, rewritten, route };
  }

  it("records it and takes back that role only, without rewriting the member's roles", async () => {
    const { give, removed, rewritten, route } = giving("vip", "admin");
    await give();
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
    expect(m.securityEvent.mock.calls[0]![0].data).toMatchObject({
      type: "DANGEROUS_PERMISSIONS",
      actorId: "evil",
      targetId: BOB,
    });
    expect(removed.mock.calls.map(([path]) => path)).toEqual([route("admin")]);
    // Sending the whole list back would return admin2, which Bob no longer has.
    expect(rewritten).not.toHaveBeenCalled();
  });

  it("does not wait for the log channel or the database to take it back", async () => {
    const { give, removed } = giving("admin");
    m.logSecurity.mockReturnValue(new Promise(() => undefined));
    await give();
    expect(removed).toHaveBeenCalledTimes(1);
    m.securityEvent.mockRejectedValueOnce(new Error("P1001"));
    await give();
    expect(removed).toHaveBeenCalledTimes(2);
  });

  it("takes back the others when Discord refuses one", async () => {
    const { give, removed, route } = giving("admin", "admin2");
    removed.mockRejectedValueOnce(new Error("Missing Permissions"));
    await give();
    expect(removed.mock.calls.map(([path]) => path)).toEqual([route("admin"), route("admin2")]);
  });

  it("ignores a harmless role", async () => {
    const { give, removed } = giving("vip");
    await give();
    expect(m.securityEvent).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });

  it("ignores whitelisted staff", async () => {
    m.whitelist.add("trusted");
    const { give, removed } = giving("admin");
    await give("trusted");
    expect(m.securityEvent).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });

  it("records the roles it cannot take back", async () => {
    const { give, removed } = giving("top", "integration");
    await give();
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
  });

  it("only records it in monitoring mode", async () => {
    m.config = defaultGuildConfig();
    const { give, removed } = giving("admin");
    await give();
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
  });
});

describe("editing the permissions of a role", () => {
  const [KICK, BAN, ADMIN, EMBED] = [1n << 1n, 1n << 2n, 1n << 3n, 1n << 14n];
  const [G, ROLE, TOP, BOT] = ["200000000000000000", "100000000000000001", "100000000000000005", "300000000000000002"];
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    vi.clearAllMocks();
    m.whitelist.clear();
    const config = defaultGuildConfig();
    config.antiNuke.monitorOnly = false;
    m.config = config;
  });

  /** Real discord.js objects, in front of a Discord that holds the role and takes 5 ms to answer. */
  function role(permissions: bigint) {
    let held = permissions;
    const data = () => ({ id: ROLE, name: "r", permissions: String(held), position: 1, managed: false });
    const client = new Client({ intents: [] });
    client.user = { id: BOT } as Client<true>["user"];
    const guild = (client.guilds as unknown as { _add(data: unknown): Guild })._add({
      id: G,
      owner_id: "owner",
      roles: [
        { id: G, name: "@everyone", permissions: "0", position: 0 },
        { id: TOP, name: "bot", permissions: "8", position: 5 },
        data(),
      ],
      members: [
        { user: { id: BOT, username: "b", discriminator: "0", avatar: null }, joined_at: "2026-01-01T00:00:00.000Z", roles: [TOP] },
      ],
    });
    const read = vi.spyOn(client.rest, "get").mockImplementation(async () => {
      await later(5);
      return data();
    });
    const written = vi.spyOn(client.rest, "patch").mockImplementation(async (_route, options) => {
      await later(5);
      held = BigInt((options!.body as { permissions: string }).permissions);
      return data();
    });
    new PermissionGuardModule(client).register();
    const edit = (next: bigint, executorId = "evil") => {
      const changes = [{ key: "permissions", old: String(held), new: String(next) }];
      held = next;
      (guild.roles as unknown as { _add(data: unknown): void })._add(data()); // GUILD_ROLE_UPDATE
      const entry = { action: AuditLogEvent.RoleUpdate, executorId, targetId: ROLE, changes };
      client.emit("guildAuditLogEntryCreate", entry as never, guild);
    };
    return { edit, read, written, settled: () => later(60).then(() => held) };
  }

  it("never gives back what was taken away", async () => {
    const { edit, written, settled } = role(ADMIN | KICK);
    edit(KICK | EMBED);
    expect(await settled()).toBe(KICK | EMBED);
    expect(written).not.toHaveBeenCalled();
    expect(m.securityEvent).not.toHaveBeenCalled();
  });

  it("takes back only the sensitive permissions that were added", async () => {
    const { edit, settled } = role(BAN | KICK);
    edit(KICK | ADMIN | EMBED);
    expect(await settled()).toBe(KICK | EMBED);
    expect(m.securityEvent).toHaveBeenCalledTimes(1);
  });

  it("takes back everything when the role is edited twice in a row", async () => {
    const { edit, settled } = role(EMBED);
    edit(EMBED | ADMIN);
    edit(EMBED | ADMIN | BAN);
    expect(await settled()).toBe(EMBED);
  });

  it("still takes them back when Discord does not let the role be read", async () => {
    const { edit, read, settled } = role(EMBED);
    read.mockRejectedValueOnce(new Error("503"));
    edit(EMBED | ADMIN);
    expect(await settled()).toBe(EMBED);
  });

  it("does not undo the owner who empties the role meanwhile", async () => {
    m.whitelist.add("owner");
    const { edit, settled } = role(ADMIN);
    edit(ADMIN | BAN);
    edit(0n, "owner");
    expect(await settled()).toBe(0n);
  });
});
