import type { Client, GuildMember } from "discord.js";
import { DEFAULT_ANTI_RAID, REDIS_KEYS } from "@sentinel/shared";
import { getGuildConfig, getGuildSetupComplete, prisma } from "@sentinel/database";
import { incrementWindow } from "../redis.js";
import { runSafely } from "../runSafely.js";
import { lockdownService } from "../services/LockdownService.js";
import { modLogService } from "../services/ModLogService.js";
import { quarantineService } from "../services/QuarantineService.js";
import { canGiveSelfServiceRole } from "../services/selfServiceRole.js";
import { isSecurityArmed, shouldRunAntiRaid } from "./featureGates.js";

export class AntiRaidModule {
  constructor(private client: Client) {}

  register(): void {
    this.client.on("guildMemberAdd", (member) => {
      runSafely("anti-raid", () => this.handleJoin(member));
    });
  }

  private async handleJoin(member: GuildMember): Promise<void> {
    const config = await getGuildConfig(member.guild.id);
    const antiRaid = { ...DEFAULT_ANTI_RAID, ...config.antiRaid };
    if (!shouldRunAntiRaid(config.features, antiRaid.enabled)) return;

    const joinCount = await incrementWindow(
      REDIS_KEYS.joinWindow(member.guild.id),
      antiRaid.joinWindowSec,
    );

    let suspicious = false;
    const reasons: string[] = [];

    const accountAgeMs = Date.now() - member.user.createdTimestamp;
    const minAgeMs = antiRaid.minAccountAgeDays * 86400000;
    if (accountAgeMs < minAgeMs) {
      suspicious = true;
      reasons.push("Compte trop récent");
    }

    if (antiRaid.requireAvatar && !member.user.avatar) {
      suspicious = true;
      reasons.push("Pas d'avatar");
    }

    const nameLower = member.user.username.toLowerCase();
    for (const pattern of antiRaid.suspiciousNamePatterns) {
      if (nameLower.includes(pattern.toLowerCase())) {
        suspicious = true;
        reasons.push(`Nom suspect: ${pattern}`);
        break;
      }
    }

    if (config.verification.enabled && config.verification.unverifiedRoleId) {
      const roleId = config.verification.unverifiedRoleId;
      if (canGiveSelfServiceRole(member.guild, roleId)) {
        await member.roles.add(roleId).catch(() => undefined);
      }
    }

    const setupComplete = await getGuildSetupComplete(member.guild.id);
    const armed = isSecurityArmed({
      setupComplete,
      monitorOnly: config.antiNuke.monitorOnly,
    });

    if (joinCount >= antiRaid.joinLimit) {
      await prisma.securityEvent.create({
        data: {
          guildId: member.guild.id,
          type: "RAID_JOIN",
          severity: "CRITICAL",
          metadata: { joinCount, limit: antiRaid.joinLimit },
        },
      });

      await modLogService.logSecurity(this.client, member.guild.id, {
        title: "Raid détecté",
        description: `${joinCount} joins en ${antiRaid.joinWindowSec}s`,
        severity: "CRITICAL",
      });

      if (armed && antiRaid.autoLockdown) {
        await lockdownService.activate(member.guild, "Join raid detected");
      }
    }

    if (suspicious && joinCount >= Math.ceil(antiRaid.joinLimit / 2)) {
      if (armed) {
        await quarantineService.quarantine(member, 1);
      }
      await prisma.securityEvent.create({
        data: {
          guildId: member.guild.id,
          type: "SUSPICIOUS_JOIN",
          actorId: member.id,
          severity: "HIGH",
          metadata: { reasons },
        },
      });
    }
  }
}
