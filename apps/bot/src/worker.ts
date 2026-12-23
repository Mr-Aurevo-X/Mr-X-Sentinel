import "./load-env.js";
import { Client, GatewayIntentBits } from "discord.js";
import {
  startLockdownWorker,
  startRestoreWorker,
  startSnapshotCaptureWorker,
  scheduleAutoSnapshotTick,
  getRedis,
  logger,
} from "@sentinel/core";
import { config, validateConfig } from "./config.js";
import { installProcessGuards } from "./process-guards.js";

installProcessGuards();
validateConfig();

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});
client.on("error", (err) => logger.error({ err }, "discord client error"));

await client.login(config.token);

// Waits until Redis answers: BullMQ workers never start if their first connection is refused.
await getRedis().ping();

const restoreWorker = startRestoreWorker(() => client);
const lockdownWorker = startLockdownWorker(() => client);
const captureWorker = startSnapshotCaptureWorker(() => client);
await scheduleAutoSnapshotTick().catch((err: unknown) => {
  console.warn("[Worker] Auto snapshot scheduler failed", err);
});
console.log("[Worker] Restore, lockdown, and snapshot capture workers started");

process.on("SIGINT", async () => {
  await restoreWorker.close();
  await lockdownWorker.close();
  await captureWorker.close();
  client.destroy();
  process.exit(0);
});
