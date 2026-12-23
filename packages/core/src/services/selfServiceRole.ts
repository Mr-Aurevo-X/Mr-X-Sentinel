import { PermissionFlagsBits, type Guild } from "discord.js";
import { logger } from "../logger.js";

/**
 * Permissions that make their holder staff. Not MentionEveryone: Discord gives it to every new role,
 * and refusing those would stop verification and auto-roles that already work.
 */
const STAFF_PERMISSIONS =
  PermissionFlagsBits.Administrator |
  PermissionFlagsBits.ManageGuild |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.ManageThreads |
  PermissionFlagsBits.ManageNicknames |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.ManageGuildExpressions |
  PermissionFlagsBits.ManageEvents |
  PermissionFlagsBits.KickMembers |
  PermissionFlagsBits.BanMembers |
  PermissionFlagsBits.ModerateMembers |
  PermissionFlagsBits.MuteMembers |
  PermissionFlagsBits.DeafenMembers |
  PermissionFlagsBits.MoveMembers |
  PermissionFlagsBits.ViewAuditLog;

/**
 * Roles the bot hands out on request (shop, reaction roles, verification, auto-role) are added with
 * the bot's own rights. Without this check, anyone able to configure them could promote themselves.
 * Returns the reason the role must not be given, or null when it is fine.
 */
export function selfServiceRoleProblem(guild: Guild, roleId: string): string | null {
  const role = roleId === guild.id ? undefined : guild.roles.cache.get(roleId);
  if (!role) return "Rôle introuvable.";
  if (role.managed) return `Le rôle **${role.name}** est géré par une intégration.`;
  // New roles copy @everyone, so only what the role adds to it counts.
  const added = role.permissions.bitfield & ~guild.roles.everyone.permissions.bitfield;
  if (added & STAFF_PERMISSIONS) {
    return `Le rôle **${role.name}** a des permissions sensibles : il ne peut pas être distribué automatiquement.`;
  }
  return null;
}

/** For commands and purchases: the reason reaches the user. */
export function assertSelfServiceRole(guild: Guild, roleId: string): void {
  const problem = selfServiceRoleProblem(guild, roleId);
  if (problem) throw new Error(problem);
}

/** For events, where nobody is waiting for an answer: the reason goes to the log. */
export function canGiveSelfServiceRole(guild: Guild, roleId: string): boolean {
  const problem = selfServiceRoleProblem(guild, roleId);
  if (problem) logger.warn({ guildId: guild.id, roleId, problem }, "automatic role skipped");
  return !problem;
}
