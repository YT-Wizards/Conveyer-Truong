"use client";
import { aiProviderMeta } from "@/lib/providers";
import { useT } from "../../_i18n";
import { SettingsField } from "./SettingsField";
import type { Val, Set } from "./useSettings";

/**
 * Renders ONLY the selected AI provider's API key (GPT Image / kie.ai / 69labs).
 * Magnific has its own always-visible block (MagnificBlock) so it can be configured
 * without being the chosen provider — so nothing is rendered here for magnific.
 *
 * GPT Image additionally exposes its gateway base URL: it's an OpenAI-COMPATIBLE
 * endpoint, so the host is part of the credential (v98store by default, but any
 * compatible gateway works) and is useless without being editable next to the key.
 */
export function ProviderAiFields({ provider, val, set }: { provider: string; val: Val; set: Set }) {
  const tr = useT();
  const meta = aiProviderMeta(provider);
  if (meta.id === "magnific") return null; // configured in the persistent Magnific block below

  if (meta.id === "gpt") {
    return (
      <>
        <SettingsField
          label={tr("GPT Image — clé API", "GPT Image — API key")}
          settingKey={meta.apiKey}
          val={val}
          set={set}
        />
        <SettingsField
          label={tr("GPT Image — URL de base", "GPT Image — base URL")}
          settingKey="GPT_IMAGE_BASE_URL"
          val={val}
          set={set}
        />
      </>
    );
  }

  const label =
    meta.id === "69labs"
      ? tr("69labs — clé API (Grok)", "69labs — API key (Grok)")
      : tr("kie.ai — clé API (nano-banana / Veo)", "kie.ai — API key (nano-banana / Veo)");
  return <SettingsField label={label} settingKey={meta.apiKey} val={val} set={set} />;
}
