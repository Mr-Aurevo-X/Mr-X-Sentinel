import { defaultGuildConfig } from "@sentinel/shared";
import { describe, expect, it } from "vitest";
import { withoutBotData } from "./bot-data";

describe("withoutBotData", () => {
  const stored = defaultGuildConfig();
  stored.counting = { channelId: "old", nextNumber: 21, lastUserId: "z", highScore: 20 };
  stored.birthday = { channelId: null, entries: { alice: "12-25" } };

  it("changes the channel, not what the bot stored since the page was opened", () => {
    const patch = {
      counting: { channelId: "new", nextNumber: 5, lastUserId: "a", highScore: 4 },
      birthday: { channelId: "cake", entries: {} },
      locale: "en" as const,
    };
    expect(withoutBotData(stored, patch)).toEqual({
      counting: { ...stored.counting, channelId: "new" },
      birthday: { ...stored.birthday, channelId: "cake" },
      locale: "en",
    });
  });

  it("does not touch what the page did not send", () => {
    expect(withoutBotData(stored, { locale: "en" })).toEqual({ locale: "en" });
  });
});
