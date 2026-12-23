import { formatMoney } from "@sentinel/shared";
import { prisma } from "@sentinel/database";
import type { Client, GuildMember } from "discord.js";
import { logger } from "../../logger.js";
import { economyService } from "./EconomyService.js";
import { logService } from "../../services/LogService.js";
import { assertSelfServiceRole } from "../../services/selfServiceRole.js";

export class ShopService {
  async list(guildId: string) {
    return prisma.shopItem.findMany({ where: { guildId }, orderBy: { price: "asc" } });
  }

  async add(guildId: string, name: string, price: number, roleId?: string) {
    return prisma.shopItem.create({ data: { guildId, name, price, roleId: roleId ?? null } });
  }

  async remove(guildId: string, itemId: string) {
    const item = await prisma.shopItem.findFirst({ where: { id: itemId, guildId } });
    if (!item) throw new Error("Article introuvable.");
    await prisma.shopItem.delete({ where: { id: item.id } });
  }

  async buy(member: GuildMember, itemId: string, client: Client) {
    const item = await prisma.shopItem.findFirst({
      where: { id: itemId, guildId: member.guild.id },
    });
    if (!item) throw new Error("Article introuvable.");
    if (item.roleId) {
      assertSelfServiceRole(member.guild, item.roleId);
      if (member.roles.cache.has(item.roleId)) throw new Error("Tu as déjà ce rôle.");
    }
    await economyService.charge(member.guild.id, member.id, item.price);
    if (item.roleId) {
      try {
        await member.roles.add(item.roleId, "Achat boutique Mr-X Sentinel");
      } catch (err) {
        logger.warn({ err, guildId: member.guild.id, roleId: item.roleId }, "shop role not given, refunding");
        await economyService.refund(member.guild.id, member.id, item.price);
        throw new Error("Le bot n'a pas pu te donner le rôle : tu as été remboursé. Préviens un administrateur.");
      }
    }
    await logService.log(client, member.guild.id, "economy", {
      title: "Achat boutique",
      description: `<@${member.id}> a acheté **${item.name}** (${formatMoney(item.price)})`,
      actorId: member.id,
    });
    return item;
  }
}

export const shopService = new ShopService();
