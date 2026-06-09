import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getSetting } from "../settings";
import { log } from "../logger";
import { probeDurationSafe } from "./video-assemble";

/**
 * ElevenLabs full-script voiceover WITH word timings.
 *
 * Patrice's narration is one continuous ElevenLabs performance over the whole
 * script. We use the `/with-timestamps` endpoint so we get per-character timing
 * in the SAME call — no separate Whisper pass — and fold characters into words.
 * Long scripts are chunked at sentence boundaries (model char limit) and each
 * chunk's timings are offset by the cumulative audio duration so the word list
 * is one global timeline. See docs/PATRICE-DESIGN.md.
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

function voiceSettings(): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  const num = (k: string) => {
    const n = parseFloat(getSetting(k as Parameters<typeof getSetting>[0]));
    return Number.isFinite(n) ? n : NaN;
  };
  const stability = num("TTS_STABILITY");
  const similarity = num("TTS_SIMILARITY_BOOST");
  const style = num("TTS_STYLE");
  const speed = num("TTS_SPEED");
  const boost = getSetting("TTS_USE_SPEAKER_BOOST");
  if (!Number.isNaN(stability)) out.stability = Math.max(0, Math.min(1, stability));
  if (!Number.isNaN(similarity)) out.similarity_boost = Math.max(0, Math.min(1, similarity));
  if (!Number.isNaN(style)) out.style = Math.max(0, Math.min(1, style));
  if (!Number.isNaN(speed)) out.speed = Math.max(0.7, Math.min(1.2, speed));
  if (boost === "1") out.use_speaker_boost = true;
  else if (boost === "0") out.use_speaker_boost = false;
  return out;
}

export async function synthesizeVoiceover(
  runId: string,
  script: string,
  outDir: string,
  opts: { voiceOverride?: string | null } = {}
): Promise<Voiceover> {
  const apiKey = getSetting("ELEVENLABS_API_KEY");
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY is not set — paste it in /settings.");
  const voiceId =
    opts.voiceOverride?.trim() || getSetting("ELEVENLABS_VOICE_ID") || getSetting("TTS_VOICE_ID");
  if (!voiceId) throw new Error("No ElevenLabs voice — set ELEVENLABS_VOICE_ID in /settings.");
  const model = getSetting("ELEVENLABS_MODEL") || "eleven_multilingual_v2";

  const chunks = chunkScript(script.trim(), modelCharLimit(model));
  log(runId, "info", `ElevenLabs voiceover: ${chunks.length} chunk(s), model ${model}`, { stage: "voiceover" });

  const settings = voiceSettings();
  const chunkPaths: string[] = [];
  const allWords: WordTiming[] = [];
  let offsetMs = 0;

  for (let i = 0; i < chunks.length; i++) {
    const text = chunks[i].trim();
    if (!text) continue;
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          model_id: model,
          ...(Object.keys(settings).length ? { voice_settings: settings } : {}),
        }),
      }
    );
    if (!resp.ok) {
      throw new Error(`ElevenLabs ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    }
    const json = (await resp.json()) as TimestampsResponse;
    if (!json.audio_base64) throw new Error("ElevenLabs returned no audio");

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
    const ff = getSetting("FFMPEG_PATH") || "ffmpeg";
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
