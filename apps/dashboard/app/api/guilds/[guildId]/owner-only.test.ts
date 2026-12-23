import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultGuildConfig, type GuildConfig } from "@sentinel/shared";

const m = vi.hoisted(() => ({
  role: "manager" as "manager" | "owner",
  stored: null as unknown as GuildConfig,
  cached: null as GuildConfig | null,
  update: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
  discord: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [] }) }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: {} }) }));
vi.mock("next-auth/jwt", () => ({ getToken: async () => ({ accessToken: "t", expiresAt: 9_999_999_999 }) }));
vi.mock("next-auth/providers/discord", () => ({ default: () => ({}) }));
vi.mock("@/lib/queues", () => ({ getSharedRedis: () => ({ publish: async () => 1 }) }));
vi.mock("@sentinel/database", () => ({
  getGuildConfig: async () => m.cached ?? m.stored,
  invalidateGuildConfigCache: () => {
    m.cached = null;
  },
  updateGuildConfig: async (id: string, patch: (stored: GuildConfig) => Partial<GuildConfig>) =>
    m.update(id, patch(structuredClone(m.stored))),
  prisma: {
    whitelistEntry: {
      upsert: m.upsert,
      deleteMany: m.deleteMany,
      findUnique: async () => ({ level: "TRUSTED" }),
    },
  },
}));

import { PATCH } from "./config/route";
import { DELETE, POST } from "./whitelist/route";

const GUILD = "12345678901234567";
const ctx = { params: Promise.resolve({ guildId: GUILD }) };
const USER = "98765432109876543";

function patch(body: unknown) {
  return PATCH(new Request("http://x/config", { method: "PATCH", body: JSON.stringify(body) }), ctx);
}

describe("owner-only settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.role = "manager";
    m.cached = null;
    vi.stubGlobal("fetch", m.discord);
    m.discord.mockImplementation(async () =>
      Response.json([{ id: GUILD, name: "G", icon: null, owner: m.role === "owner", permissions: "32" }]),
    );
    m.stored = defaultGuildConfig();
    m.stored.antiNuke.monitorOnly = false;
    m.update.mockImplementation(async (_id: string, p: Partial<GuildConfig>) => ({ ...m.stored, ...p }));
    m.upsert.mockResolvedValue({ id: "w1", userId: USER, level: "TRUSTED" });
  });

  it("a manager cannot disarm anti-nuke, switch security off or change the quarantine role", async () => {
    const { antiNuke, features } = m.stored;
    for (const body of [
      { antiNuke: { ...antiNuke, monitorOnly: true } },
      { features: { ...features, security: false } },
      { features: { security: false } },
      { features: { snapshots: false } }, // anti-nuke restores the latest snapshot
      { quarantineRoleId: USER },
    ]) {
      expect((await patch(body)).status).toBe(403);
    }
    expect(m.update).not.toHaveBeenCalled();
  });

  it("a manager can still save everything else", async () => {
    const { features, antiNuke } = m.stored;
    expect((await patch({ locale: "en" })).status).toBe(200);
    expect((await patch({ features: { ...features, fun: true }, antiNuke })).status).toBe(200);
  });

  it("the owner can change them", async () => {
    m.role = "owner";
    expect((await patch({ antiNuke: { ...m.stored.antiNuke, monitorOnly: true } })).status).toBe(200);
    expect(m.discord).toHaveBeenCalledTimes(1); // Discord rate-limits this call
  });

  it("does not tell a rate-limited owner that they are not the owner", async () => {
    m.role = "owner";
    m.discord.mockImplementation(async () => new Response("{}", { status: 429 }));
    const { antiNuke } = m.stored;
    expect((await patch({ antiNuke: { ...antiNuke, monitorOnly: true } })).status).toBe(503);
  });

  it("someone without Manage Server is refused", async () => {
    m.discord.mockImplementation(async () =>
      Response.json([{ id: GUILD, name: "G", icon: null, owner: false, permissions: "0" }]),
    );
    expect((await patch({ locale: "en" })).status).toBe(403);
  });

  it("an unrelated save does not write back an outdated anti-nuke state", async () => {
    m.cached = structuredClone(m.stored);
    m.cached.antiNuke.monitorOnly = true;
    await patch({ locale: "en" });
    expect(m.update).toHaveBeenCalledWith(expect.any(String), { locale: "en" });
  });

  it("a save from a page opened earlier keeps the counter and the birthdays the bot stored since", async () => {
    const page = structuredClone(m.stored);
    m.stored.counting = { channelId: "c", nextNumber: 21, lastUserId: "z", highScore: 20 };
    m.stored.birthday.entries = { alice: "12-25" };
    await patch({ counting: { ...page.counting, channelId: "d" }, birthday: page.birthday });
    expect(m.update).toHaveBeenCalledWith(expect.any(String), {
      counting: { channelId: "d", nextNumber: 21, lastUserId: "z", highScore: 20 },
      birthday: m.stored.birthday,
    });
  });

  it("only the owner edits the whitelist", async () => {
    const add = () =>
      POST(new Request("http://x/w", { method: "POST", body: JSON.stringify({ userId: USER, level: "TRUSTED" }) }), ctx);
    const remove = () => DELETE(new Request(`http://x/w?userId=${USER}`, { method: "DELETE" }), ctx);
    expect((await add()).status).toBe(403);
    expect((await remove()).status).toBe(403);
    expect(m.upsert).not.toHaveBeenCalled();
    expect(m.deleteMany).not.toHaveBeenCalled();
    m.role = "owner";
    expect((await add()).status).toBe(200);
    expect((await remove()).status).toBe(200);
  });
});
