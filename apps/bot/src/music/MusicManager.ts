import { Kazagumo, type KazagumoPlayer, type KazagumoTrack } from "kazagumo";
import { Connectors, type NodeOption } from "shoukaku";
import type { VoiceBasedChannel } from "discord.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import { assertSafePlayQuery, customId, BRAND_COLOR } from "@sentinel/shared";
import { logService, logger, runSafely } from "@sentinel/core";
import type { Client as DjsClient } from "discord.js";

const LAVALINK_HOST = process.env.LAVALINK_HOST ?? "localhost";
const LAVALINK_PORT = process.env.LAVALINK_PORT ?? "2333";

export type LoopMode = "off" | "track" | "queue";

/** Shoukaku drops a node for good after a failed connection, even if Lavalink comes back. */
const NODE_CHECK_MS = 15_000;

const KAZAGUMO_LOOP = { off: "none", track: "track", queue: "queue" } as const;

export class MusicManager {
  kazagumo: Kazagumo | null = null;
  private stay247 = new Map<string, boolean>();
  private loopMode = new Map<string, LoopMode>();
  private nodeDown = false;
  private turns = new Map<string, Promise<unknown>>();

  /** Call before client.login(): Shoukaku registers its nodes on the clientReady event. */
  init(client: DjsClient): void {
    const password = process.env.LAVALINK_PASSWORD;
    if (!password) {
      throw new Error("LAVALINK_PASSWORD is required (no default)");
    }
    const node: NodeOption = {
      name: "main",
      url: `${LAVALINK_HOST}:${LAVALINK_PORT}`,
      auth: password,
      secure: false,
    };
    this.kazagumo = new Kazagumo(
      {
        defaultSearchEngine: "youtube",
        plugins: [],
        // keep existing options below
        send: (guildId, payload) => {
          const guild = client.guilds.cache.get(guildId);
          if (guild) guild.shard.send(payload);
        },
      },
      new Connectors.DiscordJS(client),
      [node],
    );
    this.kazagumo.shoukaku.on("error", (name, err) => {
      // Lavalink is optional (compose profile "music") and retried forever: warn once per outage.
      logger[this.nodeDown ? "debug" : "warn"]({ err, node: name }, "Lavalink injoignable");
      this.nodeDown = true;
    });
    this.kazagumo.shoukaku.on("ready", (name, resumed, resumedByLibrary) => {
      this.nodeDown = false;
      logger.info({ node: name }, "Lavalink connecté");
      if (!resumed && !resumedByLibrary) this.dropPlayers();
    });
    // Kazagumo advances the queue and applies the loop mode itself. Back to the chosen mode after a skip.
    this.kazagumo.on("playerEnd", (player) => {
      const loop = KAZAGUMO_LOOP[this.getLoop(player.guildId)];
      if (player.loop !== loop) player.setLoop(loop);
    });
    this.kazagumo.on("playerEmpty", (player) => {
      if (this.get247(player.guildId)) return;
      runSafely("music leave", () => player.destroy());
    });
    setInterval(() => this.restoreNode(node), NODE_CHECK_MS).unref();
  }

  private restoreNode(node: NodeOption): void {
    const { shoukaku } = this.kazagumo!;
    if (!shoukaku.id || shoukaku.nodes.size > 0) return;
    this.dropPlayers();
    shoukaku.addNode(node);
  }

  /** Players of a lost Lavalink session stay silent forever: free them so /music play starts afresh. */
  private dropPlayers(): void {
    for (const player of this.kazagumo!.players.values()) void this.dropPlayer(player);
  }

  /** Kazagumo keeps the player when Lavalink refuses to destroy it. */
  private async dropPlayer(player: KazagumoPlayer): Promise<void> {
    await player.destroy().catch(() => undefined);
    const players = this.kazagumo!.players;
    if (players.get(player.guildId) === player) players.delete(player.guildId);
  }

  getPlayer(guildId: string): KazagumoPlayer | undefined {
    return this.kazagumo?.players.get(guildId);
  }

  set247(guildId: string, enabled: boolean): void {
    this.stay247.set(guildId, enabled);
  }

  get247(guildId: string): boolean {
    return this.stay247.get(guildId) ?? false;
  }

  /** With 24/7 off, the bot only leaves at the end of a track: too late when nothing is playing. */
  leaveIfIdle(guildId: string): void {
    const player = this.getPlayer(guildId);
    if (!player || this.get247(guildId) || player.queue.current || player.queue.length > 0) return;
    runSafely("music leave", () => player.destroy());
  }

  skip(guildId: string): void {
    const player = this.getPlayer(guildId);
    if (!player) throw new Error("Aucune lecture.");
    // On repeat, Kazagumo would start the same track again.
    if (player.queue.current && player.loop === "track") player.setLoop("none");
    player.skip();
    // Lavalink resumes when the track changes, Kazagumo does not notice.
    player.paused = false;
  }

  setLoop(guildId: string, mode: LoopMode): void {
    this.loopMode.set(guildId, mode);
    this.getPlayer(guildId)?.setLoop(KAZAGUMO_LOOP[mode]);
  }

  getLoop(guildId: string): LoopMode {
    return this.loopMode.get(guildId) ?? "off";
  }

  shuffle(guildId: string): number {
    const player = this.getPlayer(guildId);
    if (!player) return 0;
    const q = player.queue as unknown as { shuffle?: () => void; length: number };
    if (typeof q.shuffle === "function") {
      q.shuffle();
      return q.length;
    }
    // fallback: manual shuffle via array if exposed
    const tracks = [...player.queue];
    for (let i = tracks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tracks[i], tracks[j]] = [tracks[j]!, tracks[i]!];
    }
    player.queue.clear();
    for (const t of tracks) player.queue.add(t);
    return tracks.length;
  }

  async seek(guildId: string, positionMs: number): Promise<void> {
    const player = this.getPlayer(guildId);
    if (!player) throw new Error("Aucune lecture.");
    await player.seek(Math.max(0, positionMs));
  }

  playerControls(guildId: string): ActionRowBuilder<ButtonBuilder>[] {
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(customId("music", "pause", guildId))
          .setLabel("Pause")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(customId("music", "skip", guildId))
          .setLabel("Skip")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(customId("music", "stop", guildId))
          .setLabel("Stop")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(customId("music", "queue", guildId))
          .setLabel("Queue")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(customId("music", "shuffle", guildId))
          .setLabel("Shuffle")
          .setStyle(ButtonStyle.Secondary),
      ),
    ];
  }

  async play(
    client: DjsClient,
    voiceChannel: VoiceBasedChannel,
    query: string,
    requesterId: string,
    textChannelId: string,
  ): Promise<{ embed: EmbedBuilder }> {
    if (!this.kazagumo) throw new Error("Lavalink non initialisé (docker compose up).");
    assertSafePlayQuery(query);
    const guildId = voiceChannel.guild.id;
    // Search first: nothing to undo when it fails, and the player cannot end in the meantime.
    // The requester ends up in Lavalink's userData, which must be a JSON object.
    const result = await this.kazagumo.search(query, { requester: { id: requesterId } });
    const track = result.tracks[0];
    if (!track) throw new Error("Aucune piste trouvée.");
    await this.inTurn(guildId, () => this.enqueue(voiceChannel, track, textChannelId));

    await logService.log(client, guildId, "music", {
      title: "Lecture",
      description: `**${track.title}** — <@${requesterId}>`,
      actorId: requesterId,
    });

    const embed = new EmbedBuilder()
      .setColor(BRAND_COLOR)
      .setTitle("En lecture")
      .setDescription(`[${track.title}](${track.uri})`)
      .setFooter({ text: `Demandé par ${requesterId}` });

    return { embed };
  }

  /** One at a time per server: two first tracks asked for together would both try to join voice. */
  private inTurn(guildId: string, task: () => Promise<void>): Promise<void> {
    const turn = (this.turns.get(guildId) ?? Promise.resolve()).then(task, task);
    this.turns.set(guildId, turn);
    return turn;
  }

  private async enqueue(voiceChannel: VoiceBasedChannel, track: KazagumoTrack, textChannelId: string): Promise<void> {
    const guildId = voiceChannel.guild.id;
    let player = this.getPlayer(guildId);
    if (player && !voiceChannel.guild.members.me?.voice.channelId) {
      // Someone disconnected the bot from voice: the player is still there but heard by nobody.
      await this.dropPlayer(player);
      player = undefined;
    }
    const isNew = !player;
    if (!player) {
      player = await this.kazagumo!.createPlayer({
        guildId,
        shardId: voiceChannel.guild.shardId,
        voiceId: voiceChannel.id,
        textId: textChannelId,
        volume: 80,
        deaf: true,
      });
      player.setLoop(KAZAGUMO_LOOP[this.getLoop(guildId)]);
    } else if (player.voiceId !== voiceChannel.id) {
      await player.setVoiceChannel(voiceChannel.id);
    }

    // Not player.playing: it turns false when the bot changes voice channel, although the track goes on.
    const idle = !player.queue.current;
    player.queue.add(track);
    if (!idle) return;
    try {
      await player.play();
    } catch (err) {
      player.queue.current = null;
      if (isNew) await this.dropPlayer(player);
      throw err;
    }
  }
}

export const musicManager = new MusicManager();
