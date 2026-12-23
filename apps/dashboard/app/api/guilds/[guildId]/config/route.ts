import { NextResponse } from "next/server";
import { assertCanManageGuild, loadManagedGuild, ownerRequired } from "@/lib/auth";
import { withoutBotData } from "@/lib/bot-data";
import { changesOwnerOnlySettings } from "@/lib/owner-only";
import { updateGuildConfig, getGuildConfig, invalidateGuildConfigCache } from "@sentinel/database";
import { guildConfigSchema, type GuildConfig } from "@sentinel/shared";
import { getSharedRedis } from "@/lib/queues";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ guildId: string }> },
) {
  const { guildId } = await params;
  const denied = await assertCanManageGuild(guildId);
  if (denied) return denied;
  const config = await getGuildConfig(guildId);
  return NextResponse.json({ config });
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ guildId: string }> },
) {
  const { guildId } = await params;
  const guild = await loadManagedGuild(guildId);
  if (guild instanceof NextResponse) return guild;
  const body = (await req.json()) as Record<string, unknown>;
  // Compare with what the bot last wrote (e.g. /security arm), not with a cached copy.
  invalidateGuildConfigCache(guildId);
  const current = await getGuildConfig(guildId);
  const bodyFeatures =
    body.features && typeof body.features === "object" && !Array.isArray(body.features)
      ? (body.features as Record<string, unknown>)
      : undefined;
  const parsed = guildConfigSchema.safeParse({
    ...current,
    ...body,
    features: { ...current.features, ...(bodyFeatures ?? {}) },
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid config", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) },
      { status: 400 },
    );
  }
  if (!guild.owner && changesOwnerOnlySettings(current, parsed.data)) return ownerRequired();
  const patch = Object.fromEntries(
    Object.entries(parsed.data).filter(([key]) => key in body),
  ) as Partial<GuildConfig>;
  const config = await updateGuildConfig(guildId, (stored) => withoutBotData(stored, patch));

  try {
    await getSharedRedis().publish(`mrx:config:${guildId}`, Date.now().toString());
  } catch {
    // ignore
  }

  return NextResponse.json({ config });
}
