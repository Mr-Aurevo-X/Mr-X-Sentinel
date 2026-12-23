import { DiscordAPIError, type Channel, type Client } from "discord.js";

/** Discord answered no (deleted, no access): trying again is useless, unlike during an outage. */
export function isRefusedByDiscord(err: unknown): boolean {
  return err instanceof DiscordAPIError && err.status >= 400 && err.status < 500;
}

const GIVE_UP_MS = 24 * 3_600_000;

/** Something due at `dueAt` that could not be delivered is tried again for a day. */
export function isWorthRetrying(err: unknown, dueAt: Date): boolean {
  return !isRefusedByDiscord(err) && Date.now() - dueAt.getTime() < GIVE_UP_MS;
}

/** Null when the channel is gone for good; throws when Discord could not answer. */
export async function fetchChannelIfAny(client: Client, channelId: string): Promise<Channel | null> {
  try {
    return await client.channels.fetch(channelId);
  } catch (err) {
    if (isRefusedByDiscord(err)) return null;
    throw err;
  }
}
