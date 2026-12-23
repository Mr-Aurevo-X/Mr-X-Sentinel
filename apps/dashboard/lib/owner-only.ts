import { isDeepStrictEqual } from "node:util";
import type { GuildConfig } from "@sentinel/shared";

/**
 * Settings that decide whether anti-nuke can act and restore. The bot reserves them to the server owner
 * (/security arm, /config feature…): the panel must not be a way around it.
 */
export function changesOwnerOnlySettings(current: GuildConfig, next: GuildConfig): boolean {
  return (
    !isDeepStrictEqual(current.antiNuke, next.antiNuke) ||
    current.features.security !== next.features.security ||
    current.features.snapshots !== next.features.snapshots ||
    current.quarantineRoleId !== next.quarantineRoleId
  );
}
