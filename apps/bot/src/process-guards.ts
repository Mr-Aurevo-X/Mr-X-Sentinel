import { logger } from "@sentinel/core";

/**
 * Last resort: Node ends the process on an unhandled rejection, which would take every server of the
 * shard offline for one failed Discord or database call. A failed login still exits.
 */
export function installProcessGuards(): void {
  process.on("unhandledRejection", (err) => {
    logger.error({ err }, "unhandled rejection");
  });
}
