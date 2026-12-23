import { logger } from "./logger.js";

/** Fire-and-forget with a log: a rejection nobody catches would terminate the process. */
export function runSafely(label: string, task: () => Promise<unknown>): void {
  void task().catch((err: unknown) => logger.error({ err }, `${label} failed`));
}
