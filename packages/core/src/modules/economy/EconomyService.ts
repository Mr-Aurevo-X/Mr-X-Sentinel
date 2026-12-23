import { prisma, getGuildConfig, type Prisma } from "@sentinel/database";
import type { Client } from "discord.js";
import { formatMoney } from "@sentinel/shared";
import { logService } from "../../services/LogService.js";
import { inventoryService } from "./InventoryService.js";

const WEEKLY_REWARD = 1500;
const MONTHLY_REWARD = 5000;
const WEEKLY_MS = 7 * 86_400_000;
const MONTHLY_MS = 30 * 86_400_000;
const CRIME_MS = 2 * 3_600_000;
const STARTING_CASH = 100;

export class EconomyService {
  private async ecoRange(guildId: string, kind: "daily" | "work") {
    const cfg = await getGuildConfig(guildId);
    if (kind === "daily") {
      const min = cfg.economy.dailyMin;
      const max = Math.max(min, cfg.economy.dailyMax);
      return { min, max };
    }
    const min = cfg.economy.workMin;
    const max = Math.max(min, cfg.economy.workMax);
    return { min, max };
  }

  async getOrCreateWallet(guildId: string, userId: string, db: Prisma.TransactionClient = prisma) {
    return db.userWallet.upsert({
      where: { guildId_userId: { guildId, userId } },
      create: { guildId, userId, cash: STARTING_CASH, bank: 0 },
      update: {},
    });
  }

  /**
   * Takes money only if it is there, in a single statement: reading the balance first would let two
   * commands sent together spend the same money.
   */
  async charge(guildId: string, userId: string, amount: number, db: Prisma.TransactionClient = prisma) {
    const { cash } = await this.getOrCreateWallet(guildId, userId, db);
    const [wallet] = await db.userWallet.updateManyAndReturn({
      where: { guildId, userId, cash: { gte: amount } },
      data: { cash: { decrement: amount } },
    });
    if (!wallet) throw new Error(`Pas assez d'argent. ${formatMoney(cash)} disponible.`);
    return wallet;
  }

  async refund(guildId: string, userId: string, amount: number) {
    return prisma.userWallet.update({
      where: { guildId_userId: { guildId, userId } },
      data: { cash: { increment: amount } },
    });
  }

  async daily(guildId: string, userId: string) {
    const { min, max } = await this.ecoRange(guildId, "daily");
    return this.claimTimedReward(guildId, userId, {
      field: "lastDaily",
      cooldownMs: 86_400_000,
      reward: () => Math.floor(Math.random() * (max - min + 1)) + min,
      cooldownLabel: "Daily",
    });
  }

  async weekly(guildId: string, userId: string) {
    return this.claimTimedReward(guildId, userId, {
      field: "lastWeekly",
      cooldownMs: WEEKLY_MS,
      reward: () => WEEKLY_REWARD,
      cooldownLabel: "Weekly",
    });
  }

  async monthly(guildId: string, userId: string) {
    return this.claimTimedReward(guildId, userId, {
      field: "lastMonthly",
      cooldownMs: MONTHLY_MS,
      reward: () => MONTHLY_REWARD,
      cooldownLabel: "Monthly",
    });
  }

  async work(guildId: string, userId: string) {
    const { min, max } = await this.ecoRange(guildId, "work");
    return this.claimTimedReward(guildId, userId, {
      field: "lastWork",
      cooldownMs: 3_600_000,
      reward: () => Math.floor(Math.random() * (max - min + 1)) + min,
      cooldownLabel: "Travail",
      cooldownError: "Tu dois attendre 1h entre deux travails.",
    });
  }

  private async claimTimedReward(
    guildId: string,
    userId: string,
    opts: {
      field: "lastDaily" | "lastWeekly" | "lastMonthly" | "lastWork";
      cooldownMs: number;
      reward: () => number;
      cooldownLabel: string;
      cooldownError?: string;
    },
  ) {
    const wallet = await this.getOrCreateWallet(guildId, userId);
    const now = new Date();
    const tooSoon = (last: Date) => {
      const next = new Date(last.getTime() + opts.cooldownMs);
      return new Error(
        opts.cooldownError ??
          `${opts.cooldownLabel} déjà pris. Réessaie <t:${Math.floor(next.getTime() / 1000)}:R>.`,
      );
    };
    const last = wallet[opts.field];
    if (last && now.getTime() - last.getTime() < opts.cooldownMs) throw tooSoon(last);
    const reward = opts.reward();
    const updated = await this.claim(guildId, userId, opts.field, now, opts.cooldownMs, reward);
    if (!updated) throw tooSoon(now);
    return { reward, wallet: updated };
  }

  /** The cooldown is part of the update, so that commands sent together are paid once. */
  private async claim(
    guildId: string,
    userId: string,
    field: "lastDaily" | "lastWeekly" | "lastMonthly" | "lastWork" | "lastCrime",
    now: Date,
    cooldownMs: number,
    amount: number,
  ) {
    const [wallet] = await prisma.userWallet.updateManyAndReturn({
      where: {
        guildId,
        userId,
        OR: [{ [field]: null }, { [field]: { lte: new Date(now.getTime() - cooldownMs) } }],
      },
      data: { cash: { increment: amount }, [field]: now },
    });
    return wallet;
  }

  async transfer(guildId: string, fromId: string, toId: string, amount: number) {
    if (amount <= 0) throw new Error("Montant invalide.");
    const from = await this.getOrCreateWallet(guildId, fromId);
    if (from.cash < amount) throw new Error(`Fonds insuffisants. Solde : ${formatMoney(from.cash)}.`);
    await prisma.$transaction(async (tx) => {
      const debited = await tx.userWallet.updateMany({
        where: { guildId, userId: fromId, cash: { gte: amount } },
        data: { cash: { decrement: amount } },
      });
      if (debited.count === 0) throw new Error("Fonds insuffisants.");
      await tx.userWallet.upsert({
        where: { guildId_userId: { guildId, userId: toId } },
        create: { guildId, userId: toId, cash: STARTING_CASH + amount, bank: 0 },
        update: { cash: { increment: amount } },
      });
    });
  }

  async rob(guildId: string, thiefId: string, victimId: string) {
    if (await inventoryService.hasRobShield(guildId, victimId)) {
      throw new Error("Cette personne est protégée par un bouclier anti-rob.");
    }
    await inventoryService.checkRobPairCooldown(guildId, thiefId, victimId);
    const success = Math.random() < 0.35;
    const victim = await this.getOrCreateWallet(guildId, victimId);
    const amount = Math.min(victim.cash, Math.floor(Math.random() * 400) + 50);
    if (!success || amount <= 0) throw new Error("Braquage raté !");
    await this.transfer(guildId, victimId, thiefId, amount);
    await inventoryService.setRobPairCooldown(guildId, thiefId, victimId);
    return amount;
  }

  async crime(guildId: string, userId: string) {
    const wallet = await this.getOrCreateWallet(guildId, userId);
    const now = new Date();
    const tooSoon = "Attends 2h entre deux crimes.";
    if (wallet.lastCrime && now.getTime() - wallet.lastCrime.getTime() < CRIME_MS) throw new Error(tooSoon);
    const caught = Math.random() < 0.4;
    const amount = caught
      ? -Math.floor(Math.random() * 200) - 50
      : Math.floor(Math.random() * 500) + 100;
    const updated = await this.claim(guildId, userId, "lastCrime", now, CRIME_MS, amount);
    if (!updated) throw new Error(tooSoon);
    return { amount, caught, wallet: updated };
  }

  async deposit(guildId: string, userId: string, amount: number) {
    const w = await this.getOrCreateWallet(guildId, userId);
    const [updated] = await prisma.userWallet.updateManyAndReturn({
      where: { guildId, userId, cash: { gte: amount } },
      data: { cash: { decrement: amount }, bank: { increment: amount } },
    });
    if (!updated) throw new Error(`Pas assez en poche. ${formatMoney(w.cash)} disponible.`);
    return updated;
  }

  async withdraw(guildId: string, userId: string, amount: number) {
    const w = await this.getOrCreateWallet(guildId, userId);
    const [updated] = await prisma.userWallet.updateManyAndReturn({
      where: { guildId, userId, bank: { gte: amount } },
      data: { bank: { decrement: amount }, cash: { increment: amount } },
    });
    if (!updated) throw new Error(`Pas assez en banque. ${formatMoney(w.bank)} disponible.`);
    return updated;
  }

  async leaderboard(guildId: string, limit = 50) {
    const rows = await prisma.userWallet.findMany({ where: { guildId } });
    return rows
      .map((w) => ({ ...w, total: w.cash + w.bank }))
      .sort((a, b) => b.total - a.total)
      .slice(0, limit);
  }

  async logEconomy(client: Client, guildId: string, title: string, description: string, userId: string) {
    await logService.log(client, guildId, "economy", {
      title,
      description,
      actorId: userId,
    });
  }
}

export const economyService = new EconomyService();
