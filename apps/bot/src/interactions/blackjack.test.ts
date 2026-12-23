import type { ButtonBuilder } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  store: new Map<string, string>(),
  charge: vi.fn(),
  applyBet: vi.fn(),
}));

vi.mock("@sentinel/core", async (original) => {
  const core = await original<typeof import("@sentinel/core")>();
  const redis = {
    get: async (k: string) => m.store.get(k) ?? null,
    set: async (k: string, v: string) => (m.store.has(k) ? null : (m.store.set(k, v), "OK")), // NX
    setex: async (k: string, _ttl: number, v: string) => (m.store.set(k, v), "OK"),
    del: async (k: string) => Number(m.store.delete(k)),
  };
  return {
    ...core,
    getRedis: () => redis,
    economyService: { charge: m.charge },
    funService: Object.assign(new core.FunService(), { applyBet: m.applyBet }),
  };
});

import { standSession, type BlackjackSession } from "../services/BlackjackSession.js";
import { buildBlackjackRows } from "../views/BlackjackView.js";
import { handleBlackjackComponent } from "./hub.js";
import type { ComponentCtx } from "./types.js";

function session(over: Partial<BlackjackSession> = {}): BlackjackSession {
  return {
    id: "s1",
    guildId: "g1",
    userId: "u1",
    bet: 100,
    player: [10, 10],
    dealer: [10, 7],
    doubled: false,
    finished: false,
    ...over,
  };
}

describe("blackjack buttons", () => {
  const editReply = vi.fn();
  const press = (action: string) =>
    handleBlackjackComponent({
      interaction: { user: { id: "u1" }, deferred: true, replied: false, editReply },
      guild: { id: "g1" },
      parsed: { action, extra: "s1" },
    } as unknown as ComponentCtx);
  const deal = (over: Partial<BlackjackSession> = {}) => m.store.set("bj:s1", JSON.stringify(session(over)));
  const hand = () => JSON.parse(m.store.get("bj:s1")!) as BlackjackSession;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    m.store.clear();
    m.applyBet.mockResolvedValue(1000);
  });

  it("pays a hand once when the button is pressed twice", async () => {
    deal();
    await Promise.all([press("stand"), press("stand")]);
    await press("stand"); // reached the bot just after the end of the game
    expect(m.applyBet).toHaveBeenCalledTimes(1);
    expect(m.applyBet).toHaveBeenCalledWith("g1", "u1", 200, undefined, "blackjack", 0);
    expect(editReply).toHaveBeenCalledTimes(1); // the result is not replaced by "Session expirée"
  });

  it("draws one card when Hit is pressed twice, then goes on", async () => {
    deal({ player: [2, 2] });
    await Promise.all([press("hit"), press("hit")]);
    expect(hand().player).toHaveLength(3);
    await press("hit");
    expect(hand().player).toHaveLength(4);
  });

  it("does not double without the money, and the hand can still be played", async () => {
    deal();
    m.charge.mockRejectedValueOnce(new Error("Pas assez d'argent."));
    await expect(press("double")).rejects.toThrow(/Pas assez/);
    expect(hand()).toEqual(session());
    await press("stand");
    expect(m.applyBet).toHaveBeenCalledWith("g1", "u1", 200, undefined, "blackjack", 0);
  });

  it("can be settled again when the payment failed", async () => {
    deal();
    m.applyBet.mockRejectedValueOnce(new Error("database down"));
    await expect(press("stand")).rejects.toThrow("database down");
    await press("stand");
    expect(m.applyBet).toHaveBeenCalledTimes(2);
  });

  it("is lost by a player over 21, whatever the dealer draws", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // the dealer draws a 6: 22 on both sides
    expect(await standSession(session({ player: [10, 6, 6], dealer: [10, 6] }))).toMatchObject({
      win: false,
      push: false,
      payout: -100,
    });
  });

  // Discord refuses the whole message for one bad emoji, once the stake has been taken.
  it("only uses emojis that exist", () => {
    const emoji = new RegExp("^\\p{RGI_Emoji}$", "v");
    const names = buildBlackjackRows("s1").flatMap((row) =>
      row.components.map((b) => (b as ButtonBuilder).toJSON() as { emoji?: { name?: string } }),
    );
    for (const button of names) expect(button.emoji?.name).toMatch(emoji);
  });
});
