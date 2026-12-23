import { randomUUID } from "node:crypto";
import type { Client, GuildMember } from "discord.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../services/LogService.js", () => ({ logService: { log: vi.fn() } }));

import { getOrCreateGuild, prisma } from "@sentinel/database";
import { SHOP_CATALOG } from "@sentinel/shared";
import { funService } from "../fun/FunService.js";
import { economyService } from "./EconomyService.js";
import { inventoryService } from "./InventoryService.js";
import { shopService } from "./ShopService.js";

const client = {} as Client;
const TIMES = 6;

/** What happens when the same person presses the button several times at once, on a real Postgres. */
describe.skipIf(!process.env.DATABASE_URL)("economy under concurrent use", () => {
  const guildId = `test-eco-${Date.now()}`;
  let user: string;
  const key = () => ({ guildId_userId: { guildId, userId: user } });
  const wallet = () => prisma.userWallet.findUniqueOrThrow({ where: key() });
  const give = (cash: number, bank = 0) => prisma.userWallet.create({ data: { guildId, userId: user, cash, bank } });
  const succeeded = async (run: () => Promise<unknown>) =>
    (await Promise.allSettled(Array.from({ length: TIMES }, run))).filter((r) => r.status === "fulfilled").length;

  beforeAll(async () => {
    await getOrCreateGuild(guildId);
  });
  beforeEach(() => {
    user = randomUUID();
  });
  afterAll(async () => {
    await prisma.userInventoryItem.deleteMany({ where: { guildId } });
    await prisma.guild.delete({ where: { id: guildId } });
    await prisma.$disconnect();
  });

  it.each(["daily", "weekly", "monthly", "work", "crime"] as const)("pays /%s once", async (reward) => {
    await give(0);
    expect(await succeeded(() => economyService[reward](guildId, user))).toBe(1);
  });

  it("does not deposit or withdraw more than there is", async () => {
    await give(100);
    expect(await succeeded(() => economyService.deposit(guildId, user, 100))).toBe(1);
    expect(await wallet()).toMatchObject({ cash: 0, bank: 100 });
    expect(await succeeded(() => economyService.withdraw(guildId, user, 100))).toBe(1);
    expect(await wallet()).toMatchObject({ cash: 100, bank: 0 });
  });

  it("sells one catalogue item for the price of one", async () => {
    const [itemKey, { price }] = Object.entries(SHOP_CATALOG)[0]!;
    await give(price);
    expect(await succeeded(() => inventoryService.buyCatalog(guildId, user, itemKey))).toBe(1);
    expect((await wallet()).cash).toBe(0);
    expect((await inventoryService.list(guildId, user))[0]?.qty).toBe(1);
  });

  it("uses an item once", async () => {
    const itemKey = Object.keys(SHOP_CATALOG).find((k) => SHOP_CATALOG[k]!.effect === "mystery")!;
    await give(0);
    await inventoryService.addItem(guildId, user, itemKey);
    vi.spyOn(Math, "random").mockReturnValue(0); // always 200 $
    expect(await succeeded(() => inventoryService.useItem(guildId, user, itemKey))).toBe(1);
    vi.restoreAllMocks();
    expect((await wallet()).cash).toBe(200);
    expect(await inventoryService.list(guildId, user)).toEqual([]);
  });

  it("keeps what is received while a bet is being settled", async () => {
    await give(1000);
    await Promise.all([
      ...Array.from({ length: TIMES }, () => funService.applyBet(guildId, user, 10, client, "coinflip", 10)),
      ...Array.from({ length: TIMES }, () =>
        prisma.userWallet.update({ where: key(), data: { cash: { increment: 100 } } }),
      ),
    ]);
    expect((await wallet()).cash).toBe(1000 + TIMES * 110);
  });

  it("does not let the same money be bet several times", async () => {
    await give(100);
    expect(await succeeded(() => funService.applyBet(guildId, user, -100, client, "coinflip", 100))).toBe(1);
    expect((await wallet()).cash).toBe(0);
  });

  it("takes a stake only when it is there", async () => {
    await give(100);
    expect(await succeeded(() => economyService.charge(guildId, user, 100))).toBe(1);
    expect((await wallet()).cash).toBe(0);
  });

  describe("role shop", () => {
    const buyer = (add: () => Promise<unknown>, owned: string[] = []) =>
      ({
        id: user,
        roles: { cache: new Map(owned.map((id) => [id, {}])), add: vi.fn(add) },
        guild: {
          id: guildId,
          roles: {
            everyone: { permissions: { bitfield: 0n } },
            cache: new Map([["vip", { id: "vip", name: "VIP", managed: false, permissions: { bitfield: 0n } }]]),
          },
        },
      }) as unknown as GuildMember;

    it("gives the money back when the role cannot be given", async () => {
      await give(500);
      const item = await shopService.add(guildId, "VIP", 300, "vip");
      const member = buyer(() => Promise.reject(new Error("Missing Permissions")));
      await expect(shopService.buy(member, item.id, client)).rejects.toThrow(/rembours/);
      expect((await wallet()).cash).toBe(500);
    });

    it("does not sell a role the member already has", async () => {
      await give(500);
      const item = await shopService.add(guildId, "VIP", 300, "vip");
      await expect(shopService.buy(buyer(async () => undefined, ["vip"]), item.id, client)).rejects.toThrow(/déjà/);
      expect((await wallet()).cash).toBe(500);
    });

    it("lets a newcomer spend the starting money", async () => {
      const item = await shopService.add(guildId, "VIP", 40, "vip");
      await shopService.buy(buyer(async () => undefined), item.id, client);
      expect((await wallet()).cash).toBe(60);
    });

    it("charges once for the money available", async () => {
      await give(300);
      const item = await shopService.add(guildId, "VIP", 300, "vip");
      const member = buyer(async () => undefined);
      expect(await succeeded(() => shopService.buy(member, item.id, client))).toBe(1);
      expect((await wallet()).cash).toBe(0);
    });
  });
});
