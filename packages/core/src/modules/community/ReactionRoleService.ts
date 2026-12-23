import { prisma } from "@sentinel/database";
import { canGiveSelfServiceRole } from "../../services/selfServiceRole.js";
import type { Client, MessageReaction, PartialMessageReaction, User, PartialUser } from "discord.js";

/** Stored as typed, <:name:id> or <a:name:id>: only the id stays the same when the emoji is renamed. */
function sameEmoji(emoji: string) {
  const id = /:(\d+)>$/.exec(emoji)?.[1];
  return id ? { endsWith: `:${id}>` } : emoji;
}

export class ReactionRoleService {
  async add(guildId: string, channelId: string, messageId: string, emoji: string, roleId: string) {
    const taken = await prisma.reactionRole.findFirst({ where: { guildId, messageId, emoji: sameEmoji(emoji) } });
    if (taken) throw new Error("Cet emoji donne déjà un rôle sur ce message : retire-le d’abord.");
    return prisma.reactionRole.create({
      data: { guildId, channelId, messageId, emoji, roleId },
    });
  }

  async remove(guildId: string, messageId: string, emoji: string) {
    await prisma.reactionRole.deleteMany({ where: { guildId, messageId, emoji: sameEmoji(emoji) } });
  }

  async list(guildId: string) {
    return prisma.reactionRole.findMany({ where: { guildId }, orderBy: { createdAt: "desc" } });
  }

  async handleReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
    add: boolean,
    _client: Client,
  ) {
    if (user.bot || !reaction.message.guild) return;
    const messageId = reaction.message.id;
    const row = await prisma.reactionRole.findFirst({
      where: { guildId: reaction.message.guild.id, messageId, emoji: sameEmoji(reaction.emoji.toString()) },
    });
    if (!row) return;
    if (add && !canGiveSelfServiceRole(reaction.message.guild, row.roleId)) return;
    const member = await reaction.message.guild.members.fetch(user.id).catch(() => null);
    if (!member) return;
    if (add) await member.roles.add(row.roleId, "Reaction role").catch(() => undefined);
    else await member.roles.remove(row.roleId, "Reaction role removed").catch(() => undefined);
  }
}

export const reactionRoleService = new ReactionRoleService();
