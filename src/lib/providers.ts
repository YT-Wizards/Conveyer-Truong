/**
 * Provider metadata — single source of truth for the voice/AI provider selectors
 * and their dependent setting keys. Shared by the Settings page (dynamic key
 * display) and the Channels page (dynamic Voice-ID label). Pure data + helpers,
 * safe to import from client components (no DB/server imports).
 *
 * NOTE the `SettingKey` import below is TYPE-ONLY (erased at compile time), so this
 * file stays client-safe — it never pulls settings.ts / better-sqlite3 into the
 * client bundle, and there is no runtime import cycle (settings.ts imports the
 * VALUES here; this file imports only the type back).
 */
import type { SettingKey } from "./settings";

export type VoiceProviderId = "elevenlabs" | "genaipro" | "algrow" | "69labs" | "heygen" | "minimax";

export interface VoiceProviderMeta {
  id: VoiceProviderId;
  /** Short human name, e.g. "ElevenLabs" — used in labels like "{name} Voice ID". */
  label: string;
  /** Option text in the provider <select>. */
  selectLabel: string;
  /** Setting key holding this provider's API key. */
  apiKey: string;
  /** Setting key holding this provider's narration voice id. */
  voiceIdKey: string;
  /** Only "el"/"hg" have a /api/voices/* endpoint for the "Load voices" picker. */
  voicesEndpoint?: "el" | "hg";
  /** Extra required keys (e.g. MiniMax Group ID). */
  extraKeys?: { key: string; label: string }[];
}

export const VOICE_PROVIDERS: VoiceProviderMeta[] = [
  { id: "elevenlabs", label: "ElevenLabs", selectLabel: "ElevenLabs (direct)", apiKey: "ELEVENLABS_API_KEY", voiceIdKey: "ELEVENLABS_VOICE_ID", voicesEndpoint: "el" },
  { id: "genaipro", label: "GenAIPro", selectLabel: "GenAIPro", apiKey: "GENAIPRO_API_KEY", voiceIdKey: "GENAIPRO_VOICE_ID" },
  { id: "algrow", label: "Algrow", selectLabel: "Algrow (Stealth / cloned voices)", apiKey: "ALGROW_API_KEY", voiceIdKey: "ALGROW_VOICE_ID" },
  { id: "69labs", label: "69labs", selectLabel: "69labs (ElevenLabs / EdgeTTS / clone)", apiKey: "LABS69_API_KEY", voiceIdKey: "TTS_VOICE_ID" },
  { id: "heygen", label: "HeyGen", selectLabel: "HeyGen", apiKey: "HEYGEN_API_KEY", voiceIdKey: "HEYGEN_VOICE_ID", voicesEndpoint: "hg" },
  { id: "minimax", label: "MiniMax", selectLabel: "MiniMax (cloned voices)", apiKey: "MINIMAX_API_KEY", voiceIdKey: "MINIMAX_VOICE_ID", extraKeys: [{ key: "MINIMAX_BASE_URL", label: "MiniMax — Gateway base URL (optional, e.g. https://v98store.com)" }, { key: "MINIMAX_GROUP_ID", label: "MiniMax — Group ID (native only; leave blank when using a gateway)" }] },
];

const DEFAULT_VOICE_PROVIDER = VOICE_PROVIDERS[0]; // elevenlabs

/** Resolve provider metadata; unknown/empty → ElevenLabs (the app default). */
export function voiceProviderMeta(id: string | null | undefined): VoiceProviderMeta {
  return VOICE_PROVIDERS.find((p) => p.id === id) ?? DEFAULT_VOICE_PROVIDER;
}

/** Label for a channel/global Voice-ID field, e.g. "GenAIPro Voice ID". */
export function providerVoiceLabel(id: string | null | undefined): string {
  return `${voiceProviderMeta(id).label} Voice ID`;
}

export type AiProviderId = "gpt" | "kie" | "69labs" | "magnific";
export type AiMedia = "image" | "video";

/** One selectable generation model. `id` is the exact provider string persisted to the setting. */
export interface AiModel {
  id: string;
  /** Friendly display name — the UI composes "(Recommended)" separately, so this stays clean/translatable. */
  label: string;
  /** The provider's recommended default for this media. Exactly one per model list. */
  recommended?: boolean;
}

/** A provider's model catalog for one media, + the setting key the chosen model persists to. */
export interface AiMediaCatalog {
  key: SettingKey;
  models: AiModel[];
}

export interface AiProviderMeta {
  id: AiProviderId;
  selectLabel: string;
  apiKey: string;
  /**
   * Per-media model catalogs. A media block is PRESENT only if the provider can
   * generate that media — so the UI renders the Image select only when `image`
   * exists and the Video select only when `video` exists (capability-driven; no
   * dead fields). All three current providers do both.
   *
   * Only ids verified against each provider's API are listed; the UI's "Custom…"
   * escape covers anything not yet catalogued. Each `recommended` id MUST match the
   * corresponding `settings.ts` DEFAULT (settings.ts derives its default from here
   * via `defaultAiModel`, so they cannot drift).
   */
  image?: AiMediaCatalog;
  video?: AiMediaCatalog;
}

export const AI_PROVIDERS: AiProviderMeta[] = [
  {
    // Image-only on purpose: the OpenAI-compatible gateway serves gpt-image, which
    // has no video model — so no `video` catalog and the UI renders no video select.
    id: "gpt",
    selectLabel: "GPT Image (gpt-image-2)",
    apiKey: "GPT_IMAGE_API_KEY",
    image: {
      key: "GPT_IMAGE_MODEL",
      models: [
        { id: "gpt-image-2", label: "GPT Image 2", recommended: true },
        { id: "gpt-image-1", label: "GPT Image 1" },
      ],
    },
  },
  {
    id: "kie",
    selectLabel: "kie.ai (nano-banana / Veo)",
    apiKey: "KIE_API_KEY",
    image: { key: "KIE_IMAGE_MODEL", models: [{ id: "google/nano-banana", label: "Nano Banana", recommended: true }] },
    video: { key: "KIE_VIDEO_MODEL", models: [{ id: "veo3_fast", label: "Veo 3 Fast", recommended: true }] },
  },
  {
    id: "69labs",
    selectLabel: "69labs (Grok)",
    apiKey: "LABS69_API_KEY",
    image: {
      key: "IMAGE_MODEL",
      models: [
        { id: "nano-banana-pro", label: "Nano Banana Pro", recommended: true },
        { id: "imagen-4", label: "Imagen 4" },
        { id: "seedream-4.5", label: "Seedream 4.5" },
      ],
    },
    video: { key: "ANIMATION_MODEL", models: [{ id: "grok-imagine-video", label: "Grok Imagine Video", recommended: true }] },
  },
  {
    id: "magnific",
    selectLabel: "Magnific AI (Mystic / Hailuo)",
    apiKey: "MAGNIFIC_API_KEY",
    image: {
      key: "MAGNIFIC_IMAGE_MODEL",
      models: [
        { id: "realism", label: "Realism", recommended: true },
        { id: "zen", label: "Zen" },
        { id: "flexible", label: "Flexible" },
        { id: "fluid", label: "Fluid" },
        { id: "super_real", label: "Super Real" },
        { id: "editorial_portraits", label: "Editorial Portraits" },
      ],
    },
    video: { key: "MAGNIFIC_VIDEO_MODEL", models: [{ id: "minimax-hailuo-02-1080p", label: "Hailuo 02 (1080p)", recommended: true }] },
  },
];

/**
 * Explicit, NOT positional — kie stays the fallback for unknown/empty ids even
 * though GPT Image is listed first in the selector. (Mirrors DEFAULT_VOICE_PROVIDER.)
 */
const DEFAULT_AI_PROVIDER = AI_PROVIDERS.find((p) => p.id === "kie")!;

export function aiProviderMeta(id: string | null | undefined): AiProviderMeta {
  return AI_PROVIDERS.find((p) => p.id === id) ?? DEFAULT_AI_PROVIDER;
}

/** The provider's catalog for one media, or undefined if it can't generate that media. */
export function aiMediaCatalog(id: string | null | undefined, media: AiMedia): AiMediaCatalog | undefined {
  const meta = aiProviderMeta(id);
  return media === "image" ? meta.image : meta.video;
}

/** Supported models for a provider+media (empty if the provider lacks that media). */
export function aiModelsFor(id: string | null | undefined, media: AiMedia): AiModel[] {
  return aiMediaCatalog(id, media)?.models ?? [];
}

/**
 * The recommended default model id for a provider+media — the SINGLE SOURCE OF TRUTH
 * consumed by settings.ts DEFAULTS and the runtime `|| fallback`. Falls back to the
 * first listed model, then "" (media absent).
 */
export function defaultAiModel(id: string | null | undefined, media: AiMedia): string {
  const models = aiModelsFor(id, media);
  return (models.find((m) => m.recommended) ?? models[0])?.id ?? "";
}

/** True if `modelId` is a catalogued model for the provider+media (drives Custom… detection + save coercion). */
export function isSupportedAiModel(id: string | null | undefined, media: AiMedia, modelId: string): boolean {
  return aiModelsFor(id, media).some((m) => m.id === modelId);
}
