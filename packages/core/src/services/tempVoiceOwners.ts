import { REDIS_KEYS } from "@sentinel/shared";
import { getRedis } from "../redis.js";

// Channel ids are never reused, so nothing has to clear the entry when the channel goes away. It must
// outlive the channel: the audit log entry of a deletion arrives after the channel is gone, and a
// channel still occupied when the bot restarts is no longer cleaned up and can stay for months.
const TTL_SEC = 365 * 24 * 3600;

export async function rememberTempVoice(channelId: string, ownerId: string): Promise<void> {
  await getRedis().set(REDIS_KEYS.tempVoiceOwner(channelId), ownerId, "EX", TTL_SEC);
}

export async function isTempVoice(channelId: string): Promise<boolean> {
  return (await getRedis().exists(REDIS_KEYS.tempVoiceOwner(channelId))) === 1;
}

export async function isTempVoiceOwner(channelId: string, userId: string): Promise<boolean> {
  return (await getRedis().get(REDIS_KEYS.tempVoiceOwner(channelId))) === userId;
}
