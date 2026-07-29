/**
 * Cost Monitoring — pricing model.
 *
 * Turns metered usage (characters, tokens, images, video-seconds, clips) into a
 * EUR amount. Every rate is read LIVE from Settings (see SETTING_KEYS /
 * DEFAULTS) so the operator can override any default with their actual plan
 * rate — nothing here is a hardcoded magic number in business logic.
 *
 * Defaults are documented public list prices in USD, converted to EUR via the
 * configurable COST_USD_TO_EUR FX rate. Where a provider's pricing is genuinely
 * unknown (no public per-unit rate, or a credit model we can't map), the helper
 * returns 0 and is marked with a TODO + `estimated` — we show €0.00 rather than
 * fabricate a number.
 */
import { getSetting } from "./settings";

/** Read a numeric setting, falling back to `fallback` on empty/NaN. */
function num(key: Parameters<typeof getSetting>[0], fallback: number): number {
  const v = Number(getSetting(key));
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** USD→EUR. Configurable; default ~0.92. */
function usdToEur(usd: number): number {
  return usd * num("COST_USD_TO_EUR", 0.92);
}

export type CostCategory = "elevenlabs" | "geminiText" | "geminiVision" | "aiProviders";

export interface PricedUsage {
  amountEur: number;
  units: number;
  unitLabel: string;
  /** false only once we wire a provider's real billing endpoint. */
  estimated: boolean;
}

/**
 * Subscription-tier → rate tables (Variant B). Picking a plan derives the
 * per-unit rate so the operator doesn't compute it by hand; "Custom" (or unset)
 * falls back to the manual $ field.
 *
 * ElevenLabs: rate = plan_price / included_credits × 1000 (multilingual_v2 =
 * 1 credit/char). These are documented list prices; verify against your plan.
 */
const ELEVENLABS_TIER_USD_PER_1K: Record<string, number> = {
  Free: 0,
  Starter: 0.167, // $5 / 30k credits
  Creator: 0.22, // $22 / 100k
  Pro: 0.198, // $99 / 500k
  Scale: 0.165, // $330 / 2M
  Business: 0.12, // $1320 / 11M
};

function elevenlabsRatePer1k(): number {
  const tier = getSetting("COST_ELEVENLABS_TIER").trim();
  if (tier && tier !== "Custom" && tier in ELEVENLABS_TIER_USD_PER_1K) {
    let rate = ELEVENLABS_TIER_USD_PER_1K[tier];
    // Flash/Turbo v2.5 bill 0.5 credit/char; the table assumes multilingual_v2.
    const model = getSetting("ELEVENLABS_MODEL").toLowerCase();
    if (model.includes("flash") || model.includes("turbo")) rate *= 0.5;
    return rate;
  }
  return num("COST_ELEVENLABS_USD_PER_1K_CHARS", 0.22);
}

/**
 * Per-minute rate for an avatar beat.
 *
 * HeyGen's API is pay-as-you-go — a prepaid USD wallet billed per second, with no
 * subscription tier involved ("no plan, no subscription needed"). So the rate depends
 * ONLY on which motion engine /v2/video/generate rendered with:
 *   • AvatarIV  (use_avatar_iv_model: true) → $3.00/min  (Photo Avatar, 720p/1080p)
 *   • Unlimited (flag omitted)              → $1.00/min  (estimate; see settings.ts)
 * The old Free/Creator/Team tier table modelled HeyGen's WEB plans, which never applied
 * to API usage — it is gone, along with COST_HEYGEN_TIER.
 */
/**
 * The engines we bill for. Not an avatar type — the same avatar renders on any of
 * these; only the rate differs.
 *   • avatar_iv / unlimited → v2 (`/v2/video/generate`)
 *   • avatar_v              → v3 (`/v3/videos`)
 */
export type HeygenEngine = "avatar_iv" | "unlimited" | "avatar_v";

function heygenRatePerMin(engine: HeygenEngine): number {
  // Fallbacks only apply when the rate setting is missing/blank/non-numeric; a
  // configured value always wins (custom override).
  switch (engine) {
    case "avatar_v":
      return num("COST_HEYGEN_AVATAR_V_USD_PER_MIN", 4.0);
    case "unlimited":
      return num("COST_HEYGEN_UNLIMITED_USD_PER_MIN", 1.0);
    default:
      return num("COST_HEYGEN_USD_PER_MIN", 3.0);
  }
}

/** ElevenLabs TTS — billed per character of synthesized text. */
export function priceElevenlabs(chars: number): PricedUsage {
  const usd = (Math.max(0, chars) / 1000) * elevenlabsRatePer1k();
  return { amountEur: usdToEur(usd), units: chars, unitLabel: "chars", estimated: true };
}

/**
 * Algrow TTS — billed per character against the account's prepaid TTS-credit
 * packages ($0.006/$0.005/$0.0045 per 1k depending on package size). We meter
 * SCRIPT characters; Stealth 2.0 bills 2× upstream, which the operator can
 * reflect by doubling the rate setting.
 */
export function priceAlgrowTts(chars: number): PricedUsage {
  const usd = (Math.max(0, chars) / 1000) * num("COST_ALGROW_USD_PER_1K_CHARS", 0.005);
  return { amountEur: usdToEur(usd), units: chars, unitLabel: "chars", estimated: true };
}

/**
 * Groq Whisper transcription — billed per HOUR OF AUDIO (not wall-clock time), so the
 * meter is the clip's duration. Charged whenever we recover word timings from audio we
 * have no alignment for: every non-ElevenLabs voiceover provider goes through it.
 *
 * `estimated: true` matches every other recorder here — the rate is a published list
 * price, but we compute the amount rather than read it back from Groq's billing API.
 */
export function priceGroqTranscription(audioSec: number): PricedUsage {
  const sec = Math.max(0, audioSec);
  const usd = (sec / 3600) * num("COST_GROQ_USD_PER_AUDIO_HOUR", 0.111);
  return { amountEur: usdToEur(usd), units: sec, unitLabel: "audio-sec", estimated: true };
}

/**
 * Fallback transcription gateway (OpenAI-compatible /audio/transcriptions) — same
 * per-audio-hour metering as Groq, at the gateway's rate. Default is OpenAI's
 * whisper-1 list price ($0.36/h).
 */
export function priceTranscribeFallback(audioSec: number): PricedUsage {
  const sec = Math.max(0, audioSec);
  const usd = (sec / 3600) * num("COST_TRANSCRIBE_FALLBACK_USD_PER_AUDIO_HOUR", 0.36);
  return { amountEur: usdToEur(usd), units: sec, unitLabel: "audio-sec", estimated: true };
}

/**
 * Gemini — billed per token. We read the REAL token counts from the response's
 * `usageMetadata`, so the only assumption is the per-token rate. Vision image tokens
 * are already included in promptTokenCount by the API, so one formula prices both.
 *
 * `category` selects the RATE, i.e. it names the MODEL the call runs on — NOT the
 * payload's modality. Pick it from the model the call actually sends:
 *   - geminiText   → SCENE_SPLIT_MODEL  (gemini-3.5-flash,      $1.50 in / $9.00 out per 1M)
 *   - geminiVision → VISION_MATCH_MODEL (gemini-3.1-flash-lite, $0.25 in / $1.50 out per 1M)
 * A text-payload call that runs on VISION_MATCH_MODEL (e.g. the YouTube title-rerank)
 * therefore belongs to "geminiVision" — billing it as text overcharges it 6×.
 */
export function priceGeminiTokens(
  promptTokens: number,
  outputTokens: number,
  category: "geminiText" | "geminiVision" = "geminiText"
): { amountEur: number; estimated: boolean } {
  const lite = category === "geminiVision";
  const inRate = lite ? num("COST_GEMINI_LITE_IN_USD_PER_1M", 0.25) : num("COST_GEMINI_IN_USD_PER_1M", 1.5);
  const outRate = lite ? num("COST_GEMINI_LITE_OUT_USD_PER_1M", 1.5) : num("COST_GEMINI_OUT_USD_PER_1M", 9.0);
  const inUsd = (Math.max(0, promptTokens) / 1_000_000) * inRate;
  const outUsd = (Math.max(0, outputTokens) / 1_000_000) * outRate;
  return { amountEur: usdToEur(inUsd + outUsd), estimated: true };
}

/** kie.ai nano-banana — per generated image. */
/** GPT Image — per generated image (regens included, they're billed the same). */
export function priceGptImage(images: number): PricedUsage {
  const usd = Math.max(0, images) * num("COST_GPT_IMAGE_USD", 0.01);
  return { amountEur: usdToEur(usd), units: images, unitLabel: "images", estimated: true };
}

export function priceKieImage(images: number): PricedUsage {
  const usd = Math.max(0, images) * num("COST_KIE_IMAGE_USD", 0.02);
  return { amountEur: usdToEur(usd), units: images, unitLabel: "images", estimated: true };
}

/** kie.ai Veo — per second of generated video. */
export function priceKieVeo(seconds: number): PricedUsage {
  const usd = Math.max(0, seconds) * num("COST_KIE_VEO_USD_PER_SEC", 0.4);
  return { amountEur: usdToEur(usd), units: seconds, unitLabel: "video-sec", estimated: true };
}

/**
 * HeyGen avatar render — per minute of generated clip, at the rate of the engine it
 * rendered with. Same formula for all three; only the rate key differs.
 */
export function priceHeygenEngine(seconds: number, engine: HeygenEngine): PricedUsage {
  const usd = (Math.max(0, seconds) / 60) * heygenRatePerMin(engine);
  return { amountEur: usdToEur(usd), units: seconds, unitLabel: "clip-sec", estimated: true };
}

/**
 * The v2 (boolean) view of the same thing, kept EXACTLY as it was — an adapter over
 * priceHeygenEngine, not a second pricing model. Avatar V is a third engine, which a
 * boolean cannot express; rather than widen this signature (and every existing caller
 * and test with it), v3 calls priceHeygenEngine directly. `useAvatarIv` still defaults
 * to true so existing callers keep the Avatar IV rate they already priced at.
 */
export function priceHeygen(seconds: number, useAvatarIv = true): PricedUsage {
  return priceHeygenEngine(seconds, useAvatarIv ? "avatar_iv" : "unlimited");
}

/**
 * 69labs / Grok b-roll — no public per-unit list price (billing is account-based),
 * so the rate is operator-configurable via COST_LABS69_USD_PER_VIDEO. Default 0
 * keeps the old behavior (unit count auditable, €0 amount) until a rate is set —
 * but now an operator on 69labs can record real cost instead of a forced €0.
 */
export function priceLabs69Video(videos: number): PricedUsage {
  const usd = Math.max(0, videos) * num("COST_LABS69_USD_PER_VIDEO", 0);
  return { amountEur: usdToEur(usd), units: videos, unitLabel: "videos", estimated: true };
}

/**
 * Magnific AI (Mystic image / Hailuo video) — billing is credit-based with no
 * public per-image or per-second USD list price we can map reliably, so the rate
 * is operator-configurable and defaults to 0 (usage is still recorded and
 * auditable; the euro stays €0 / estimated until the operator sets their rate).
 * We do NOT invent a price.
 */
export function priceMagnificImage(images: number): PricedUsage {
  const usd = Math.max(0, images) * num("COST_MAGNIFIC_IMAGE_USD", 0);
  return { amountEur: usdToEur(usd), units: images, unitLabel: "images", estimated: true };
}

/** Magnific AI video (Hailuo) — per second of generated video; rate configurable, default 0. */
export function priceMagnificVideo(seconds: number): PricedUsage {
  const usd = Math.max(0, seconds) * num("COST_MAGNIFIC_VIDEO_USD_PER_SEC", 0);
  return { amountEur: usdToEur(usd), units: seconds, unitLabel: "video-sec", estimated: true };
}
