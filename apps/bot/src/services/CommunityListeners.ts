import {
  ChannelType,
  Events,
  PermissionFlagsBits,
  type Client,
  type Message,
  type MessageReaction,
  type TextChannel,
  type VoiceBasedChannel,
  type VoiceState,
} from "discord.js";
import { createTurns, isTempVoice, isWorthRetrying, rememberTempVoice, runSafely } from "@sentinel/core";
import { getGuildConfig, updateGuildConfig, prisma } from "@sentinel/database";
import { buildSimpleEmbed } from "../ui/embeds.js";

export function registerCommunityListeners(client: Client): void {
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || !message.guild) return;
    const content = message.content.trim();
    const isNumber = /^\d+$/.test(content);
    // First and without waiting: this is where a number takes its turn in the counting game.
    const counted = isNumber ? handleCounting(message, Number(content)) : undefined;
    await Promise.all([counted, handleSpamRelay(message).then(() => handleAfkMentions(message))]);
    if (!isNumber && (await isCountingChannel(message))) await message.delete().catch(() => undefined);
  });

  client.on(Events.MessageReactionAdd, async (reaction, user) => {
    if (user.bot) return;
    if (reaction.partial) await reaction.fetch().catch(() => undefined);
    await handleStarboard(reaction as MessageReaction, client);
  });

  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    await handleTempVoice(oldState, newState);
  });

  client.once(Events.ClientReady, (ready) => {
    runSafely("temp voice cleanup", () => removeEmptyTempVoices(ready));
  });

  setInterval(() => {
    runSafely("reminders", () => tickReminders(client));
    runSafely("birthdays", () => tickBirthdays(client));
  }, 30_000);
}

export async function updateMemberCounter(
  client: Client,
  guildId: string,
  memberCount: number,
): Promise<void> {
  const cfg = await getGuildConfig(guildId);
  const channelId = cfg.channels.counterChannelId;
  if (!channelId) return;
  const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
  if (!guild) return;
  const ch = await guild.channels.fetch(channelId).catch(() => null);
  if (!ch || (ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildText)) return;
  const name = cfg.channels.counterTemplate.replace("{count}", String(memberCount)).slice(0, 100);
  await ch.setName(name).catch(() => undefined);
}

async function handleSpamRelay(message: Message): Promise<void> {
  const cfg = await getGuildConfig(message.guild!.id);
  const targetId = cfg.channels.spamChannelId;
  if (!targetId || message.channelId === targetId) return;
  const target = message.guild!.channels.cache.get(targetId);
  if (!target?.isTextBased() || target.isDMBased()) return;
  const preview = message.content?.slice(0, 1800) || "(pièce jointe / embed)";
  await target
    .send({
      embeds: [
        buildSimpleEmbed(
          "Relay spam",
          `**${message.author.tag}** dans <#${message.channelId}>\n${preview}`,
        ),
      ],
    })
    .catch(() => undefined);
}

async function handleAfkMentions(message: Message): Promise<void> {
  if (!message.mentions.users.size) return;
  for (const user of message.mentions.users.values()) {
    if (user.bot) continue;
    const afk = await prisma.afkStatus.findUnique({
      where: { guildId_userId: { guildId: message.guild!.id, userId: user.id } },
    });
    if (!afk) continue;
    await message
      .reply({
        content: `<@${user.id}> est AFK : **${afk.reason}**`,
        allowedMentions: { users: [user.id] },
      })
      .catch(() => undefined);
  }
  const authorAfk = await prisma.afkStatus.findUnique({
    where: { guildId_userId: { guildId: message.guild!.id, userId: message.author.id } },
  });
  if (authorAfk) {
    await prisma.afkStatus.deleteMany({
      where: { guildId: message.guild!.id, userId: message.author.id },
    });
  }
}

const countingTurn = createTurns();

async function isCountingChannel(message: Message): Promise<boolean> {
  return (await getGuildConfig(message.guild!.id)).counting.channelId === message.channelId;
}

async function handleCounting(message: Message, n: number): Promise<void> {
  const judged = await countingTurn(message.channelId, async () =>
    (await isCountingChannel(message)) ? judgeNumber(message, n) : null,
  );
  if (!judged) return;
  await message.react(judged.right ? "✅" : "❌").catch(() => undefined);
  if (!judged.right && message.channel.isTextBased() && !message.channel.isDMBased()) {
    await message.channel
      .send(`Compteur cassé par <@${message.author.id}> ! Record : **${judged.highScore}**. Recommencez à **1**.`)
      .catch(() => undefined);
  }
}

async function judgeNumber(message: Message, n: number): Promise<{ right: boolean; highScore: number }> {
  const authorId = message.author.id;
  let right = false;
  // Judged on the stored number: the next one may be sent before Discord has shown our reaction.
  const { counting } = await updateGuildConfig(message.guild!.id, ({ counting: stored }) => {
    right = authorId !== stored.lastUserId && n === stored.nextNumber;
    return {
      counting: {
        ...stored,
        nextNumber: right ? n + 1 : 1,
        lastUserId: right ? authorId : null,
        highScore: Math.max(stored.highScore, right ? n : stored.nextNumber - 1),
      },
    };
  });
  return { right, highScore: counting.highScore };
}

async function handleTempVoice(oldState: VoiceState, newState: VoiceState): Promise<void> {
  const guild = newState.guild ?? oldState.guild;
  if (!guild) return;
  const cfg = await getGuildConfig(guild.id);
  const hubId = cfg.tempVoice.hubChannelId;

  // Create temp VC when joining hub
  if (hubId && newState.channelId === hubId && newState.member && !newState.member.user.bot) {
    const parent = newState.channel?.parentId ?? undefined;
    const created = await guild.channels
      .create({
        name: `🔊 ${newState.member.displayName}`.slice(0, 100),
        type: ChannelType.GuildVoice,
        parent,
        permissionOverwrites: [
          {
            id: newState.member.id,
            allow: [
              PermissionFlagsBits.ManageChannels,
              PermissionFlagsBits.MoveMembers,
              PermissionFlagsBits.Connect,
            ],
          },
        ],
      })
      .catch(() => null);
    if (created) {
      const ownerId = newState.member.id;
      runSafely("temp voice owner", () => rememberTempVoice(created.id, ownerId));
      // The member may be gone already: nobody would ever leave the channel, which is what removes it.
      await newState.member.voice
        .setChannel(created.id)
        .catch(() => created.delete("Temp VC vide").catch(() => undefined));
    }
  }

  // Delete empty temp VCs, also those still open after /tempvc off
  const leftId = oldState.channelId;
  const left = oldState.channel;
  if (!leftId || !left || leftId === hubId || left.members.size > 0) return;
  if (await isTempVoice(leftId)) await deleteIfEmpty(left);
}

/** Channels emptied while the bot was off: nobody will leave them any more. */
async function removeEmptyTempVoices(client: Client): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    for (const channel of guild.channels.cache.values()) {
      if (!channel.isVoiceBased() || channel.members.size > 0) continue;
      if (await isTempVoice(channel.id)) await deleteIfEmpty(channel);
    }
  }
}

async function deleteIfEmpty(channel: VoiceBasedChannel): Promise<void> {
  // Someone may have joined while Redis was answering.
  if (channel.members.size === 0) await channel.delete("Temp VC vide").catch(() => undefined);
}

async function handleStarboard(reaction: MessageReaction, client: Client): Promise<void> {
  if (!reaction.message.guild) return;
  if (reaction.partial) await reaction.fetch().catch(() => undefined);
  if (reaction.emoji.name !== "⭐") return;
  const cfg = await getGuildConfig(reaction.message.guild.id);
  if (!cfg.starboard.enabled || !cfg.starboard.channelId) return;
  const msg = reaction.message.partial
    ? await reaction.message.fetch().catch(() => null)
    : reaction.message;
  if (!msg?.author || msg.author.bot) return;
  const count = msg.reactions.cache.get("⭐")?.count ?? 0;
  if (count < cfg.starboard.threshold) return;
  const guildId = msg.guildId ?? reaction.message.guildId;
  if (!guildId) return;
  const existing = await prisma.starboardPost.findUnique({
    where: { guildId_sourceMessageId: { guildId, sourceMessageId: msg.id } },
  });
  const starCh = (await client.channels.fetch(cfg.starboard.channelId).catch(() => null)) as
    | TextChannel
    | null;
  if (!starCh?.isTextBased()) return;
  const embed = buildSimpleEmbed(
    `⭐ ${count}`,
    `${msg.content?.slice(0, 500) || "(embed)"}\n[Aller au message](${msg.url})`,
  ).setAuthor({
    name: msg.author.tag,
    iconURL: msg.author.displayAvatarURL(),
  });
  if (existing) {
    const posted = await starCh.messages.fetch(existing.starboardMessageId).catch(() => null);
    if (posted) {
      await posted.edit({ embeds: [embed] }).catch(() => undefined);
      return;
    }
  }
  const sent = await starCh.send({ embeds: [embed] }).catch(() => null);
  if (!sent) return;
  await prisma.starboardPost
    .upsert({
      where: { guildId_sourceMessageId: { guildId, sourceMessageId: msg.id } },
      create: { guildId, sourceMessageId: msg.id, starboardMessageId: sent.id },
      update: { starboardMessageId: sent.id },
    })
    .catch(() => undefined);
}

let sendingReminders = false;

export async function tickReminders(client: Client): Promise<void> {
  if (sendingReminders) return; // a slow round must not be sent again by the next one
  sendingReminders = true;
  try {
    const due = await prisma.reminder.findMany({
      // Each shard only sees its own servers.
      where: { done: false, dueAt: { lte: new Date() }, guildId: { in: [...client.guilds.cache.keys()] } },
      orderBy: { dueAt: "asc" },
      take: 25,
    });
    for (const r of due) {
      try {
        const ch = await client.channels.fetch(r.channelId);
        if (ch?.isTextBased() && !ch.isDMBased()) {
          await ch.send({
            content: `<@${r.userId}> ⏰ **Rappel** : ${r.message}`.slice(0, 2000),
            // Anyone can write a reminder: @everyone in it must not ping the whole server.
            allowedMentions: { users: [r.userId] },
          });
        }
      } catch (err) {
        if (isWorthRetrying(err, r.dueAt)) continue;
      }
      await prisma.reminder.update({ where: { id: r.id }, data: { done: true } });
    }
  } finally {
    sendingReminders = false;
  }
}

let lastBirthdayDay = "";

export async function tickBirthdays(client: Client): Promise<void> {
  const now = new Date();
  const key = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
  if (key === lastBirthdayDay) return;
  // run once per day around noon UTC window when interval hits
  if (now.getUTCHours() !== 12) return;
  lastBirthdayDay = key;
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const stamp = `${mm}-${dd}`;

  for (const guild of client.guilds.cache.values()) {
    const cfg = await getGuildConfig(guild.id);
    if (!cfg.birthday.channelId) continue;
    const hits = Object.entries(cfg.birthday.entries).filter(([, v]) => v === stamp);
    if (!hits.length) continue;
    const ch = await guild.channels.fetch(cfg.birthday.channelId).catch(() => null);
    if (!ch?.isTextBased() || ch.isDMBased()) continue;
    const mentions = hits.map(([uid]) => `<@${uid}>`).join(" ");
    await ch
      .send({ content: `🎂 Joyeux anniversaire ${mentions} !` })
      .catch(() => undefined);
  }
}
