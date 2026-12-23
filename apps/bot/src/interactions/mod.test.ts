import { describe, expect, it, vi } from "vitest";
import { handleModComponent } from "./mod.js";
import type { ComponentCtx } from "./types.js";

describe("/nuke confirmation", () => {
  function confirm(deletion: () => Promise<unknown>) {
    const clone = { id: "new", setPosition: vi.fn(), send: vi.fn() };
    const channel = {
      isTextBased: () => true,
      isDMBased: () => false,
      position: 3,
      clone: vi.fn().mockResolvedValue(clone),
      delete: vi.fn(deletion),
    };
    const guild = { id: "g1", channels: { cache: new Map([["old", channel]]) } };
    const user = { id: "mod" };
    const moderation = { reportChannelNuke: vi.fn() };
    const run = handleModComponent({
      interaction: { user, channelId: "elsewhere", deferred: true, replied: false, editReply: vi.fn() },
      moderation,
      guild,
      parsed: { action: "confirm", extra: "nuke:old" },
    } as unknown as ComponentCtx);
    return { run, guild, user, moderation };
  }

  it("names the moderator to the anti-nuke, since Discord only names the bot", async () => {
    const { run, guild, user, moderation } = confirm(async () => undefined);
    await run;
    expect(moderation.reportChannelNuke).toHaveBeenCalledWith(guild, "old", user);
  });

  it("reports nothing when the channel could not be deleted", async () => {
    const { run, moderation } = confirm(async () => Promise.reject(new Error("Missing Permissions")));
    await expect(run).rejects.toThrow("Missing Permissions");
    expect(moderation.reportChannelNuke).not.toHaveBeenCalled();
  });
});
