import { AuditLogEvent, type Client, type Guild, type GuildAuditLogsEntry, type Role } from "discord.js";
import { dangerousPermissions, hasDangerousPermissions } from "@sentinel/shared";
import { getGuildConfig, getGuildSetupComplete, isWhitelisted, prisma } from "@sentinel/database";
import { logger } from "../logger.js";
import { runSafely } from "../runSafely.js";
import { createTurns } from "../turns.js";
import { modLogService } from "../services/ModLogService.js";
import { isSecurityArmed, shouldRunPermissionGuard } from "./featureGates.js";

export class PermissionGuardModule {
  private roleTurns = createTurns();

  constructor(private client: Client) {}

  register(): void {
    this.client.on("guildAuditLogEntryCreate", (entry, guild) => {
      if (entry.action !== AuditLogEvent.RoleUpdate && entry.action !== AuditLogEvent.MemberRoleUpdate) {
        return;
      }
      if (entry.executorId && entry.executorId === this.client.user?.id) return;
      runSafely("permission guard", () => this.handle(entry, guild));
    });
  }

  private async handle(entry: GuildAuditLogsEntry, guild: Guild): Promise<void> {
    if (!entry.executorId) return;

    const config = await getGuildConfig(guild.id);
    if (!shouldRunPermissionGuard(config.features)) return;

    const wl = await isWhitelisted(guild.id, entry.executorId, guild.ownerId);
    if (wl.whitelisted) return;

    const setupComplete = await getGuildSetupComplete(guild.id);
    const armed = isSecurityArmed({
      setupComplete,
      monitorOnly: config.antiNuke.monitorOnly,
    });

    if (entry.action === AuditLogEvent.MemberRoleUpdate) {
      await this.handleRolesGiven(entry, guild, armed);
      return;
    }

    for (const change of entry.changes ?? []) {
      if (change.key !== "permissions" || !change.new) continue;
      const added = dangerousPermissions(BigInt(String(change.new)) & ~BigInt(String(change.old ?? 0)));
      if (added === 0n) continue;

      if (armed && entry.targetId && change.old != null) {
        const roleId = entry.targetId;
        await this.roleTurns(roleId, () => this.takeBackPermissions(guild, roleId, added));
      }
      await this.record(guild, entry, armed, { permissions: String(change.new) });
    }
  }

  /** Giving a role is logged as `$add` with the ids of the roles, not as a change of permissions. */
  private async handleRolesGiven(entry: GuildAuditLogsEntry, guild: Guild, armed: boolean): Promise<void> {
    const dangerous: Role[] = [];
    for (const change of entry.changes ?? []) {
      if (change.key !== "$add" || !Array.isArray(change.new)) continue;
      for (const { id } of change.new as { id: string }[]) {
        const role = guild.roles.cache.get(id) ?? (await guild.roles.fetch(id).catch(() => null));
        if (role && hasDangerousPermissions(role.permissions.bitfield)) dangerous.push(role);
      }
    }
    if (dangerous.length === 0) return;

    // Before recording: messages to the log channel queue up behind Discord's rate limit.
    if (armed && entry.targetId) await this.takeBack(guild, entry.targetId, dangerous);
    await this.record(guild, entry, armed, { roles: dangerous.map((role) => role.id) });
  }

  private async takeBack(guild: Guild, memberId: string, roles: Role[]): Promise<void> {
    const top = guild.members.me?.roles.highest.position ?? 0;
    const removable = roles.filter((role) => !role.managed && role.position < top);
    if (removable.length === 0) return;
    const member = await guild.members.fetch(memberId).catch(() => null);
    if (!member) return;
    // One by one: given a list, discord.js writes back every other role it has in cache, which can
    // return a dangerous role taken away a moment before.
    await Promise.all(
      removable.map((role) =>
        member.roles.remove(role.id, "Permission Guard").catch((err: unknown) => {
          logger.warn({ err, guildId: guild.id, roleId: role.id }, "dangerous role not taken back");
        }),
      ),
    );
  }

  private async record(
    guild: Guild,
    entry: GuildAuditLogsEntry,
    armed: boolean,
    details: { permissions: string } | { roles: string[] },
  ): Promise<void> {
    await prisma.securityEvent.create({
      data: {
        guildId: guild.id,
        type: "DANGEROUS_PERMISSIONS",
        actorId: entry.executorId,
        targetId: entry.targetId ?? undefined,
        severity: "HIGH",
        metadata: { ...details, armed },
      },
    });

    const target = entry.action === AuditLogEvent.MemberRoleUpdate ? `<@${entry.targetId}>` : `<@&${entry.targetId}>`;
    await modLogService.logSecurity(this.client, guild.id, {
      title: "Permission Guard",
      description: "Permissions dangereuses accordées",
      severity: "HIGH",
      actorId: entry.executorId,
      fields: [
        { name: "Cible", value: entry.targetId ? target : "Rôle", inline: true },
        ...("roles" in details
          ? [{ name: "Rôle", value: details.roles.map((id) => `<@&${id}>`).join(" ").slice(0, 1024), inline: true }]
          : []),
      ],
    });
  }

  /**
   * Starts from what the role has now, not from the audit entry: the role may have been edited again
   * since, and writing older permissions would give back some that were just taken away.
   */
  private async takeBackPermissions(guild: Guild, roleId: string, added: bigint): Promise<void> {
    const failed = (err: unknown) => {
      logger.warn({ err, guildId: guild.id, roleId }, "dangerous permissions not taken back");
      return null;
    };
    const role = await guild.roles.fetch(roleId, { force: true }).catch(failed);
    const botMember = guild.members.me;
    if (!role || !botMember || role.managed) return;
    if (role.position >= botMember.roles.highest.position) return;
    const current = role.permissions.bitfield;
    if ((current & added) === 0n) return;
    await role.setPermissions(current & ~added, "Permission Guard revert").catch(failed);
  }
}
