import type { GuildConfig, GuildFeatures } from "@sentinel/shared";

export type GuildConfigPatch = Partial<Omit<GuildConfig, "features">> & {
  features?: Partial<GuildFeatures>;
};

/** Only what changed on this page: a stale or owner-only module must not block the others. */
export function changedFeatures(saved: GuildFeatures, current: GuildFeatures): Partial<GuildFeatures> {
  const keys = Object.keys(current) as (keyof GuildFeatures)[];
  return Object.fromEntries(keys.filter((k) => saved[k] !== current[k]).map((k) => [k, current[k]]));
}

export async function patchGuildConfig(
  guildId: string,
  patch: GuildConfigPatch,
): Promise<{ ok: boolean; config?: GuildConfig; error?: string; refused?: boolean }> {
  const res = await fetch(`/api/guilds/${guildId}/config`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (res.status === 403) {
    return { ok: false, refused: true, error: "Refusé : ce réglage est réservé au propriétaire du serveur." };
  }
  if (!res.ok) return { ok: false, error: "Erreur lors de la sauvegarde." };
  const data = (await res.json()) as { config: GuildConfig };
  return { ok: true, config: data.config };
}
