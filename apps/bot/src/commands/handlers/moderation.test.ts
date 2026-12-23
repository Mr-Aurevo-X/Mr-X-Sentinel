import { Collection, type ChatInputCommandInteraction } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { handleClear, handleNuke } from "./moderation.js";

function textChannel(id: string, messages: { id: string; author: string }[] = []) {
  return {
    id,
    isTextBased: () => true,
    isDMBased: () => false,
    messages: {
      fetch: vi.fn(async () =>
        new Collection(messages.map((m) => [m.id, { id: m.id, author: { id: m.author } }])),
      ),
    },
    bulkDelete: vi.fn(async (target: number | { id: string }[]) => ({
      size: typeof target === "number" ? target : target.length,
    })),
  };
}

function interactionWith(opts: {
  current: ReturnType<typeof textChannel>;
  amount?: number;
  user?: { id: string; tag: string };
  channel?: { id: string };
  canManage?: boolean;
}) {
  return {
    channel: opts.current,
    channelId: opts.current.id,
    options: {
      getInteger: () => opts.amount ?? 1,
      getUser: () => opts.user ?? null,
      getChannel: () => opts.channel ?? null,
    },
    member: { permissionsIn: () => ({ has: () => opts.canManage ?? true }) },
  } as unknown as ChatInputCommandInteraction;
}

const confirmId = (reply: Awaited<ReturnType<typeof handleNuke>>) =>
  JSON.stringify(reply.components?.map((row) => (row as { toJSON(): unknown }).toJSON()));

describe("/clear", () => {
  const history = [
    { id: "5", author: "spam" },
    { id: "4", author: "alice" },
    { id: "3", author: "spam" },
    { id: "2", author: "bob" },
    { id: "1", author: "spam" },
  ];

  it("only deletes the chosen member's messages, newest first", async () => {
    const channel = textChannel("c1", history);
    await handleClear(
      interactionWith({ current: channel, amount: 2, user: { id: "spam", tag: "spam" } }),
    );
    const target = channel.bulkDelete.mock.calls[0]![0] as { id: string }[];
    expect(target.map((m) => m.id)).toEqual(["5", "3"]);
  });

  it("deletes nothing when the member has no recent message", async () => {
    const channel = textChannel("c1", history);
    await handleClear(
      interactionWith({ current: channel, amount: 2, user: { id: "ghost", tag: "ghost" } }),
    );
    expect(channel.bulkDelete).toHaveBeenCalledWith([], true);
  });

  it("deletes the last messages when no member is given", async () => {
    const channel = textChannel("c1", history);
    await handleClear(interactionWith({ current: channel, amount: 3 }));
    expect(channel.bulkDelete).toHaveBeenCalledWith(3, true);
  });
});

describe("/nuke", () => {
  it("targets the chosen channel and names it", async () => {
    const reply = await handleNuke(
      interactionWith({ current: textChannel("general"), channel: { id: "spamch" } }),
    );
    expect(confirmId(reply)).toContain("nuke:spamch");
    expect(confirmId(reply)).not.toContain("general");
    expect(JSON.stringify(reply.embeds)).toContain("<#spamch>");
  });

  it("targets the current channel by default", async () => {
    const reply = await handleNuke(interactionWith({ current: textChannel("general") }));
    expect(confirmId(reply)).toContain("nuke:general");
  });

  it("refuses another channel the moderator cannot manage", async () => {
    await expect(
      handleNuke(
        interactionWith({
          current: textChannel("general"),
          channel: { id: "staff" },
          canManage: false,
        }),
      ),
    ).rejects.toThrow(/Permission refusée/);
  });
});
