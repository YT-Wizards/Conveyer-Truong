import { getSetting } from "../settings";

/**
 * Groq key POOL.
 *
 * GROQ_API_KEY may hold MULTIPLE keys — one per line, or comma/semicolon
 * separated. The transcriber treats them as a free-tier pool and rotates to the
 * next key when one is rate-limited (Groq's free tier caps requests-per-minute
 * and audio-seconds-per-day per key, and the operator can't upgrade to a paid
 * plan right now — several keys extend throughput in the meantime).
 *
 * This mirrors the existing PEXELS_API_KEY convention exactly: same split, same
 * newline-separated storage format, and the settings API's per-entry mask
 * re-hydration (route.ts) already treats any *_KEY field as a key list, so a
 * single key and a pool are indistinguishable to storage/UI.
 *
 * Returned in order, trimmed, de-duplicated — a pasted duplicate would only buy
 * a redundant attempt against the same (already-exhausted) quota.
 */
export function groqApiKeys(): string[] {
  const raw = getSetting("GROQ_API_KEY") || "";
  const out: string[] = [];
  const seen = new Set<string>();
  for (const k of raw.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";

/**
 * POST one /audio/transcriptions request to Groq, rotating through the key pool
 * when a key is rate-limited (429), rejected (401/403 — one dead key shouldn't
 * sink the whole pool), or Groq errors (5xx). `buildForm` is invoked FRESH per
 * attempt because a FormData body is consumed once by fetch. Returns the parsed
 * JSON of the first 2xx response; throws the last error when every key is spent.
 *
 * This is the SIMPLE rotation used by the two SECONDARY Groq paths (avatar-media
 * transcription in transcribe.ts, single-shot TTS alignment in tts-align.ts).
 * The studio/upload path deliberately does NOT use this — it builds one
 * TranscribeProvider per key and rides the richer failover engine in
 * elevenlabs-voiceover.ts (chunking, Retry-After waits, cancellation).
 */
export async function groqTranscribe(buildForm: () => FormData): Promise<unknown> {
  const keys = groqApiKeys();
  if (keys.length === 0) {
    throw new Error("GROQ_API_KEY is not set — paste it in /settings.");
  }
  let lastErr = "";
  for (let i = 0; i < keys.length; i++) {
    const r = await fetch(GROQ_TRANSCRIBE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys[i]}` },
      body: buildForm(),
    });
    if (r.ok) return r.json();
    lastErr = `Groq Whisper ${r.status}: ${(await r.text()).slice(0, 300)}`;
    // Worth trying the next key only for a rate-limit, a bad/expired key, or a
    // Groq-side error. Any other 4xx (400 bad request, 413 too large, 404) is the
    // same malformed request on every key — stop early with a clear message.
    const worthRotating = r.status === 429 || r.status === 401 || r.status === 403 || r.status >= 500;
    if (!worthRotating) break;
  }
  throw new Error(lastErr || "Groq Whisper request failed");
}
