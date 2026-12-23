import { prisma } from "@sentinel/database";
import type { Client, TextChannel } from "discord.js";
import { COLORS } from "@sentinel/shared";
import { logger } from "../../logger.js";
import { fetchChannelIfAny, isWorthRetrying } from "../../services/discordErrors.js";

export class GiveawayService {
  async create(channel: TextChannel, creatorId: string, prize: string, durationHours: number, winners = 1) {
    const endsAt = new Date(Date.now() + durationHours * 3_600_000);
    const row = await prisma.giveaway.create({
      data: {
        guildId: channel.guild.id,
        channelId: channel.id,
        prize,
        winners,
        endsAt,
        creatorId,
      },
    });
    const msg = await channel.send({
      embeds: [
        {
          color: COLORS.economy,
          title: "🎉 Giveaway",
          description: `**Prix :** ${prize}\n**Gagnants :** ${winners}\n**Fin :** <t:${Math.floor(endsAt.getTime() / 1000)}:R>\n\nClique sur 🎉 pour participer !`,
          footer: { text: "Mr-X Sentinel" },
          timestamp: new Date().toISOString(),
        },
      ],
    });
    await msg.react("🎉").catch(() => undefined);
    await prisma.giveaway.update({ where: { id: row.id }, data: { messageId: msg.id } });
    return row;
  }

  async enter(giveawayId: string, userId: string) {
    const g = await prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!g || g.ended || g.endsAt.getTime() < Date.now()) return false;
    // Added by the database itself: writing back the list read above would drop whoever entered meanwhile.
    await prisma.$executeRaw`
      UPDATE "Giveaway" SET entries = entries || to_jsonb(${userId}::text)
      WHERE id = ${giveawayId} AND NOT entries @> to_jsonb(${userId}::text)`;
    return true;
  }

  async end(client: Client, giveawayId: string) {
    const g = await prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!g || g.ended) return null;
    const ch = await fetchChannelIfAny(client, g.channelId);
    const entries = [...new Set((g.entries as string[]) ?? [])];
    // Already drawn when an earlier announcement did not get through.
    const winnerIds = [...((g.winnerIds as string[]) ?? [])];
    const drawn = winnerIds.length > 0;
    while (!drawn && entries.length > 0 && winnerIds.length < Math.max(1, g.winners)) {
      winnerIds.push(...entries.splice(Math.floor(Math.random() * entries.length), 1));
    }
    const { count } = await prisma.giveaway.updateMany({
      where: { id: giveawayId, ended: false },
      data: { ended: true, winnerIds },
    });
    if (count === 0) return null; // already drawn by someone else
    if (ch?.isTextBased() && "send" in ch && g.messageId) {
      const winnersText = winnerIds.length ? winnerIds.map((id) => `<@${id}>`).join(", ") : "Aucun participant";
      await ch
        .send({
          embeds: [
            {
              color: COLORS.success,
              title: "🎉 Giveaway terminé",
              description: `**Prix :** ${g.prize}\n**Gagnant(s) :** ${winnersText}`,
              footer: { text: "Mr-X Sentinel" },
            },
          ],
        })
        .catch(async (err: unknown) => {
          if (!isWorthRetrying(err, g.endsAt)) return;
          // Due now when it was ended early: tried again within a minute, and closed to newcomers.
          const endsAt = new Date(Math.min(g.endsAt.getTime(), Date.now()));
          await prisma.giveaway.update({ where: { id: giveawayId }, data: { ended: false, endsAt } });
          throw err;
        });
    }
    return winnerIds;
  }

  async tick(client: Client) {
    const due = await prisma.giveaway.findMany({
      // Each shard only sees its own servers.
      where: { ended: false, endsAt: { lte: new Date() }, guildId: { in: [...client.guilds.cache.keys()] } },
      take: 10,
    });
    for (const g of due) {
      await this.end(client, g.id).catch((err) => logger.warn({ err, giveawayId: g.id }, "giveaway not ended, retrying"));
    }
  }

  async listActive(guildId: string) {
    return prisma.giveaway.findMany({ where: { guildId, ended: false }, orderBy: { endsAt: "asc" } });
  }
}

export const giveawayService = new GiveawayService();
