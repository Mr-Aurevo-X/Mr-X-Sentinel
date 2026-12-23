import type { GuildConfig } from "@sentinel/shared";
import type { AuditActionType, ThreatDecision, SecuritySeverity } from "@sentinel/shared";
import { DEFAULT_ANTI_NUKE } from "@sentinel/shared";
import { addThreatScore, getRedis, incrementWindow } from "../redis.js";

export interface ThreatContext {
  guildId: string;
  actorId: string | null;
  action: AuditActionType;
  isWhitelisted: boolean;
  config: GuildConfig;
}

const ACTION_SCORES: Record<string, number> = {
  CHANNEL_DELETE: 50,
  ROLE_DELETE: 50,
  GUILD_UPDATE: 40,
  WEBHOOK_CREATE: 35,
  BOT_ADD: 45,
  BAN: 30,
  KICK: 20,
  CHANNEL_CREATE: 15,
  ROLE_CREATE: 15,
  ROLE_UPDATE: 20,
  CHANNEL_UPDATE: 10,
  MEMBER_ROLE_UPDATE: 25,
  EMOJI_DELETE: 15,
};

/** `/nuke` recreates the channel it deletes: running it is normal, chaining it is not. */
const NUKE_COMMAND_LIMIT = { count: 3, windowSec: 60 };

/** A frozen Redis answers everything at once when it wakes up: bans minutes apart would look like a burst. */
const LATE_ANSWER_MS = 3_000;

export class ThreatEngine {
  evaluate(ctx: ThreatContext): ThreatDecision {
    if (ctx.isWhitelisted) {
      return { actions: ["LOG"], severity: "LOW", reason: "Whitelisted actor", shouldRollback: false };
    }

    const antiNuke = { ...DEFAULT_ANTI_NUKE, ...ctx.config.antiNuke };
    if (!antiNuke.enabled) {
      return { actions: ["LOG"], severity: "LOW", reason: "Anti-nuke disabled", shouldRollback: false };
    }

    const instant = antiNuke.instantActions as readonly string[];
    if (instant.includes(ctx.action)) {
      return this.criticalDecision(ctx.action, "Instant protection triggered");
    }

    return { actions: ["LOG"], severity: "LOW", reason: "Below threshold", shouldRollback: false };
  }

  async evaluateWithThreshold(
    ctx: ThreatContext,
    thresholdKey: string,
  ): Promise<ThreatDecision> {
    const base = this.evaluate(ctx);
    if (ctx.isWhitelisted || base.severity === "CRITICAL") return base;

    const antiNuke = { ...DEFAULT_ANTI_NUKE, ...ctx.config.antiNuke };
    const threshold = antiNuke.thresholds[thresholdKey as keyof typeof antiNuke.thresholds];
    if (!threshold) return base;
    return this.countAgainst(ctx, thresholdKey, threshold);
  }

  /**
   * A command run through the bot. One is ordinary moderation, so instantActions do not apply; the
   * counters are shared with what the same person does by hand. Each target counts once: Discord
   * accepts a second ban of the same person, for instance when the button is pressed twice.
   */
  async evaluateBotCommand(ctx: ThreatContext, targetId: string): Promise<ThreatDecision> {
    const antiNuke = { ...DEFAULT_ANTI_NUKE, ...ctx.config.antiNuke };
    const isNuke = ctx.action === "CHANNEL_DELETE";
    const threshold = isNuke
      ? NUKE_COMMAND_LIMIT
      : antiNuke.thresholds[ctx.action as keyof typeof antiNuke.thresholds];
    if (ctx.isWhitelisted || !antiNuke.enabled) return this.evaluate(ctx);
    const notCounted = (reason: string): ThreatDecision => ({
      actions: ["LOG"],
      severity: "LOW",
      reason,
      shouldRollback: false,
    });
    if (!threshold) return notCounted("Below threshold");

    const askedAt = Date.now();
    const targetKey = `mrx:nuke:${ctx.guildId}:${ctx.actorId}:${ctx.action}:${targetId}`;
    const isNew = await getRedis().set(targetKey, "1", "EX", threshold.windowSec, "NX");
    if (!isNew) return notCounted("Target already counted");

    const decision = await this.countAgainst(ctx, ctx.action, threshold);
    if (Date.now() - askedAt > LATE_ANSWER_MS) return notCounted("Redis answered too late");
    // The channels already have their copy: a rollback would bring the old ones back next to it.
    return {
      ...decision,
      actions: decision.actions.filter((action) => action !== "ROLLBACK"),
      shouldRollback: false,
    };
  }

  private async countAgainst(
    ctx: ThreatContext,
    thresholdKey: string,
    threshold: { count: number; windowSec: number },
  ): Promise<ThreatDecision> {
    const key = `mrx:nuke:${ctx.guildId}:${ctx.actorId}:${thresholdKey}`;
    const count = await incrementWindow(key, threshold.windowSec);

    if (count >= threshold.count) {
      return this.criticalDecision(
        ctx.action,
        `Threshold exceeded: ${count}/${threshold.count} in ${threshold.windowSec}s`,
      );
    }

    return {
      actions: ["LOG"],
      severity: "MEDIUM",
      reason: `Action tracked (${count}/${threshold.count})`,
      shouldRollback: false,
    };
  }

  async recordThreat(guildId: string, userId: string, action: AuditActionType): Promise<number> {
    const delta = ACTION_SCORES[action] ?? 10;
    return addThreatScore(guildId, userId, delta);
  }

  private criticalDecision(action: AuditActionType, reason: string): ThreatDecision {
    const severity: SecuritySeverity = "CRITICAL";
    const shouldRollback = ["CHANNEL_DELETE", "ROLE_DELETE", "GUILD_UPDATE", "EMOJI_DELETE"].includes(
      action,
    );

    return {
      actions: shouldRollback
        ? ["QUARANTINE", "BAN", "ROLLBACK", "LOCKDOWN", "LOG"]
        : ["QUARANTINE", "BAN", "LOCKDOWN", "LOG"],
      severity,
      reason,
      shouldRollback,
    };
  }
}

export const threatEngine = new ThreatEngine();
