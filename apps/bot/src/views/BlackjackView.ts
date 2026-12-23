import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { customId } from "@sentinel/shared";

export function buildBlackjackRows(sessionId: string, canDouble = true): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customId("bj", "hit", sessionId))
        .setLabel("Hit")
        .setEmoji("➕")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(customId("bj", "stand", sessionId))
        .setLabel("Stand")
        .setEmoji("✋")
        .setStyle(ButtonStyle.Secondary),
      ...(canDouble
        ? [
            new ButtonBuilder()
              .setCustomId(customId("bj", "double", sessionId))
              .setLabel("Double")
              .setEmoji("✖️")
              .setStyle(ButtonStyle.Success),
          ]
        : []),
    ),
  ];
}
