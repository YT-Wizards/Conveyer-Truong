"use client";
import Link from "next/link";
import { useT } from "../_i18n";
import { AI_PROVIDERS, VOICE_PROVIDERS } from "@/lib/providers";
import { useSettings } from "./_components/useSettings";
import { SettingsField } from "./_components/SettingsField";
import { KeyListField } from "./_components/KeyListField";
import { ProviderAiFields } from "./_components/ProviderAiFields";
import { ProviderModelFields } from "./_components/ProviderModelFields";
import { MagnificBlock } from "./_components/MagnificBlock";
import { ProviderVoiceFields } from "./_components/ProviderVoiceFields";
import { FootageSources } from "./_components/FootageSources";
import { FallbackAiMedia } from "./_components/FallbackAiMedia";
import { AdvancedSection } from "./_components/AdvancedSection";

export default function ParametresPage() {
  const tr = useT();
  const { val, set, save, saving, savedAt, dirtyCount } = useSettings();

  const aiProvider = val("AI_PROVIDER") || "kie";
  const voiceProvider = val("VOICEOVER_PROVIDER") || "elevenlabs";

  async function onSave() {
    const r = await save();
    if (!r.ok) alert(`${tr("Erreur", "Error")} : ${r.error}`);
  }

  return (
    <div>
      <h1>{tr("Paramètres", "Settings")}</h1>
      <p className="muted" style={{ marginBottom: 18, fontSize: 14 }}>
        {tr(
          "L'essentiel est visible ici. Stockées localement (SQLite), réutilisées automatiquement. Les clés masquées (•••) restent inchangées si vous n'y touchez pas.",
          "The essentials are shown here. Stored locally (SQLite), reused automatically. Masked keys (•••) stay unchanged if you don't touch them."
        )}
      </p>

      <div className="card" style={{ display: "grid", gap: 16 }}>
        {/* Provider choices */}
        <div className="grid-2" style={{ gap: 16 }}>
          <div>
            <label className="label">{tr("Fournisseur IA (images / vidéo)", "AI provider (images / video)")}</label>
            <select className="input" value={aiProvider} onChange={(e) => set("AI_PROVIDER", e.target.value)}>
              {AI_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.selectLabel}</option>)}
            </select>
          </div>
          <div>
            <label className="label">{tr("Fournisseur de voix", "Voice provider")}</label>
            <select className="input" value={voiceProvider} onChange={(e) => set("VOICEOVER_PROVIDER", e.target.value)}>
              {VOICE_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.selectLabel}</option>)}
            </select>
          </div>
        </div>

        {/* Generation model(s) for the selected AI provider — Image/Video, capability-driven,
            populated from the provider registry with a recommended default + Custom… escape. */}
        <ProviderModelFields provider={aiProvider} val={val} set={set} />

        {/* Dynamic provider keys — only the selected providers' fields */}
        <ProviderAiFields provider={aiProvider} val={val} set={set} />

        {/* Magnific settings — shown only when Magnific is the selected AI provider,
            like every other provider. Values (MAGNIFIC_*) stay stored regardless, so
            switching back restores them; the runtime fallback behavior is unchanged. */}
        {aiProvider === "magnific" && <MagnificBlock val={val} set={set} />}

        <ProviderVoiceFields provider={voiceProvider} val={val} set={set} />

        {/* Global voiceover speed — compact; a channel can override it per-channel (Chaînes). */}
        <div style={{ maxWidth: 280 }}>
          <label className="label">{tr("Vitesse de la voix", "Voiceover speed")}</label>
          <input
            className="input"
            type="number"
            step="0.01"
            min="0.7"
            max="1.2"
            value={val("TTS_SPEED")}
            onChange={(e) => set("TTS_SPEED", e.target.value)}
            placeholder="0.93"
          />
          <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            {tr("0.7 lent – 1.2 rapide. Une chaîne peut la surcharger.", "0.7 slow – 1.2 fast. A channel can override this.")}
          </p>
        </div>

        {/* Avatar (HeyGen) — face engine; the API key is always needed for the avatar. The
            HeyGen voice_id lives in the voice-provider section above, shown only when the
            voice provider IS HeyGen (otherwise it's dormant, so we don't show it here). */}
        <div style={{ display: "grid", gap: 16, borderTop: "1px solid var(--border)", paddingTop: 14 }}>
          <div className="faint" style={{ fontSize: 12, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            {tr("Avatar (HeyGen)", "Avatar (HeyGen)")}
          </div>
          <SettingsField label={tr("HeyGen — clé API", "HeyGen — API key")} settingKey="HEYGEN_API_KEY" val={val} set={set} />
        </div>

        {/* Essential global keys */}
        <div className="grid-2" style={{ gap: 16 }}>
          <KeyListField
            label={tr("Pexels — clés API", "Pexels — API keys")}
            settingKey="PEXELS_API_KEY"
            val={val}
            set={set}
            placeholder={tr("Clé Pexels (ex. 563492ad…)", "Pexels key (e.g. 563492ad…)")}
            addLabel={tr("+ Ajouter une clé", "+ Add another key")}
            help={tr(
              "Ajoutez plusieurs clés pour augmenter la limite — l'app alterne automatiquement entre les clés et attend la fin des limites de débit.",
              "Add several keys to raise the rate-limit ceiling — the app rotates between them automatically and waits out rate limits."
            )}
          />
          {/* Gemini key + its inline field-warning wrapped in one grid cell so the warning
              stays attached to this field (not wrapped under the Pexels column). */}
          <div>
            <SettingsField label={tr("Google Gemini — clé API (requêtes visuelles)", "Google Gemini — API key (visual queries)")} settingKey="GOOGLE_API_KEY" val={val} set={set} />
            {/* Compact inline field-warning — billing is the #1 cause of silent generation
                failures. Line 1: warning-colored + bold; line 2: softer secondary text. */}
            <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.45 }}>
              <div style={{ fontWeight: 600, color: "var(--warning)" }}>
                ⚠ {tr("La facturation doit être activée pour cette clé API Gemini.", "Billing must be enabled for this Gemini API key.")}
              </div>
              <div className="muted">{tr("Sans facturation API, la génération IA échouera.", "Without API billing, AI generation will fail.")}</div>
            </div>
          </div>
        </div>

        {/* AI Fallback Media — visible on the MAIN page (not buried in Advanced) because it
            is a cost-protection control; the identical FALLBACK_AI_MEDIA key is also in full
            settings. Placed here, right after the footage API keys, since it governs what
            happens when those real-footage sources return nothing. */}
        <FallbackAiMedia val={val} set={set} />

        <AdvancedSection title={tr("Avancé (optionnel)", "Advanced (optional)")}>
          {/* AI media (KIE_AI_MEDIA) moved to the Run page, shown contextually per visual mode. */}
          <SettingsField label={tr("Secondes par visuel (durée d'un plan par défaut)", "Seconds per visual (default beat length)")} settingKey="SECONDS_PER_VISUAL" val={val} set={set} placeholder="4.5" />
          <SettingsField label={tr("Style images IA par défaut", "Default AI image style")} settingKey="AI_IMAGE_STYLE" val={val} set={set} />
          <SettingsField label={tr("Pixabay — clé API (optionnel)", "Pixabay — API key (optional)")} settingKey="PIXABAY_API_KEY" val={val} set={set} />

          <FootageSources val={val} set={set} />

          <div className="faint" style={{ fontSize: 12 }}>
            {tr("Autres options avancées :", "Other advanced options:")}{" "}
            <Link href="/full-settings">{tr("réglages complets →", "full settings →")}</Link>
          </div>
        </AdvancedSection>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button className="btn" onClick={onSave} disabled={saving || dirtyCount === 0}>
            {saving ? tr("Enregistrement…", "Saving…") : tr("Enregistrer", "Save")}
          </button>
          {savedAt && <span className="faint" style={{ fontSize: 12.5 }}>{tr("Enregistré à", "Saved at")} {savedAt}</span>}
        </div>
      </div>
    </div>
  );
}
