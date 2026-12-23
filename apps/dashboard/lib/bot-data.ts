import type { GuildConfig } from "@sentinel/shared";

/**
 * The counter and the birthdays are written by the bot, and sent back by the panel as they were when
 * the page was opened: only the channel comes from the panel.
 */
export function withoutBotData(stored: GuildConfig, patch: Partial<GuildConfig>): Partial<GuildConfig> {
  const kept = { ...patch };
  if (patch.counting) kept.counting = { ...stored.counting, channelId: patch.counting.channelId };
  if (patch.birthday) kept.birthday = { ...stored.birthday, channelId: patch.birthday.channelId };
  return kept;
}
