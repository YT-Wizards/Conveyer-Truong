import fs from "node:fs";
import path from "node:path";
import { getSetting } from "../settings";
import { resolveFfmpeg } from "../ffmpeg-bin";
import { log } from "../logger";
import type { Scene } from "./scene-split";
import { createTtsJob, pollJob, downloadJob } from "./labs69";
import { probeDurationSafe } from "./video-assemble";
import { isVoiceRejection, classifyVoiceError } from "./elevenlabs-voices";
import { recordAlgrowTts } from "./cost-ledger";

export interface TtsResult {
  /** Path to the mp3 file. */
  filePath: string;
  /** Audio duration in seconds, measured via ffprobe. */
  durationSec: number;
}

/**
 * Routes `text` to the currently-configured TTS provider, writing the audio
 * to `outPath`. Shared by per-scene (synthesizeScene) and single-shot
 * (synthesizeFullScript) synthesis so adding a provider is a one-place change.
 */
async function dispatchTts(
  runId: string,
  text: string,
  outPath: string,
  options: { voiceOverride?: string | null; provider?: string; speedOverride?: number | null }
): Promise<void> {
  const provider = (options.provider || getSetting("TTS_PROVIDER") || "heygen").toLowerCase();
  if (provider === "heygen") {
    await heygenTts(runId, text, outPath, options.voiceOverride, options.speedOverride);
  } else if (provider === "69labs") {
    await labs69Tts(runId, text, outPath, options.speedOverride);
  } else if (provider === "elevenlabs") {
    await elevenLabs(text, outPath);
  } else if (provider === "openai") {
    await openaiTts(text, outPath);
  } else if (provider === "minimax") {
    await minimaxTts(runId, text, outPath, options.voiceOverride, options.speedOverride);
  } else if (provider === "genaipro") {
    await genaiproTts(runId, text, outPath, options.voiceOverride, options.speedOverride);
  } else if (provider === "algrow") {
    await algrowTts(runId, text, outPath, options.voiceOverride, options.speedOverride);
  } else {
    throw new Error(`Unknown TTS provider: ${provider}`);
  }
}

/**
 * Synthesizes one scene. Supports HeyGen (default for Conveyer Grok), 69labs,
 * ElevenLabs (direct), OpenAI TTS, MiniMax. Each file is sceneN.mp3 in the
 * scene directory.
 *
 * `options.voiceOverride` — when a channel profile sets its own HeyGen voice_id,
 * the pipeline passes it here so that channel's runs use that voice instead of
 * the global HEYGEN_VOICE_ID setting. Empty/null → use the global setting.
 */
export async function synthesizeScene(
  runId: string,
  scene: Scene,
  outDir: string,
  options: { voiceOverride?: string | null } = {}
): Promise<TtsResult> {
  const provider = (getSetting("TTS_PROVIDER") || "heygen").toLowerCase();
  const fileName = `scene_${String(scene.index).padStart(3, "0")}.mp3`;
  const filePath = path.join(outDir, fileName);

  log(runId, "info", `TTS scene #${scene.index} (${provider})`, {
    stage: "tts",
    data: { provider, text: scene.text.slice(0, 80) },
  });

  await dispatchTts(runId, scene.text, filePath, options);

  // Real audio duration via ffprobe (falls back to a file-size estimate if
  // ffprobe is unavailable). This value feeds the run log and library manifest.
  const durationSec = await probeDurationSafe(filePath);

  log(runId, "success", `TTS done: ${fileName} (${durationSec.toFixed(1)}s)`, {
    stage: "tts",
  });
  return { filePath, durationSec };
}

/**
 * Single-shot: synthesize the WHOLE concatenated script in one TTS call.
 *
 * Used by single-shot TTS mode (tts-align.ts) so the voiceover flows as one
 * continuous performance — no per-scene intonation arcs to stitch and no
 * audible boundaries every 4-6 seconds. Bull Network's reproduction showed
 * that a single full-script call sounds fluid where 14 per-scene calls
 * stitched together sound choppy.
 */
export async function synthesizeFullScript(
  runId: string,
  text: string,
  outPath: string,
  options: { voiceOverride?: string | null; provider?: string; speedOverride?: number | null } = {}
): Promise<TtsResult> {
  const provider = (options.provider || getSetting("TTS_PROVIDER") || "heygen").toLowerCase();
  log(runId, "info", `TTS full script (${provider}, ${text.length} chars)`, {
    stage: "tts",
  });

  // MiniMax T2A v2 has a per-call character cap (~10K). For long scripts we
  // chunk at sentence boundaries, synthesise each chunk separately, then
  // concat the mp3s with ffmpeg. The voice stays the same across chunks
  // (same voice_id), so the perceived intonation arcs are merely 4-5 instead
  // of N-scenes — still vastly more fluid than per-scene TTS.
  // Algrow accepts far bigger scripts per job (Stealth: 45k chars on Professional,
  // auto-chunked upstream at ~1.9k boundaries), so one job covers most scripts —
  // fewer jobs also means fewer hits on its 30 RPM / concurrent-job caps.
  // MiniMax chunks smaller than the others: its call is SYNCHRONOUS, and Node's
  // fetch aborts after 300s without response headers ("fetch failed"). A 4351-char
  // single call was observed to blow that deadline through the v98store gateway;
  // ~2k chars (~2 min of audio) completes with wide margin.
  const MAX_CHARS =
    provider === "algrow" ? 40_000 : provider === "minimax" ? 2000 : 4500;
  if (text.length > MAX_CHARS) {
    const sentences = text.match(/[^.!?]+[.!?]+\s*/g) ?? [text];
    const chunks: string[] = [];
    let cur = "";
    for (const s of sentences) {
      if ((cur + s).length > MAX_CHARS && cur) {
        chunks.push(cur);
        cur = s;
      } else {
        cur += s;
      }
    }
    if (cur) chunks.push(cur);

    log(runId, "info", `Long script — chunking into ${chunks.length} TTS calls`, {
      stage: "tts",
    });

    const chunkPaths: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkPath = outPath.replace(/\.mp3$/i, `__chunk${String(i).padStart(2, "0")}.mp3`);
      log(runId, "info", `TTS chunk ${i + 1}/${chunks.length} (${chunks[i].length} chars)`, {
        stage: "tts",
      });
      await dispatchTts(runId, chunks[i], chunkPath, options);
      chunkPaths.push(chunkPath);
      // Throttle between chunks to stay under MiniMax TPM (tokens-per-minute).
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 15_000));
      }
    }

    // Concat with ffmpeg concat demuxer + stream copy (no re-encode).
    const concatListPath = outPath.replace(/\.mp3$/i, `__concat.txt`);
    const listLines = chunkPaths
      .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
      .join("\n");
    fs.writeFileSync(concatListPath, listLines + "\n", "utf-8");
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(
      resolveFfmpeg(),
      ["-y", "-f", "concat", "-safe", "0", "-i", concatListPath, "-c", "copy", outPath],
      { stdio: "pipe" }
    );
    if (r.status !== 0) {
      throw new Error(
        `ffmpeg concat failed (rc=${r.status}): ${r.stderr?.toString().slice(-300)}`
      );
    }
    for (const p of chunkPaths) {
      try { fs.unlinkSync(p); } catch {}
    }
    try { fs.unlinkSync(concatListPath); } catch {}
  } else {
    await dispatchTts(runId, text, outPath, options);
  }

  const durationSec = await probeDurationSafe(outPath);
  log(
    runId,
    "success",
    `TTS full script done: ${path.basename(outPath)} (${durationSec.toFixed(1)}s)`,
    { stage: "tts" }
  );
  return { filePath: outPath, durationSec };
}

async function labs69Tts(runId: string, text: string, outPath: string, speedOverride?: number | null) {
  const voiceId = getSetting("TTS_VOICE_ID") || "en-US-GuyNeural";
  const voiceProviderRaw = (getSetting("TTS_VOICE_PROVIDER") || "edgetts").toLowerCase();
  const voiceProvider =
    voiceProviderRaw === "elevenlabs" || voiceProviderRaw === "edgetts" || voiceProviderRaw === "voice-clone"
      ? (voiceProviderRaw as "elevenlabs" | "edgetts" | "voice-clone")
      : "edgetts";
  const modelId = getSetting("TTS_MODEL") || undefined;
  const splitTypeRaw = (getSetting("TTS_SPLIT_TYPE") || "smart").toLowerCase();
  const splitType =
    splitTypeRaw === "paragraphs" || splitTypeRaw === "max_length"
      ? (splitTypeRaw as "smart" | "paragraphs" | "max_length")
      : "smart";

  // ElevenLabs-specific fine-tuning
  const voiceSettings: {
    stability?: number;
    similarityBoost?: number;
    speed?: number;
    style?: number;
    useSpeakerBoost?: boolean;
  } = {};
  if (voiceProvider === "elevenlabs") {
    const stability = parseFloatOr(getSetting("TTS_STABILITY"), NaN);
    const similarity = parseFloatOr(getSetting("TTS_SIMILARITY_BOOST"), NaN);
    const speed = speedOverride ?? parseFloatOr(getSetting("TTS_SPEED"), NaN);
    const style = parseFloatOr(getSetting("TTS_STYLE"), NaN);
    const speakerBoost = getSetting("TTS_USE_SPEAKER_BOOST");

    if (!Number.isNaN(stability)) voiceSettings.stability = clamp(stability, 0, 1);
    if (!Number.isNaN(similarity)) voiceSettings.similarityBoost = clamp(similarity, 0, 1);
    if (!Number.isNaN(speed)) voiceSettings.speed = clamp(speed, 0.7, 1.2);
    if (!Number.isNaN(style)) voiceSettings.style = clamp(style, 0, 1);
    if (speakerBoost === "1") voiceSettings.useSpeakerBoost = true;
    else if (speakerBoost === "0") voiceSettings.useSpeakerBoost = false;
  }

  // Auto-pause — stops TTS from rushing through sentence ends
  const autoPauseEnabled = getSetting("TTS_AUTO_PAUSE") === "1";
  const autoPauseDuration = parseFloatOr(getSetting("TTS_PAUSE_DURATION"), NaN);
  const autoPauseFrequency = parseFloatOr(getSetting("TTS_PAUSE_FREQUENCY"), NaN);

  const jobId = await createTtsJob({
    text,
    voiceId,
    voiceProvider,
    modelId,
    splitType,
    voiceSettings,
    autoPauseEnabled,
    autoPauseDuration: !Number.isNaN(autoPauseDuration) ? clamp(autoPauseDuration, 0.1, 30) : undefined,
    autoPauseFrequency: !Number.isNaN(autoPauseFrequency) ? clamp(autoPauseFrequency, 1, 100) : undefined,
    runId,
  });
  log(runId, "debug", `69labs TTS job ${jobId.slice(0, 8)}… (${voiceProvider}/${voiceId}, speed=${voiceSettings.speed ?? "default"}, pause=${autoPauseEnabled ? `${autoPauseDuration}s` : "off"})`, { stage: "tts" });
  await pollJob("tts", jobId, runId, "tts");
  await downloadJob("tts", jobId, outPath);
}

function parseFloatOr(s: string, fallback: number): number {
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}
function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * HeyGen TTS — primary provider for Conveyer Grok.
 *
 * The VA picks (or clones) a voice once in the HeyGen dashboard → gets a
 * voice_id → user pastes it into /settings (HEYGEN_VOICE_ID). For every scene
 * the pipeline calls HeyGen with text + voice_id → gets back an mp3.
 *
 * Endpoint: `POST https://api.heygen.com/v3/voices/speech` (current v3 API)
 *   Body: { voice_id, text, locale?, speed?, pitch? }
 *   Auth: X-Api-Key header
 *   Response: may return either direct audio bytes (Content-Type: audio/*) OR
 *             JSON like { data: { audio_url: "..." } } — we handle both.
 *
 * Fallback: if v3 returns 404 on the user's plan, we retry on the legacy
 * `POST /v1/audio/text_to_speech` endpoint with the same body shape.
 * (HeyGen has shuffled this across API versions; both endpoints currently exist.)
 */
async function heygenTts(
  runId: string,
  text: string,
  outPath: string,
  voiceOverride?: string | null,
  speedOverride?: number | null
) {
  const apiKey = getSetting("HEYGEN_API_KEY");
  if (!apiKey) throw new Error("HEYGEN_API_KEY is not set — paste it in /settings");
  // A channel profile's voice_id (voiceOverride) wins over the global setting.
  const voiceId =
    voiceOverride && voiceOverride.trim().length > 0
      ? voiceOverride.trim()
      : getSetting("HEYGEN_VOICE_ID");
  if (!voiceId)
    throw new Error(
      "No HeyGen voice_id available — set HEYGEN_VOICE_ID in /settings, or add a voice_id to the channel profile in /prompts"
    );

  // Optional speed control — a per-channel speed override (studio) wins over the global TTS_SPEED (clamped to HeyGen's 0.5–1.5).
  const speedSetting = speedOverride ?? parseFloat(getSetting("TTS_SPEED"));
  const speed = Number.isFinite(speedSetting)
    ? Math.max(0.5, Math.min(1.5, speedSetting))
    : undefined;

  const body: Record<string, unknown> = { voice_id: voiceId, text };
  if (speed !== undefined) body.speed = speed;

  const tryEndpoint = async (url: string): Promise<Response> =>
    fetch(url, {
      method: "POST",
      headers: {
        "X-Api-Key": apiKey,
        "Content-Type": "application/json",
        // Hint that we'd happily take raw audio back if the server prefers streaming
        Accept: "audio/mpeg, audio/wav, application/json",
      },
      body: JSON.stringify(body),
    });

  // Primary: v3. Fall back to legacy v1 if v3 fails for any of the known
  // "voice engine mismatch" reasons:
  //   - 404 (endpoint not enabled on the user's plan)
  //   - 400 with "VoiceProvider.STARFISH" / "not supported" (the voice_id is
  //     bound to an engine that /v3/voices/speech can't serve — common for
  //     stock or cloned voices that only legacy /v1 supports)
  let resp = await tryEndpoint("https://api.heygen.com/v3/voices/speech");

  if (!resp.ok) {
    // Peek at the error message without consuming the stream
    const errBodyV3 = await resp.text();
    const shouldFallback =
      resp.status === 404 ||
      (resp.status === 400 &&
        /voiceprovider|voice engine|not supported|invalid voice/i.test(errBodyV3));
    if (shouldFallback) {
      log(
        runId,
        "debug",
        `HeyGen v3 returned ${resp.status} (${errBodyV3.slice(0, 120)}) — falling back to /v1/audio/text_to_speech`,
        { stage: "tts" }
      );
      resp = await tryEndpoint("https://api.heygen.com/v1/audio/text_to_speech");
    } else {
      throw new Error(`HeyGen TTS ${resp.status}: ${errBodyV3.slice(0, 300)}`);
    }
  }

  if (!resp.ok) {
    const errBody = await resp.text();
    // Specifically diagnose the STARFISH avatar-voice case so the user knows
    // they need a different voice_id, not a code fix.
    if (
      resp.status === 400 &&
      /VoiceProvider\.STARFISH|starfish/i.test(errBody)
    ) {
      throw new Error(
        `HeyGen TTS rejected your voice_id — it appears to be a STARFISH (avatar / streaming-only) voice, not a standalone TTS voice. ` +
          `Open HeyGen dashboard → Voices (NOT Avatars / Streaming Avatars), pick a voice powered by ElevenLabs or Panda engine, copy that voice_id into /settings → HEYGEN_VOICE_ID, and re-run. ` +
          `Raw error: ${errBody.slice(0, 200)}`
      );
    }
    throw new Error(`HeyGen TTS ${resp.status}: ${errBody.slice(0, 300)}`);
  }

  // Two response shapes possible:
  // (a) raw audio bytes (Content-Type: audio/mpeg or audio/wav) — write to disk directly
  // (b) JSON wrapper { data: { audio_url } } — download from the URL
  const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("audio/") || contentType === "application/octet-stream") {
    const buf = Buffer.from(await resp.arrayBuffer());
    fs.writeFileSync(outPath, buf);
    log(runId, "debug", `HeyGen TTS (raw audio, ${buf.length} bytes, voice=${voiceId.slice(0, 8)}…)`, {
      stage: "tts",
    });
    return;
  }

  // JSON path — try common audio_url field names
  const json = (await resp.json()) as {
    data?: { audio_url?: string; url?: string; audioUrl?: string };
    audio_url?: string;
    audioUrl?: string;
    url?: string;
  };
  const audioUrl =
    json.data?.audio_url ?? json.data?.url ?? json.data?.audioUrl ?? json.audio_url ?? json.audioUrl ?? json.url;
  if (!audioUrl) {
    throw new Error(
      `HeyGen TTS returned no audio_url. Payload: ${JSON.stringify(json).slice(0, 300)}`
    );
  }

  log(runId, "debug", `HeyGen TTS audio_url ready (voice=${voiceId.slice(0, 8)}…) — downloading`, { stage: "tts" });

  const audioResp = await fetch(audioUrl);
  if (!audioResp.ok) {
    throw new Error(`Failed to download HeyGen audio: ${audioResp.status} ${audioResp.statusText}`);
  }
  fs.writeFileSync(outPath, Buffer.from(await audioResp.arrayBuffer()));
}

async function elevenLabs(text: string, outPath: string) {
  const apiKey = getSetting("ELEVENLABS_API_KEY");
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY is not set");
  const voiceId = getSetting("TTS_VOICE_ID") || "21m00Tcm4TlvDq8ikWAM";
  const model = getSetting("TTS_MODEL") || "eleven_multilingual_v2";

  const resp = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, model_id: model }),
    }
  );

  if (!resp.ok) {
    const raw = `ElevenLabs ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
    // Same classification as the studio path: never emit a bare voice_not_found —
    // say whether it's a HeyGen id, a wrong-account/stale key, or otherwise invalid.
    if (isVoiceRejection(raw)) throw new Error(await classifyVoiceError(raw, voiceId, apiKey));
    throw new Error(raw);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
}

/**
 * MiniMax T2A v2 — cheap, high-quality TTS provider (excellent voice cloning).
 *
 * Two transports, chosen by MINIMAX_BASE_URL:
 *   • NATIVE (MINIMAX_BASE_URL empty, the default):
 *       POST https://api.minimax.io/v1/t2a_v2?GroupId={group_id}
 *       Auth is a real MiniMax key; MINIMAX_GROUP_ID is REQUIRED (URL query).
 *   • GATEWAY (MINIMAX_BASE_URL set, e.g. https://v98store.com):
 *       POST {base}/minimax/v1/t2a_v2   — NO GroupId (the gateway injects
 *       MiniMax credentials), auth is the gateway key. Verified 2026-07-27:
 *       the gateway proxies MiniMax's native T2A verbatim — same request body,
 *       same `{ data: { audio: "<hex>" }, base_resp }` response.
 *
 * Both share ONE request body + response decode below; only the URL and the
 * GroupId requirement differ. A trailing `/` or `/v1` on the base is stripped so
 * both `https://v98store.com` and `https://v98store.com/v1` resolve correctly.
 *
 *   Headers: Authorization: Bearer {api_key}, Content-Type: application/json
 *   Body: { model, text, voice_setting: { voice_id, speed, vol, pitch },
 *           audio_setting: { sample_rate, bitrate, format } }
 *   Response: { data: { audio: "<hex_string>", ... }, base_resp: {...} }
 *
 * The audio comes back as a HEX-encoded string in the JSON response — we
 * decode it to bytes and write directly to disk.
 *
 * voiceOverride: per-channel voice_id from the channel profile (wins over
 * the global MINIMAX_VOICE_ID setting).
 */
async function minimaxTts(
  runId: string,
  text: string,
  outPath: string,
  voiceOverride?: string | null,
  speedOverride?: number | null
) {
  const apiKey = getSetting("MINIMAX_API_KEY");
  if (!apiKey) throw new Error("MINIMAX_API_KEY is not set — paste it in /settings");

  // Gateway (e.g. v98store) vs native MiniMax. A non-empty MINIMAX_BASE_URL routes
  // through the gateway's `/minimax/v1/t2a_v2` proxy (no GroupId); empty = native
  // api.minimax.io (GroupId required). Strip a trailing `/` or `/v1` so both
  // `https://v98store.com` and `https://v98store.com/v1` work.
  const gatewayBase = (getSetting("MINIMAX_BASE_URL") || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
  const groupId = getSetting("MINIMAX_GROUP_ID");
  if (!gatewayBase && !groupId)
    throw new Error(
      "MINIMAX_GROUP_ID is not set — paste it in /settings (or set MINIMAX_BASE_URL to use a gateway like v98store)"
    );
  const voiceId =
    voiceOverride && voiceOverride.trim().length > 0
      ? voiceOverride.trim()
      : getSetting("MINIMAX_VOICE_ID");
  if (!voiceId)
    throw new Error(
      "No MiniMax voice_id available — set MINIMAX_VOICE_ID in /settings, or add a voice_id to the channel profile in /prompts"
    );
  const model = getSetting("MINIMAX_MODEL") || "speech-02-hd";

  // Optional speed control — a per-channel speed override (studio) wins over the global TTS_SPEED (MiniMax accepts 0.5–2.0).
  const speedSetting = speedOverride ?? parseFloat(getSetting("TTS_SPEED"));
  const speed = Number.isFinite(speedSetting)
    ? Math.max(0.5, Math.min(2.0, speedSetting))
    : 1.0;

  const url = gatewayBase
    ? `${gatewayBase}/minimax/v1/t2a_v2`
    : `https://api.minimax.io/v1/t2a_v2?GroupId=${encodeURIComponent(groupId)}`;
  const body = {
    model,
    text,
    stream: false,
    voice_setting: {
      voice_id: voiceId,
      speed,
      vol: 1.0,
      pitch: 0,
    },
    audio_setting: {
      sample_rate: 32000,
      bitrate: 128000,
      format: "mp3",
      channel: 1,
    },
  };

  // Retry transparently on MiniMax rate-limit / transient errors.
  // 1039 = TPM (tokens-per-minute) exceeded — common when sending consecutive
  // chunks of a long script. Wait 60s and retry, up to 8 attempts (~8 min).
  const RETRYABLE_CODES = [1039, 1027, 1042, 2049];
  const MAX_RETRIES = 8;
  let audioHex: string | undefined;
  let lastErr: string = "";

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // Network-level failure ("fetch failed"): connection reset, DNS, the
      // machine sleeping mid-request, or Node's 300s no-response deadline.
      // These are transient — retry instead of crashing the run.
      lastErr = `MiniMax TTS network error: ${e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e)}`;
      if (attempt < MAX_RETRIES) {
        const waitMs = Math.min(30_000 * attempt, 120_000);
        log(runId, "warn", `${lastErr} — waiting ${Math.round(waitMs / 1000)}s then retrying (${attempt}/${MAX_RETRIES})`, { stage: "tts" });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(lastErr);
    }

    if (!resp.ok) {
      const errBody = await resp.text();
      // HTTP 429 from MiniMax = also rate limit, retry
      if (resp.status === 429 && attempt < MAX_RETRIES) {
        const waitMs = Math.min(60_000 * attempt, 180_000);
        log(runId, "warn", `MiniMax HTTP 429 — waiting ${Math.round(waitMs/1000)}s then retrying (${attempt}/${MAX_RETRIES})`, { stage: "tts" });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(`MiniMax TTS ${resp.status}: ${errBody.slice(0, 300)}`);
    }

    const json = (await resp.json()) as {
      data?: { audio?: string; status?: number };
      base_resp?: { status_code?: number; status_msg?: string };
    };

    const code = json.base_resp?.status_code;
    if (code && code !== 0) {
      lastErr = `MiniMax TTS error ${code}: ${json.base_resp?.status_msg ?? "unknown"}`;
      if (RETRYABLE_CODES.includes(code) && attempt < MAX_RETRIES) {
        const waitMs = Math.min(60_000 * attempt, 180_000);
        log(runId, "warn", `${lastErr} — waiting ${Math.round(waitMs/1000)}s then retrying (${attempt}/${MAX_RETRIES})`, { stage: "tts" });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(lastErr);
    }

    audioHex = json.data?.audio;
    if (!audioHex) {
      throw new Error(`MiniMax TTS returned no audio. Payload: ${JSON.stringify(json).slice(0, 300)}`);
    }
    break;
  }

  if (!audioHex) throw new Error(lastErr || "MiniMax TTS exhausted retries");

  const buf = Buffer.from(audioHex, "hex");
  fs.writeFileSync(outPath, buf);

  log(runId, "debug", `MiniMax TTS (${buf.length} bytes, voice=${voiceId.slice(0, 16)}…)`, {
    stage: "tts",
  });
}

/**
 * GenAIPro Labs TTS — an ElevenLabs reseller exposed through an ASYNC task API.
 *
 * Flow mirrors the 69labs create→poll→download shape, but against GenAIPro's own
 * base URL + bearer auth (the labs69 client is hardwired to 69labs, so this is
 * self-contained here):
 *   1. POST /labs/task           → { task_id }
 *   2. GET  /labs/task/{task_id} → poll until status === "completed"; `result`
 *                                  is an HTTPS mp3 URL
 *   3. download that URL to outPath
 *
 * `model_id` values are ElevenLabs model names (eleven_multilingual_v2, etc.).
 * Voice tuning reuses the shared TTS_* settings (speed/style/similarity/
 * stability/speaker-boost) — same knobs the 69labs ElevenLabs path uses — so no
 * GenAIPro-specific tuning UI is needed. No word timestamps are returned here;
 * the voiceover lane recovers them via Groq Whisper / proportional split.
 *
 * voiceOverride: per-channel voice_id from the channel profile (wins over the
 * global GENAIPRO_VOICE_ID setting).
 */
async function genaiproTts(
  runId: string,
  text: string,
  outPath: string,
  voiceOverride?: string | null,
  speedOverride?: number | null
) {
  const apiKey = getSetting("GENAIPRO_API_KEY");
  if (!apiKey) throw new Error("GENAIPRO_API_KEY is not set — paste it in /settings");
  const voiceId =
    voiceOverride && voiceOverride.trim().length > 0
      ? voiceOverride.trim()
      : getSetting("GENAIPRO_VOICE_ID");
  if (!voiceId)
    throw new Error(
      "No GenAIPro voice_id available — set GENAIPRO_VOICE_ID in /settings, or add a voice_id to the channel profile in /prompts"
    );
  const modelId = getSetting("GENAIPRO_MODEL") || "eleven_multilingual_v2";

  const BASE = "https://genaipro.io/api/v1";
  const authHeaders = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  // Build the request body. Voice tuning reuses the shared TTS_* settings (the
  // same fine-tuning the ElevenLabs paths read), each only sent when set.
  // `speed` is MANDATORY for GenAIPro and must be in 0.7–1.2 — the API rejects a
  // missing/out-of-range value ("Speed must be between 0.7 and 1.2"), so we
  // always send one, defaulting to a neutral 1.0 when TTS_SPEED is unset.
  const body: Record<string, unknown> = { input: text, voice_id: voiceId, model_id: modelId };
  body.speed = clamp(speedOverride ?? parseFloatOr(getSetting("TTS_SPEED"), 1.0), 0.7, 1.2);
  const style = parseFloatOr(getSetting("TTS_STYLE"), NaN);
  if (!Number.isNaN(style)) body.style = clamp(style, 0, 1);
  const similarity = parseFloatOr(getSetting("TTS_SIMILARITY_BOOST"), NaN);
  if (!Number.isNaN(similarity)) body.similarity = clamp(similarity, 0, 1);
  const stability = parseFloatOr(getSetting("TTS_STABILITY"), NaN);
  if (!Number.isNaN(stability)) body.stability = clamp(stability, 0, 1);
  const speakerBoost = getSetting("TTS_USE_SPEAKER_BOOST");
  if (speakerBoost === "1") body.use_speaker_boost = true;
  else if (speakerBoost === "0") body.use_speaker_boost = false;

  // 1) Create the task.
  const createResp = await fetch(`${BASE}/labs/task`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(body),
  });
  if (!createResp.ok) {
    throw new Error(`GenAIPro create ${createResp.status}: ${(await createResp.text()).slice(0, 300)}`);
  }
  const created = (await createResp.json()) as {
    task_id?: string;
    id?: string;
    data?: { task_id?: string; id?: string };
  };
  const taskId = created.task_id ?? created.id ?? created.data?.task_id ?? created.data?.id;
  if (!taskId) {
    throw new Error(`GenAIPro create returned no task_id. Payload: ${JSON.stringify(created).slice(0, 300)}`);
  }
  log(runId, "debug", `GenAIPro TTS task ${String(taskId).slice(0, 8)}… (${modelId}/${voiceId.slice(0, 8)}…)`, {
    stage: "tts",
  });

  // 2) Poll until completed. 8-min ceiling matches the 69labs poller.
  const POLL_INTERVAL_MS = 2500;
  const POLL_MAX_MS = 8 * 60 * 1000;
  const start = Date.now();
  let audioUrl: string | undefined;
  while (true) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const pollResp = await fetch(`${BASE}/labs/task/${encodeURIComponent(String(taskId))}`, {
      headers: authHeaders,
    });
    if (!pollResp.ok) {
      if (pollResp.status === 429) continue; // transient — keep polling
      throw new Error(`GenAIPro poll ${pollResp.status}: ${(await pollResp.text()).slice(0, 200)}`);
    }
    const j = (await pollResp.json()) as {
      status?: string;
      result?: string;
      url?: string;
      error?: string;
      message?: string;
      data?: { status?: string; result?: string; url?: string };
    };
    const status = (j.status ?? j.data?.status ?? "").toLowerCase();
    if (status === "completed" || status === "success" || status === "done") {
      audioUrl = j.result ?? j.url ?? j.data?.result ?? j.data?.url;
      if (!audioUrl) {
        throw new Error(`GenAIPro task completed but returned no audio URL. Payload: ${JSON.stringify(j).slice(0, 300)}`);
      }
      break;
    }
    if (status === "failed" || status === "error" || status === "cancelled") {
      throw new Error(`GenAIPro task ${taskId} ${status}${j.error || j.message ? `: ${j.error ?? j.message}` : ""}`);
    }
    if (Date.now() - start > POLL_MAX_MS) {
      throw new Error(`GenAIPro task ${taskId} exceeded ${POLL_MAX_MS / 1000}s polling timeout`);
    }
  }

  // 3) Download the finished mp3.
  const audioResp = await fetch(audioUrl, { redirect: "follow" });
  if (!audioResp.ok) {
    throw new Error(`GenAIPro download failed: ${audioResp.status} ${audioResp.statusText}`);
  }
  const buf = Buffer.from(await audioResp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
  log(runId, "debug", `GenAIPro TTS (${buf.length} bytes, voice=${voiceId.slice(0, 8)}…)`, { stage: "tts" });
}

/**
 * Algrow TTS (algrow.online) — async job API with Stealth voice cloning.
 *
 * Flow mirrors GenAIPro's create→poll→download shape:
 *   1. POST /api/generate-simple (multipart form) → { job_id }
 *   2. GET  /api/job-status/{job_id} → poll every 2.5s until "completed"/"failed";
 *      completion carries `audio_url` (permanent CDN mp3)
 *   3. download audio_url to outPath
 *
 * The Algrow-side engine is a SECOND axis (ALGROW_TTS_ENGINE): `stealth` (default —
 * the only engine that serves the operator's cloned Stealth voices), `elevenlabs`
 * (reseller; reuses the shared TTS_* fine-tuning) or `minimax`. Per the docs each
 * engine reads a disjoint parameter set, so we only send what the chosen engine uses.
 * No word timestamps are returned; the voiceover lane recovers them via Groq
 * Whisper / proportional split, same as every other non-ElevenLabs provider.
 *
 * voiceOverride: per-channel voice_id from the channel profile (wins over the
 * global ALGROW_VOICE_ID setting) — one cloned voice per channel.
 */
async function algrowTts(
  runId: string,
  text: string,
  outPath: string,
  voiceOverride?: string | null,
  speedOverride?: number | null
) {
  const apiKey = getSetting("ALGROW_API_KEY");
  if (!apiKey) throw new Error("ALGROW_API_KEY is not set — paste it in /settings (Algrow dashboard → Settings → API Keys)");
  const voiceId =
    voiceOverride && voiceOverride.trim().length > 0
      ? voiceOverride.trim()
      : getSetting("ALGROW_VOICE_ID");
  if (!voiceId)
    throw new Error(
      "No Algrow voice_id available — set ALGROW_VOICE_ID in /settings (a Stealth voice_id, e.g. one of your clones), or add a voice_id to the channel profile"
    );
  const engineRaw = (getSetting("ALGROW_TTS_ENGINE") || "stealth").toLowerCase();
  const engine = engineRaw === "elevenlabs" || engineRaw === "minimax" ? engineRaw : "stealth";

  const BASE = "https://api.algrow.online";
  const authHeader = { Authorization: `Bearer ${apiKey}` };
  const speed = speedOverride ?? parseFloatOr(getSetting("TTS_SPEED"), NaN);

  const fd = new FormData();
  fd.append("script", text);
  fd.append("voice_id", voiceId);
  fd.append("provider", engine);
  if (engine === "stealth") {
    const stealthModel = getSetting("ALGROW_STEALTH_MODEL").trim();
    if (stealthModel === "2.0") fd.append("stealth_model", "2.0");
    if (!Number.isNaN(speed)) fd.append("speaking_rate", String(clamp(speed, 0.5, 2.0)));
  } else if (engine === "elevenlabs") {
    // Reuses the shared TTS_* fine-tuning, same knobs as the other ElevenLabs paths.
    const model = getSetting("TTS_MODEL").trim();
    if (model) fd.append("model_id", model);
    const stability = parseFloatOr(getSetting("TTS_STABILITY"), NaN);
    if (!Number.isNaN(stability)) fd.append("stability", String(clamp(stability, 0, 1)));
    const similarity = parseFloatOr(getSetting("TTS_SIMILARITY_BOOST"), NaN);
    if (!Number.isNaN(similarity)) fd.append("similarity_boost", String(clamp(similarity, 0, 1)));
    const style = parseFloatOr(getSetting("TTS_STYLE"), NaN);
    if (!Number.isNaN(style)) fd.append("style", String(clamp(style, 0, 1)));
    if (!Number.isNaN(speed)) fd.append("speed", String(clamp(speed, 0.7, 1.2)));
  } else {
    // minimax: cloned-on-Algrow voices only; min 200 chars enforced upstream.
    if (!Number.isNaN(speed)) fd.append("speed", String(clamp(speed, 0.5, 2.0)));
  }

  // 1) Submit the job. 429 = per-minute rate cap or the plan's concurrent-job cap —
  // both clear on their own, so wait and resubmit instead of failing the run.
  const CREATE_RETRIES = 6;
  let jobId: string | undefined;
  for (let attempt = 1; ; attempt++) {
    const createResp = await fetch(`${BASE}/api/generate-simple`, { method: "POST", headers: authHeader, body: fd });
    if (createResp.status === 429 && attempt <= CREATE_RETRIES) {
      const waitMs = Math.min(20_000 * attempt, 60_000);
      log(runId, "warn", `Algrow 429 (rate/concurrency cap) — waiting ${Math.round(waitMs / 1000)}s then retrying (${attempt}/${CREATE_RETRIES})`, { stage: "tts" });
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!createResp.ok) {
      throw new Error(`Algrow create ${createResp.status}: ${(await createResp.text()).slice(0, 300)}`);
    }
    const created = (await createResp.json()) as { job_id?: string };
    jobId = created.job_id;
    if (!jobId) throw new Error(`Algrow create returned no job_id. Payload: ${JSON.stringify(created).slice(0, 300)}`);
    break;
  }
  log(runId, "debug", `Algrow TTS job ${jobId.slice(0, 8)}… (${engine}/${voiceId.slice(0, 24)})`, { stage: "tts" });

  // 2) Poll until completed (docs: every 2–3s; typical 3–15s, big scripts longer).
  // 30-min ceiling: a measured MiniMax-clone job took ~10 min for a 290-char clip
  // (first-use activation), so the docs' typical time can't be trusted as a bound.
  const POLL_INTERVAL_MS = 2500;
  const POLL_MAX_MS = 30 * 60 * 1000;
  const start = Date.now();
  let audioUrl: string | undefined;
  while (true) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const pollResp = await fetch(`${BASE}/api/job-status/${encodeURIComponent(jobId)}`, { headers: authHeader });
    if (!pollResp.ok) {
      if (pollResp.status === 429) continue; // transient — keep polling
      throw new Error(`Algrow poll ${pollResp.status}: ${(await pollResp.text()).slice(0, 200)}`);
    }
    const j = (await pollResp.json()) as {
      status?: string;
      audio_url?: string;
      error?: string;
      error_message?: string;
    };
    const status = (j.status ?? "").toLowerCase();
    if (status === "completed") {
      audioUrl = j.audio_url;
      if (!audioUrl) throw new Error(`Algrow job completed but returned no audio_url. Payload: ${JSON.stringify(j).slice(0, 300)}`);
      break;
    }
    if (status === "failed") {
      throw new Error(`Algrow TTS job ${jobId} failed: ${j.error_message ?? j.error ?? "unknown error"}`);
    }
    if (Date.now() - start > POLL_MAX_MS) {
      throw new Error(`Algrow TTS job ${jobId} exceeded ${POLL_MAX_MS / 1000}s polling timeout`);
    }
  }

  // 3) Download the finished mp3.
  const audioResp = await fetch(audioUrl, { redirect: "follow" });
  if (!audioResp.ok) {
    throw new Error(`Algrow download failed: ${audioResp.status} ${audioResp.statusText}`);
  }
  const buf = Buffer.from(await audioResp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
  // Cost Monitoring — Algrow deducts TTS credits only after successful completion,
  // so meter here (after the job finished), by script characters.
  recordAlgrowTts(runId, text.length);
  log(runId, "debug", `Algrow TTS (${buf.length} bytes, ${engine}, voice=${voiceId.slice(0, 24)})`, { stage: "tts" });
}

async function openaiTts(text: string, outPath: string) {
  const apiKey = getSetting("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  const model = getSetting("TTS_MODEL") || "gpt-4o-mini-tts";
  const voice = getSetting("TTS_VOICE_ID") || "alloy";

  const resp = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, voice, input: text, format: "mp3" }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`OpenAI TTS ${resp.status}: ${body.slice(0, 300)}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
}
