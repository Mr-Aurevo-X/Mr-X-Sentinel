import { beforeEach, describe, expect, it, vi } from "vitest";

/** In-memory wallets with Prisma's semantics: update throws on a missing row, transactions roll back. */
const store = vi.hoisted(() => {
  type Row = { cash: number; bank: number };
  type Where = { guildId_userId: { userId: string } };
  const state = { rows: new Map<string, Row>() };
  const apply = (row: Row, cash: { increment?: number; decrement?: number }) => {
    row.cash += (cash.increment ?? 0) - (cash.decrement ?? 0);
    return { ...row };
  };
  const userWallet = {
    async upsert(a: { where: Where; create: Row; update: { cash?: { increment?: number } } }) {
      const id = a.where.guildId_userId.userId;
      const row = state.rows.get(id);
      if (!row) {
        state.rows.set(id, { cash: a.create.cash, bank: a.create.bank });
        return { ...state.rows.get(id)! };
      }
      return apply(row, a.update.cash ?? {});
    },
    async update(a: { where: Where; data: { cash: { increment?: number; decrement?: number } } }) {
      const row = state.rows.get(a.where.guildId_userId.userId);
      if (!row) throw new Error("P2025: record not found");
      return apply(row, a.data.cash);
    },
    async updateMany(a: {
      where: { userId: string; cash: { gte: number } };
      data: { cash: { decrement: number } };
    }) {
      const row = state.rows.get(a.where.userId);
      if (!row || row.cash < a.where.cash.gte) return { count: 0 };
      apply(row, a.data.cash);
      return { count: 1 };
    },
  };
  const prisma = {
    userWallet,
    async $transaction<T>(fn: (tx: { userWallet: typeof userWallet }) => Promise<T>): Promise<T> {
      const backup = new Map([...state.rows].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn({ userWallet });
      } catch (err) {
        state.rows = backup;
        throw err;
      }
    },
  };
  return { state, prisma };
});

vi.mock("@sentinel/database", () => ({ prisma: store.prisma, getGuildConfig: vi.fn() }));
vi.mock("./InventoryService.js", () => ({
  inventoryService: {
    hasRobShield: vi.fn().mockResolvedValue(false),
    checkRobPairCooldown: vi.fn().mockResolvedValue(undefined),
    setRobPairCooldown: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("../../services/LogService.js", () => ({ logService: { log: vi.fn() } }));

import { EconomyService } from "./EconomyService.js";

const cash = (id: string) => store.state.rows.get(id)?.cash;

describe("EconomyService.transfer", () => {
  const eco = new EconomyService();

  beforeEach(() => {
    store.state.rows = new Map([["alice", { cash: 500, bank: 0 }]]);
    vi.restoreAllMocks();
  });

  it("creates the recipient's wallet and moves the money", async () => {
    await eco.transfer("g1", "alice", "bob", 400);
    expect(cash("alice")).toBe(100);
    expect(cash("bob")).toBe(500); // 100 de départ + 400
  });

  it("credits an existing wallet", async () => {
    store.state.rows.set("bob", { cash: 20, bank: 0 });
    await eco.transfer("g1", "alice", "bob", 400);
    expect(cash("bob")).toBe(420);
  });

  it("refuses to spend more than the balance and changes nothing", async () => {
    await expect(eco.transfer("g1", "alice", "bob", 501)).rejects.toThrow(/Fonds insuffisants/);
    expect(cash("alice")).toBe(500);
  });

  it("cannot spend the same money twice in parallel", async () => {
    const results = await Promise.allSettled([
      eco.transfer("g1", "alice", "bob", 400),
      eco.transfer("g1", "alice", "carol", 400),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(cash("alice")).toBe(100);
  });

  it("lets a thief without a wallet keep what was stolen", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const amount = await eco.rob("g1", "thief", "alice");
    expect(cash("alice")).toBe(500 - amount);
    expect(cash("thief")).toBe(100 + amount);
  });
});
