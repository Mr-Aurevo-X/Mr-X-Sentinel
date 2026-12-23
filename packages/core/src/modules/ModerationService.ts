import type { Guild, GuildMember, User } from "discord.js";
import { EmbedBuilder } from "discord.js";
import { prisma, nextCaseNumber } from "@sentinel/database";
import type { AuditActionType, ModCaseType } from "@sentinel/shared";
import { modLogService } from "../services/ModLogService.js";
import { recordCase } from "../services/StatsIngest.js";
import type { Client } from "discord.js";
import { runSafely } from "../runSafely.js";
import { AntiNukeModule } from "./AntiNukeModule.js";

export class ModerationService {
  constructor(
    private client: Client,
    private antiNuke = new AntiNukeModule(client),
  ) {}

  /** Once Discord has accepted the action, so that a refused one is not held against the moderator. */
  private report(guild: Guild, moderator: User, action: AuditActionType, targetId: string): void {
    runSafely("anti-nuke command check", () =>
      this.antiNuke.handleBotCommand(guild, moderator.id, action, targetId),
    );
  }

  private async notifyTarget(target: User, title: string, description: string): Promise<void> {
    try {
      const dm = await target.createDM();
      await dm.send({
        embeds: [
          new EmbedBuilder()
            .setTitle(title)
            .setDescription(description)
            .setColor(0xed4245)
            .setTimestamp(),
        ],
      });
    } catch {
      // DMs fermés
    }
  }

  async createCase(
    guildId: string,
    type: ModCaseType,
    target: User,
    moderator: User,
    reason: string,
    options?: { durationMs?: number; proof?: string },
  ) {
    const caseNumber = await nextCaseNumber(guildId);
    const modCase = await prisma.modCase.create({
      data: {
        guildId,
        caseNumber,
        type,
        targetId: target.id,
        moderatorId: moderator.id,
        reason,
        proof: options?.proof,
        durationMs: options?.durationMs,
      },
    });
    recordCase(guildId);

    const embed = new EmbedBuilder()
      .setTitle(`Case #${caseNumber} — ${type}`)
      .addFields(
        { name: "Membre", value: `${target.tag} (${target.id})`, inline: true },
        { name: "Modérateur", value: `${moderator.tag}`, inline: true },
        { name: "Raison", value: reason },
      )
      .setTimestamp();

    await modLogService.logModAction(this.client, guildId, embed);
    return modCase;
  }

  async warn(member: GuildMember, moderator: User, reason: string) {
    void this.notifyTarget(
      member.user,
      "Avertissement",
      `Serveur **${member.guild.name}**\nRaison : ${reason}`,
    );
    await this.createCase(member.guild.id, "WARN", member.user, moderator, reason);
    await prisma.guildMemberRecord.upsert({
      where: { guildId_userId: { guildId: member.guild.id, userId: member.id } },
      create: { guildId: member.guild.id, userId: member.id, warnCount: 1 },
      update: { warnCount: { increment: 1 } },
    });
  }

  async mute(member: GuildMember, moderator: User, reason: string, durationMs: number) {
    void this.notifyTarget(
      member.user,
      "Mute",
      `Tu as été mute sur **${member.guild.name}**.\nRaison : ${reason}`,
    );
    await member.timeout(durationMs, reason);
    await this.createCase(member.guild.id, "MUTE", member.user, moderator, reason, {
      durationMs,
    });
  }

  async kick(member: GuildMember, moderator: User, reason: string) {
    void this.notifyTarget(
      member.user,
      "Expulsion",
      `Tu as été expulsé de **${member.guild.name}**.\nRaison : ${reason}`,
    );
    await this.createCase(member.guild.id, "KICK", member.user, moderator, reason);
    await member.kick(reason);
    this.report(member.guild, moderator, "KICK", member.id);
  }

  async ban(guildId: string, userId: string, moderator: User, reason: string, deleteDays = 1) {
    const guild = await this.client.guilds.fetch(guildId);
    const user = await this.client.users.fetch(userId);
    void this.notifyTarget(user, "Bannissement", `Tu as été banni.\nRaison : ${reason}`);
    await guild.members.ban(userId, { reason, deleteMessageSeconds: deleteDays * 86400 });
    this.report(guild, moderator, "BAN", userId);
    await this.createCase(guildId, "BAN", user, moderator, reason);
  }

  reportChannelNuke(guild: Guild, channelId: string, moderator: User): void {
    this.report(guild, moderator, "CHANNEL_DELETE", channelId);
  }

  async softban(member: GuildMember, moderator: User, reason: string, deleteDays = 1) {
    void this.notifyTarget(
      member.user,
      "Softban",
      `Sanction sur **${member.guild.name}** (messages purgés).\nRaison : ${reason}`,
    );
    await this.createCase(member.guild.id, "SOFTBAN", member.user, moderator, reason);
    await member.ban({ reason, deleteMessageSeconds: deleteDays * 86400 });
    this.report(member.guild, moderator, "BAN", member.id);
    await member.guild.members.unban(member.id, "Softban — unban auto");
  }
}
