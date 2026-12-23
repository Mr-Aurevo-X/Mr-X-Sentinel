"use client";

import { useState } from "react";
import type { GuildConfig } from "@sentinel/shared";
import { patchGuildConfig, type GuildConfigPatch } from "@/lib/config-client";

export function useGuildConfig(guildId: string, initial: GuildConfig) {
  const [config, setConfig] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  async function save(patch: GuildConfigPatch): Promise<boolean> {
    setSaving(true);
    setMessage("");
    const result = await patchGuildConfig(guildId, patch);
    setSaving(false);
    if (!result.ok || !result.config) {
      setMessage(result.error ?? "Erreur lors de la sauvegarde.");
      if (result.refused) {
        const keys = Object.keys(patch) as (keyof GuildConfig)[];
        setConfig({ ...config, ...Object.fromEntries(keys.map((key) => [key, saved[key]])) });
      }
      return false;
    }
    setConfig(result.config);
    setSaved(result.config);
    setMessage("Configuration sauvegardée.");
    return true;
  }

  return { config, saved, setConfig, saving, message, setMessage, save };
}
