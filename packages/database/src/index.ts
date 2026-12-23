import { PrismaClient } from "@prisma/client";
import {
  defaultGuildConfig,
  parseGuildConfig,
  type GuildConfig,
} from "@sentinel/shared";
import { guildConfigCache, notifyGuildConfigChanged } from "./guildConfigCache.js";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export async function getOrCreateGuild(guildId: string) {
  const existing = await prisma.guild.findUnique({ where: { id: guildId } });
  if (existing) return existing;

  return prisma.guild.create({
    data: {
      id: guildId,
      config: defaultGuildConfig() as object,
    },
  });
}

async function loadGuildConfigUncached(guildId: string): Promise<GuildConfig> {
  const guild = await getOrCreateGuild(guildId);
  return parseGuildConfig(guild.config);
}

export async function getGuildSetupComplete(guildId: string): Promise<boolean> {
  const row = await prisma.guild.findUnique({
    where: { id: guildId },
    select: { setupComplete: true },
  });
  return Boolean(row?.setupComplete);
}

export async function getGuildConfig(guildId: string): Promise<GuildConfig> {
  const cached = guildConfigCache.get(guildId);
  if (cached) return cached;
  const parsed = await loadGuildConfigUncached(guildId);
  guildConfigCache.set(guildId, parsed);
  return parsed;
}

/**
 * Give a function when the new value depends on the stored one (counters, lists): it is called with
 * what is in the database, while nobody else can write.
 */
export async function updateGuildConfig(
  guildId: string,
  patch: Partial<GuildConfig> | ((stored: GuildConfig) => Partial<GuildConfig>),
): Promise<GuildConfig> {
  await getOrCreateGuild(guildId);
  // Every setting lives in one JSON column: without the lock, two writes at once would each put back
  // the other's old value (a member playing the counting game could undo /security arm).
  const merged = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Guild" WHERE id = ${guildId} FOR UPDATE`;
    const row = await tx.guild.findUniqueOrThrow({ where: { id: guildId }, select: { config: true } });
    const stored = parseGuildConfig(row.config);
    const next = parseGuildConfig({ ...stored, ...(typeof patch === "function" ? patch(stored) : patch) });
    await tx.guild.update({ where: { id: guildId }, data: { config: next as object } });
    return next;
  });
  guildConfigCache.set(guildId, merged);
  await notifyGuildConfigChanged(guildId);
  return merged;
}

export async function isWhitelisted(
  guildId: string,
  userId: string,
  ownerId: string,
): Promise<{ whitelisted: boolean; level: "OWNER" | "EXTRA_OWNER" | "TRUSTED" | null }> {
  if (userId === ownerId) {
    return { whitelisted: true, level: "OWNER" };
  }
  const entry = await prisma.whitelistEntry.findUnique({
    where: { guildId_userId: { guildId, userId } },
  });
  if (!entry) return { whitelisted: false, level: null };
  return { whitelisted: true, level: entry.level };
}

export async function nextCaseNumber(guildId: string): Promise<number> {
  const last = await prisma.modCase.findFirst({
    where: { guildId },
    orderBy: { caseNumber: "desc" },
    select: { caseNumber: true },
  });
  return (last?.caseNumber ?? 0) + 1;
}

export {
  clearGuildConfigCache,
  invalidateGuildConfigCache,
  onGuildConfigChanged,
} from "./guildConfigCache.js";
export * from "@prisma/client";
