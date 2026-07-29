import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getSetting } from "../settings";
import { resolveFfmpeg } from "../ffmpeg-bin";
import { log } from "../logger";
import { probeDurationSafe } from "./video-assemble";
import { synthesizeFullScript } from "./tts";
import { recordElevenlabs, recordGroqTranscription, recordTranscribeFallback } from "./cost-ledger";
import { pLimit } from "../plimit";
import {
  keyFingerprint,
  resolveElevenLabsVoiceId,
  listElevenLabsVoices,
  isVoiceRejection,
  classifyVoiceError,
} from "./elevenlabs-voices";
import { checkCancelled, CancelledError } from "../cancellation";
import { groqApiKeys } from "./groq-keys";

/**
 * ElevenLabs full-script voiceover WITH word timings.
 *
 * The narration is one continuous ElevenLabs performance over the whole
 * script. We use the `/with-timestamps` endpoint so we get per-character timing
 * in the SAME call — no separate Whisper pass — and fold characters into words.
 * Long scripts are chunked at sentence boundaries (model char limit) and each
 * chunk's timings are offset by the cumulative audio duration so the word list
 * is one global timeline. See docs/DESIGN.md.
 */

export interface WordTiming {
  word: string;
  startMs: number;
  endMs: number;
}

export interface Voiceover {
  /** Path to the full voiceover MP3. */
  filePath: string;
  durationSec: number;
  /** Words on a single global timeline (ms from start of the full audio). */
  words: WordTiming[];
}

interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}
interface TimestampsResponse {
  audio_base64: string;
  alignment: Alignment | null;
  normalized_alignment: Alignment | null;
}

function modelCharLimit(model: string): number {
  if (/flash|turbo/i.test(model)) return 38000; // 40k cap, leave headroom
  if (/v3/i.test(model)) return 2800; // 3k cap
  return 9500; // multilingual_v2: 10k cap
}

/** Split text into chunks under `limit` chars, never breaking a sentence. */
function chunkScript(text: string, limit: number): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+[\s]*|[^.!?]+$/g) ?? [text];
  const chunks: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + s).length > limit && cur) {
      chunks.push(cur);
      cur = s;
    } else {
      cur += s;
    }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks.length > 0 ? chunks : [text];
}

/** Group an alignment's characters into words, offset by `offsetMs`. */
function alignmentToWords(a: Alignment, offsetMs: number): WordTiming[] {
  const words: WordTiming[] = [];
  let cur: WordTiming | null = null;
  for (let i = 0; i < a.characters.length; i++) {
    const c = a.characters[i];
    const startMs = Math.round(a.character_start_times_seconds[i] * 1000) + offsetMs;
    const endMs = Math.round(a.character_end_times_seconds[i] * 1000) + offsetMs;
    if (/\s/.test(c)) {
      if (cur) {
        words.push(cur);
        cur = null;
      }
    } else {
      if (!cur) cur = { word: "", startMs, endMs };
      cur.word += c;
      cur.endMs = endMs;
    }
  }
  if (cur) words.push(cur);
  return words;
}

function voiceSettings(speedOverride?: number | null): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  const num = (k: string) => {
    const n = parseFloat(getSetting(k as Parameters<typeof getSetting>[0]));
    return Number.isFinite(n) ? n : NaN;
  };
  const stability = num("TTS_STABILITY");
  const similarity = num("TTS_SIMILARITY_BOOST");
  const style = num("TTS_STYLE");
  // A per-channel speed override (studio) wins over the global TTS_SPEED setting.
  const speed = typeof speedOverride === "number" && Number.isFinite(speedOverride) ? speedOverride : num("TTS_SPEED");
  const boost = getSetting("TTS_USE_SPEAKER_BOOST");
  if (!Number.isNaN(stability)) out.stability = Math.max(0, Math.min(1, stability));
  if (!Number.isNaN(similarity)) out.similarity_boost = Math.max(0, Math.min(1, similarity));
  if (!Number.isNaN(style)) out.style = Math.max(0, Math.min(1, style));
  if (!Number.isNaN(speed)) out.speed = Math.max(0.7, Math.min(1.2, speed));
  if (boost === "1") out.use_speaker_boost = true;
  else if (boost === "0") out.use_speaker_boost = false;
  return out;
}

/**
 * Voiceover router. ElevenLabs (direct) is the default and gives native per-word
 * timestamps. Other providers (69labs / HeyGen / MiniMax via the shared TTS
 * engine) return audio only, so we recover word timings with Groq Whisper, and
 * fall back to a proportional split if no Groq key is configured.
 */
export async function synthesizeVoiceover(
  runId: string,
  script: string,
  outDir: string,
  opts: { voiceOverride?: string | null; speedOverride?: number | null } = {}
): Promise<Voiceover> {
  const provider = (getSetting("VOICEOVER_PROVIDER") || "elevenlabs").toLowerCase();
  if (provider === "elevenlabs") {
    return synthesizeElevenLabs(runId, script, outDir, opts);
  }
  return synthesizeViaProvider(runId, script, outDir, provider, opts);
}

/**
 * Non-ElevenLabs voiceover: synthesize one continuous mp3 through the shared TTS
 * engine (69labs / heygen / minimax / openai), then align word timings.
 */
async function synthesizeViaProvider(
  runId: string,
  script: string,
  outDir: string,
  provider: string,
  opts: { voiceOverride?: string | null; speedOverride?: number | null }
): Promise<Voiceover> {
  log(runId, "info", `Voiceover via ${provider} (timing via Groq Whisper)`, { stage: "voiceover" });
  const outPath = path.join(outDir, "voiceover.mp3");
  const { durationSec } = await synthesizeFullScript(runId, script.trim(), outPath, {
    voiceOverride: opts.voiceOverride,
    speedOverride: opts.speedOverride,
    provider,
  });
  const words = await alignWords(runId, outPath, script, durationSec);
  log(runId, "success", `Voiceover ready: ${durationSec.toFixed(1)}s, ${words.length} words timed`, {
    stage: "voiceover",
  });
  return { filePath: outPath, durationSec, words };
}

/**
 * Recover per-word timings for an mp3. Prefers Groq Whisper word timestamps;
 * falls back to a proportional even split (so a run never fails just because no
 * Groq key is set).
 *
 * EXPORTED because it is provenance-free: it needs only a path to decodable audio,
 * and the Whisper branch never reads `script` at all. That makes it the shared timing
 * step for BOTH voiceover sources — synthesized here, and operator-uploaded (see
 * voiceover-file.ts). `script` is used solely by the proportional fallback, so an
 * uploaded voiceover (which has no script) passes "" and gets an empty result if
 * Whisper is unavailable — which its caller must treat as a hard failure rather than
 * shipping fabricated timings.
 */
export async function alignWords(
  runId: string,
  mp3Path: string,
  script: string,
  durationSec: number,
  opts?: { strict?: boolean }
): Promise<WordTiming[]> {
  const providers = transcribeProviders();
  if (providers.length > 0) {
    try {
      const { words: w, meteredSec } = await whisperWords(runId, mp3Path, providers);
      // Cost Monitoring — transcription bills per hour of AUDIO once a chunk has been
      // processed, so meter here: after the call returned, but BEFORE the empty-result
      // check. A clip that transcribes to nothing (silence/music) was still billed.
      // A call that THREW never reaches this line, which is right — a failed request
      // isn't charged. Seconds are attributed per provider (a long file can be split
      // between Groq and the fallback gateway mid-sequence).
      if (meteredSec.groq > 0) recordGroqTranscription(runId, meteredSec.groq);
      if (meteredSec.fallback > 0) recordTranscribeFallback(runId, meteredSec.fallback);
      if (w.length > 0) return w;
    } catch (e) {
      // Strict mode (uploaded voiceover): there is no script to fall back on, so surface
      // the REAL failure (quota, network, bad key) instead of letting the empty
      // proportional result masquerade as "no speech detected".
      if (opts?.strict) throw e;
      log(runId, "warn", `Whisper alignment failed (${(e as Error).message.slice(0, 120)}) — using proportional timing`, {
        stage: "voiceover",
      });
    }
  } else {
    log(runId, "warn", "No transcription provider — using proportional word timing (add a free Groq key, or a fallback gateway, for accurate sync)", {
      stage: "voiceover",
    });
  }
  return proportionalWords(script, durationSec);
}

/** One OpenAI-compatible /audio/transcriptions endpoint the aligner can call. */
interface TranscribeProvider {
  /** Display name for run logs ("Groq", "fallback (whisper-1)"). */
  name: string;
  /** Base URL up to and including /v1 — /audio/transcriptions is appended. */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Which cost recorder this provider's audio-seconds bill to. */
  meter: "groq" | "fallback";
  /** Longest audio (seconds) this provider accepts in ONE request — see WHISPER_CHUNK_SEC. */
  maxChunkSec: number;
}

/**
 * Configured transcription providers, in call order: the Groq key POOL first (free
 * tier — GROQ_API_KEY may hold several keys, one per line; see groq-keys.ts), then the
 * operator's fallback gateway (any OpenAI-compatible /audio/transcriptions endpoint —
 * OpenAI itself, or a reseller like v98store). Each pooled Groq key becomes its OWN
 * provider, so the failover engine in whisperWords rotates key→key on a rate-limit
 * exactly as it fails Groq→fallback (no separate rotation code). Word-timing
 * transcription works when at least ONE provider is configured; the gates in
 * /api/studio and voiceoverFromFile check this list's length, not GROQ_API_KEY alone.
 */
export function transcribeProviders(): TranscribeProvider[] {
  const out: TranscribeProvider[] = [];
  const groqKeys = groqApiKeys();
  groqKeys.forEach((key, i) => {
    // Name each pool member distinctly so failover logs read "Groq #1 … switching to
    // Groq #2" instead of "Groq … switching to Groq". Fingerprint (first4…last4) tells
    // the operator WHICH key hit its limit without ever logging the whole secret.
    const name = groqKeys.length > 1 ? `Groq #${i + 1} (${keyFingerprint(key)})` : "Groq";
    out.push({ name, baseUrl: "https://api.groq.com/openai/v1", apiKey: key, model: "whisper-large-v3", meter: "groq", maxChunkSec: WHISPER_CHUNK_SEC });
  });
  const fbUrl = getSetting("TRANSCRIBE_FALLBACK_BASE_URL").trim().replace(/\/+$/, "");
  const fbKey = getSetting("TRANSCRIBE_FALLBACK_API_KEY").trim();
  if (fbUrl && fbKey) {
    const model = getSetting("TRANSCRIBE_FALLBACK_MODEL").trim() || "whisper-1";
    out.push({ name: `fallback (${model})`, baseUrl: fbUrl, apiKey: fbKey, model, meter: "fallback", maxChunkSec: FALLBACK_CHUNK_SEC });
  }
  return out;
}

/**
 * Longest audio sent to Groq in ONE request. Groq caps uploads at 25 MB; our
 * mono/16 kHz/64 kbps downmix is ~8 kB/s, so 25 min ≈ 12 MB — half the cap.
 * Anything longer is SEGMENTED at this boundary and transcribed chunk by chunk,
 * each chunk's word timings offset by the summed real duration of the chunks
 * before it. This is what lets a multi-hour uploaded voiceover be timed at all.
 */
const WHISPER_CHUNK_SEC = 1500;

/**
 * The fallback gateway needs SMALLER chunks than Groq. v98store's nginx rejects
 * the 25-min ≈ 12 MB downmix chunk with 413 Request Entity Too Large, while a
 * 10-min ≈ 4.8 MB chunk transcribes fine (both measured live, 2026-07-28).
 * Segmentation happens ONCE, before any provider is tried, so when a fallback is
 * configured the whole sequence uses the smallest configured provider's size — a
 * chunk must be able to fail over mid-sequence without being re-cut, and Groq is
 * indifferent to the extra requests (its caps are per-request bytes and
 * audio-seconds, not request count).
 */
const FALLBACK_CHUNK_SEC = 600;

/** Whisper word-level timestamps via the configured provider chain. Transparently chunks
 *  long audio; a chunk that fails on one provider fails over to the next and STAYS there
 *  for the remaining chunks (a rate-limited Groq won't recover mid-file). */
async function whisperWords(
  runId: string,
  mp3Path: string,
  providers: TranscribeProvider[]
): Promise<{ words: WordTiming[]; meteredSec: { groq: number; fallback: number } }> {
  const ff = resolveFfmpeg();
  const stamp = `${process.pid}-${Date.now()}`;
  const chunkPattern = path.join(os.tmpdir(), `vo-align-${stamp}-%03d.mp3`);
  // Cut at the SMALLEST configured provider's cap: any chunk may need to fail
  // over mid-sequence, so every chunk must fit every provider in the chain.
  const chunkSecLimit = Math.min(...providers.map((p) => p.maxChunkSec));
  // Downmix AND segment in one pass. Re-encoding (libmp3lame via -b:a) makes the
  // segment boundaries exact; a single short file simply produces one segment,
  // so the short and long paths are the same code.
  const ex = spawnSync(
    ff,
    ["-y", "-i", mp3Path, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k",
     "-f", "segment", "-segment_time", String(chunkSecLimit), chunkPattern],
    { stdio: "pipe" }
  );
  if (ex.status !== 0) throw new Error("ffmpeg audio extract for alignment failed");
  const dir = os.tmpdir();
  const chunks = fs.readdirSync(dir)
    .filter((f) => f.startsWith(`vo-align-${stamp}-`) && f.endsWith(".mp3"))
    .sort()
    .map((f) => path.join(dir, f));
  if (chunks.length === 0) throw new Error("ffmpeg audio extract produced no output");

  try {
    const words: WordTiming[] = [];
    const meteredSec = { groq: 0, fallback: 0 };
    let offsetMs = 0;
    let active = 0; // index into providers — advances on failover, never goes back
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunks.length > 1) {
        log(runId, "info", `Transcribing audio for word timings — chunk ${i + 1}/${chunks.length} (${providers[active].name})`, {
          stage: "voiceover",
        });
      }
      let w: WordTiming[];
      for (;;) {
        try {
          // Only the LAST provider in the chain waits out long rate-limit windows;
          // any earlier one fails fast so the chunk moves to the next provider.
          w = await whisperChunk(runId, chunk, providers[active], active === providers.length - 1);
          break;
        } catch (e) {
          if (e instanceof CancelledError || active >= providers.length - 1) throw e;
          const msg = e instanceof Error ? e.message : String(e);
          active++;
          log(runId, "warn", `${providers[active - 1].name} transcription failed (${msg.slice(0, 120)}) — switching to ${providers[active].name}`, {
            stage: "voiceover",
          });
        }
      }
      // Offset by the chunk's REAL duration (not WHISPER_CHUNK_SEC): the last
      // chunk is shorter, and encoder padding makes boundaries approximate.
      const chunkSec = await probeDurationSafe(chunk);
      meteredSec[providers[active].meter] += chunkSec;
      for (const t of w) words.push({ word: t.word, startMs: t.startMs + offsetMs, endMs: t.endMs + offsetMs });
      offsetMs += Math.round(chunkSec * 1000);
    }
    return { words, meteredSec };
  } finally {
    for (const c of chunks) {
      try { fs.unlinkSync(c); } catch {}
    }
  }
}

/** Sleep that a Stop click can interrupt: long quota waits (up to 30 min) would
 *  otherwise keep a cancelled run alive to its next Groq request. */
async function cancellableSleep(runId: string, ms: number): Promise<void> {
  const SLICE_MS = 5_000;
  for (let waited = 0; waited < ms; waited += SLICE_MS) {
    checkCancelled(runId);
    await new Promise((res) => setTimeout(res, Math.min(SLICE_MS, ms - waited)));
  }
  checkCancelled(runId);
}

/** One transcription request against an OpenAI-compatible /audio/transcriptions
 *  endpoint, with retries on rate-limit / transient errors.
 *
 *  `patient` = this is the LAST provider in the chain, so waiting is the only option:
 *  honor long Retry-After windows (a multi-hour upload can trip Groq's
 *  audio-seconds-per-hour quota partway through its chunk sequence — waiting out a
 *  429 is what lets the sequence finish). When another provider remains, waiting is
 *  the WRONG option: fail fast so the chunk moves on instead of sleeping. */
async function whisperChunk(
  runId: string,
  chunkPath: string,
  provider: TranscribeProvider,
  patient: boolean
): Promise<WordTiming[]> {
  const MAX_ATTEMPTS = patient ? 6 : 2;
  let lastErr = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    checkCancelled(runId); // a stopped run must not keep burning quota (or sleep on)
    const fd = new FormData();
    fd.append("file", new Blob([fs.readFileSync(chunkPath)], { type: "audio/mpeg" }), "audio.mp3");
    fd.append("model", provider.model);
    fd.append("response_format", "verbose_json");
    fd.append("timestamp_granularities[]", "word");
    let r: Response;
    try {
      r = await fetch(`${provider.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        body: fd,
        // A 10-min chunk transcribes in ~1 min; a gateway that accepts the upload
        // and then never answers (observed once on v98store) would otherwise hold
        // the run open forever. Timing out lands in the retry/failover path below.
        signal: AbortSignal.timeout(300_000),
      });
    } catch (e) {
      lastErr = `${provider.name} Whisper network error: ${e instanceof Error ? e.message : String(e)}`;
      if (attempt < MAX_ATTEMPTS) {
        await cancellableSleep(runId, patient ? Math.min(15_000 * attempt, 60_000) : 10_000);
        continue;
      }
      throw new Error(lastErr);
    }
    if (!r.ok) {
      lastErr = `${provider.name} Whisper ${r.status}: ${(await r.text()).slice(0, 200)}`;
      // A multiplexing gateway (v98store) can transiently 404 a request it routes to
      // an upstream that lacks the model — observed live 2026-07-28: the same
      // whisper-1 model transcribed the two preceding chunks, then one request got
      // an Anthropic-shaped `not_found_error` back. A retry lands on a different
      // upstream, so 404/408 are transient there, and there is no Retry-After to
      // honor — just back off briefly.
      const misroute = r.status === 404 || r.status === 408;
      if ((r.status === 429 || r.status >= 500 || misroute) && attempt < MAX_ATTEMPTS) {
        // Honor Retry-After when the provider sends it (Groq does on quota 429s). An
        // hourly audio-seconds quota can demand waits far beyond a backoff — a long
        // upload legitimately needs to sit out most of an hour mid-sequence, so the
        // patient cap is 30 min, and the wait is LOGGED so the run never looks frozen.
        // An impatient provider never sleeps more than 20s — failover is cheaper.
        const retryAfterSec = Number(r.headers.get("retry-after"));
        let waitMs = misroute
          ? Math.min(5_000 * attempt, 20_000)
          : Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 1_800_000)
          : Math.min(30_000 * attempt, 120_000);
        if (!patient) {
          if (waitMs > 20_000) throw new Error(lastErr);
          waitMs = Math.min(waitMs, 20_000);
        }
        const why = r.status === 429 ? `${provider.name} rate limit reached` : `${provider.name} error ${r.status}`;
        log(
          runId,
          "warn",
          `${why} — waiting ${Math.round(waitMs / 1000)}s before retry (attempt ${attempt}/${MAX_ATTEMPTS})`,
          { stage: "voiceover" }
        );
        await cancellableSleep(runId, waitMs);
        continue;
      }
      throw new Error(lastErr);
    }
    const j = (await r.json()) as { words?: { word: string; start: number; end: number }[] };
    return (j.words ?? [])
      .map((w) => ({ word: (w.word || "").trim(), startMs: Math.round(w.start * 1000), endMs: Math.round(w.end * 1000) }))
      .filter((w) => w.word.length > 0);
  }
  throw new Error(lastErr || "Groq Whisper exhausted retries");
}

/** Even split of the script's words across the audio duration (no API needed). */
function proportionalWords(script: string, durationSec: number): WordTiming[] {
  const tokens = script.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalMs = Math.max(1, Math.round(durationSec * 1000));
  const per = totalMs / tokens.length;
  return tokens.map((word, i) => ({
    word,
    startMs: Math.round(i * per),
    endMs: Math.round((i + 1) * per),
  }));
}

// ── ElevenLabs request resilience ───────────────────────────────────────────
// A transient ElevenLabs blip (500 service_unavailable / 503 / 429 concurrency
// cap / network drop / timeout) used to throw on the first try and crash the
// whole run at the voiceover stage. We now retry transient failures with
// exponential backoff, and cap concurrent ElevenLabs requests PROCESS-WIDE so
// several simultaneous runs don't exceed the account's per-plan concurrency
// limit. Mirrors the Gemini resilience layer (gemini-models.ts) and the yt-dlp
// limiter (visual-source.ts).

/** Process-global ElevenLabs concurrency cap (shared across ALL concurrent runs).
 *  Memoized; rebuilt only if the setting changes (safe: only changes between runs). */
let elevenlabsLimit: ReturnType<typeof pLimit> | undefined;
let elevenlabsLimitN = -1;
function elevenlabsLimiter(): ReturnType<typeof pLimit> {
  const n = Math.max(1, Math.min(15, Number(getSetting("ELEVENLABS_CONCURRENCY") || "2")));
  if (!elevenlabsLimit || elevenlabsLimitN !== n) {
    elevenlabsLimit = pLimit(n);
    elevenlabsLimitN = n;
  }
  return elevenlabsLimit;
}
/** Requests submitted to the limiter and not yet finished. Counted SYNCHRONOUSLY at
 *  submit time (the limiter runs its callback on a later microtask), so we can tell
 *  up front whether a new request will have to WAIT for a slot. Diagnostic only. */
let elevenlabsSubmitted = 0;
/** Only log queue waits above this — sub-100ms scheduling jitter isn't worth a line. */
const ELEVENLABS_QUEUE_LOG_MS = 100;

/** A 429 (concurrency cap) or any 5xx, plus genuine network drops, are worth a retry;
 *  other 4xx (bad key/voice/request, real quota-exhausted) are permanent.
 *
 *  NOTE: our OWN abort-timeout ("ElevenLabs timeout after Ns") is deliberately NOT retried.
 *  A timeout at our (very generous) ceiling means the generation almost certainly COMPLETED
 *  on ElevenLabs' side — and was BILLED — so re-sending the same chunk just re-charges the
 *  same audio (that was the "it eats my credits when it fails" bug). Fail cleanly instead.
 *  A genuine network timeout surfaces as ETIMEDOUT and DOES retry (it never reached synthesis,
 *  so no charge). */
export function isTransientElevenLabsError(message: string): boolean {
  const status = Number(message.match(/ElevenLabs (\d{3})/)?.[1] ?? 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (status >= 400 && status < 500) return false;
  return /fetch failed|network|ECONNRESET|ETIMEDOUT|terminated/i.test(message);
}

// Very generous per-attempt timeout — effectively "wait until ElevenLabs returns the audio".
// ElevenLabs BILLS on synthesis, not on our receipt, so aborting a STILL-RUNNING generation
// and retrying re-bills the SAME (unused) audio — the client's "it eats my credits when it
// fails". A big multilingual_v2 chunk (~10 min of audio) can take minutes to synthesize +
// download on a slow connection; we wait it out and USE what we paid for. Not infinite: the
// ceiling still exists so a genuinely dead connection can't hang the run forever.
const ELEVENLABS_TIMEOUT_MS = 600_000;

/** ONE /with-timestamps request, bounded by the global limiter + a hard timeout.
 *  Throws `ElevenLabs <status>: <body>` on a non-OK response. Runs the whole
 *  request lifecycle (incl. body read) inside the limiter slot so the slot maps
 *  to a genuinely in-flight ElevenLabs request; backoff sleeps stay OUTSIDE it. */
async function elevenlabsRequestOnce(url: string, body: string, apiKey: string, runId: string): Promise<TimestampsResponse> {
  const limiter = elevenlabsLimiter();
  // Diagnostic: distinguish "ElevenLabs is slow" from "the request was just waiting
  // its turn". If every slot is already taken this request WILL queue — say so up
  // front (counted synchronously so it's accurate), then report how long it actually
  // waited once a slot frees.
  const enqueuedAt = Date.now();
  if (elevenlabsSubmitted >= elevenlabsLimitN) {
    log(runId, "info", "ElevenLabs queue: waiting for available slot...", { stage: "voiceover" });
  }
  elevenlabsSubmitted++;
  try {
    return await limiter(async () => {
      const waitedMs = Date.now() - enqueuedAt;
      if (waitedMs >= ELEVENLABS_QUEUE_LOG_MS) {
        log(runId, "info", `ElevenLabs queue: waited ${(waitedMs / 1000).toFixed(1)}s before sending request.`, { stage: "voiceover" });
      }
      const ctrl = new AbortController();
      const tt = setTimeout(() => ctrl.abort(), ELEVENLABS_TIMEOUT_MS);
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
          body,
          signal: ctrl.signal,
        });
        if (!resp.ok) throw new Error(`ElevenLabs ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
        return (await resp.json()) as TimestampsResponse;
      } catch (e) {
        throw e instanceof Error && e.name === "AbortError" ? new Error(`ElevenLabs timeout after ${ELEVENLABS_TIMEOUT_MS / 1000}s`) : e;
      } finally {
        clearTimeout(tt);
      }
    });
  } finally {
    elevenlabsSubmitted--;
  }
}

/** Retry an ElevenLabs voiceover request on TRANSIENT failures with exponential
 *  backoff + jitter (ELEVENLABS_RETRIES attempts). Permanent errors fail fast with
 *  the original clear message. Returns the parsed response, or throws the last error. */
export async function elevenlabsSynthesize(url: string, body: string, apiKey: string, runId: string, label: string): Promise<TimestampsResponse> {
  const retries = Math.max(0, Math.min(8, Number(getSetting("ELEVENLABS_RETRIES") || "3")));
  const maxAttempts = retries + 1;
  let lastErr = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await elevenlabsRequestOnce(url, body, apiKey, runId);
    } catch (e) {
      lastErr = (e as Error).message;
      if (!isTransientElevenLabsError(lastErr) || attempt === maxAttempts) throw e;
      const backoffMs = 2000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 400); // ~2s, 4s, 8s (+jitter)
      log(runId, "warn", `${label} attempt ${attempt}/${maxAttempts} failed (${lastErr.slice(0, 80)}) — retrying in ${Math.round(backoffMs / 1000)}s`, { stage: "voiceover" });
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw new Error(lastErr || "ElevenLabs request failed");
}

async function synthesizeElevenLabs(
  runId: string,
  script: string,
  outDir: string,
  opts: { voiceOverride?: string | null; speedOverride?: number | null } = {}
): Promise<Voiceover> {
  const apiKey = getSetting("ELEVENLABS_API_KEY");
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY is not set — paste it in /settings.");
  const voiceId = resolveElevenLabsVoiceId(opts.voiceOverride);
  if (!voiceId) throw new Error("No ElevenLabs voice — set ELEVENLABS_VOICE_ID in /settings.");
  const model = getSetting("ELEVENLABS_MODEL") || "eleven_multilingual_v2";

  const chunks = chunkScript(script.trim(), modelCharLimit(model));
  // Log the FULL voice id, where it came from, and which key (fingerprint) is
  // active — "my voice didn't apply" / voice_not_found is only diagnosable if the
  // log says exactly which voice + key actually went to ElevenLabs.
  const voiceSrc = opts.voiceOverride?.trim() ? "run/channel voice" : "global ELEVENLABS_VOICE_ID";
  const keyFp = keyFingerprint(apiKey);
  log(runId, "info", `ElevenLabs voiceover: ${chunks.length} chunk(s), model ${model}, voice ${voiceId} (${voiceSrc}), key ${keyFp}`, { stage: "voiceover" });

  // Preflight ownership check (non-blocking): does the active key's account own this
  // voice? Logged so a wrong-account/HeyGen-id is obvious before the request result.
  const accountVoices = await listElevenLabsVoices(apiKey);
  if (accountVoices) {
    const owned = accountVoices.some((v) => v.id === voiceId);
    log(runId, owned ? "info" : "warn",
      owned
        ? `Voice ${voiceId} is owned by the active ElevenLabs account (${accountVoices.length} voices, key ${keyFp}).`
        : `Voice ${voiceId} is NOT in the active ElevenLabs account's first ${accountVoices.length} voices (key ${keyFp}) — if the request fails, it's a wrong-account or HeyGen id.`,
      { stage: "voiceover" });
  }

  const settings = voiceSettings(opts.speedOverride);
  const chunkPaths: string[] = [];
  const allWords: WordTiming[] = [];
  let offsetMs = 0;

  for (let i = 0; i < chunks.length; i++) {
    checkCancelled(runId); // stop synthesizing further billable chunks once cancelled
    const text = chunks[i].trim();
    if (!text) continue;
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`;
    const reqBody = JSON.stringify({
      text,
      model_id: model,
      ...(Object.keys(settings).length ? { voice_settings: settings } : {}),
    });
    // Retries transient blips (500/503/429/timeout) with backoff and throttles
    // concurrent requests process-wide — a single ElevenLabs hiccup no longer
    // crashes the run, and simultaneous runs queue instead of tripping the plan's
    // concurrency cap. Only the failing chunk retries, so timing/offset and cost
    // metering (below) are untouched.
    let json;
    try {
      json = await elevenlabsSynthesize(url, reqBody, apiKey, runId, `Voiceover chunk ${i + 1}/${chunks.length}`);
    } catch (e) {
      const msg = (e as Error).message;
      // Fail fast with a clear, classified reason on a voice-id rejection.
      if (isVoiceRejection(msg)) throw new Error(await classifyVoiceError(msg, voiceId, apiKey, accountVoices));
      throw e;
    }
    if (!json.audio_base64) throw new Error("ElevenLabs returned no audio");
    // Cost Monitoring — billed per character of synthesized text.
    recordElevenlabs(runId, text.length);

    const chunkPath = path.join(outDir, `voiceover_${String(i).padStart(2, "0")}.mp3`);
    fs.writeFileSync(chunkPath, Buffer.from(json.audio_base64, "base64"));
    chunkPaths.push(chunkPath);

    const align = json.alignment ?? json.normalized_alignment;
    if (align && align.characters?.length) {
      allWords.push(...alignmentToWords(align, offsetMs));
      const lastEnd = align.character_end_times_seconds[align.character_end_times_seconds.length - 1] || 0;
      offsetMs += Math.round(lastEnd * 1000);
    } else {
      // No alignment came back — offset by measured chunk duration so later
      // chunks stay on the global timeline (words for this chunk are lost).
      offsetMs += Math.round((await probeDurationSafe(chunkPath)) * 1000);
      log(runId, "warn", `Chunk ${i} returned no alignment — word timing for it is unavailable`, { stage: "voiceover" });
    }
    log(runId, "info", `Voiceover chunk ${i + 1}/${chunks.length} ok`, { stage: "voiceover" });
  }

  if (chunkPaths.length === 0) throw new Error("ElevenLabs produced no audio");

  // Concatenate chunk MP3s into one voiceover.mp3 (stream copy).
  const outPath = path.join(outDir, "voiceover.mp3");
  if (chunkPaths.length === 1) {
    fs.copyFileSync(chunkPaths[0], outPath);
  } else {
    const listPath = path.join(outDir, "voiceover_concat.txt");
    fs.writeFileSync(
      listPath,
      chunkPaths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"),
      "utf-8"
    );
    const ff = resolveFfmpeg();
    const r = spawnSync(ff, ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outPath], {
      stdio: "pipe",
    });
    if (r.status !== 0) throw new Error(`ffmpeg voiceover concat failed: ${r.stderr?.toString().slice(-300)}`);
    try {
      fs.unlinkSync(listPath);
    } catch {}
  }
  for (const p of chunkPaths) {
    if (p !== outPath) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
  }

  const durationSec = await probeDurationSafe(outPath);
  log(runId, "success", `Voiceover ready: ${durationSec.toFixed(1)}s, ${allWords.length} words timed`, {
    stage: "voiceover",
  });
  return { filePath: outPath, durationSec, words: allWords };
}
