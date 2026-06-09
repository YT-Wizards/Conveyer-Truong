import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getSetting } from "../settings";
import { log } from "../logger";
import type { Beat } from "./patrice-plan";

/**
 * Patrice compositor.
 *
 * Renders every beat as a SILENT clip of its exact duration, then muxes the one
 * master ElevenLabs voiceover over the whole concatenated timeline:
 *   "avatar" → the HeyGen talking-head clip for this beat, full-screen
 *   "split"  → HeyGen avatar on the left half + the beat's visual on the right
 *   "broll"  → the beat's visual full-screen (looped/trimmed to the beat)
 * Each avatar/split beat carries its OWN HeyGen clip (generated from that beat's
 * audio slice — cheaper than rendering the avatar over the whole script and
 * showing only a fraction). All beat clips share identical encode params so the
 * final concat is a stream copy. Hard cuts (matches the reference style).
 */

export interface RenderBeat extends Beat {
  /** Visual mp4 for broll/split beats; null for full "avatar" beats. */
  visualPath: string | null;
  /** Per-beat HeyGen talking-head clip for avatar/split beats; null otherwise. */
  avatarClipPath: string | null;
}

function dims(resolution?: string): { w: number; h: number; fps: number } {
  const res = resolution || getSetting("VIDEO_RESOLUTION") || "1920x1080";
  const m = res.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  const fps = Math.max(1, Number(getSetting("VIDEO_FPS") || "30"));
  return m ? { w: Number(m[1]), h: Number(m[2]), fps } : { w: 1920, h: 1080, fps };
}

function ffmpegBin(): string {
  return getSetting("FFMPEG_PATH") || "ffmpeg";
}

function runFfmpeg(args: string[]): void {
  const r = spawnSync(ffmpegBin(), args, { stdio: "pipe" });
  if (r.status !== 0) {
    throw new Error(`ffmpeg failed (rc=${r.status}): ${(r.stderr?.toString() ?? "").slice(-400)}`);
  }
}

function encodeArgs(fps: number): string[] {
  return [
    "-r", String(fps),
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "21",
    "-pix_fmt", "yuv420p",
    "-an",
    "-movflags", "+faststart",
    "-y",
  ];
}

/** Slice [startMs,endMs] of the voiceover into its own mp3 (for HeyGen lip-sync). */
export function sliceAudio(voiceoverPath: string, startMs: number, endMs: number, outPath: string): void {
  const ss = (startMs / 1000).toFixed(3);
  const t = Math.max(0.2, (endMs - startMs) / 1000).toFixed(3);
  runFfmpeg(["-ss", ss, "-t", t, "-i", voiceoverPath, "-c:a", "libmp3lame", "-b:a", "192k", "-y", outPath]);
}

/** Render one SILENT beat clip to outPath. */
function renderBeat(beat: RenderBeat, outPath: string, dim: { w: number; h: number; fps: number }): void {
  const { w, h, fps } = dim;
  const durSec = Math.max(0.2, (beat.endMs - beat.startMs) / 1000).toFixed(3);
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=${fps}`;

  // Full-screen avatar.
  if (beat.layout === "avatar" && beat.avatarClipPath) {
    runFfmpeg([
      "-i", beat.avatarClipPath,
      "-vf", fit, "-map", "0:v:0", "-t", durSec,
      ...encodeArgs(fps), outPath,
    ]);
    return;
  }

  // Split: avatar left half + visual right half.
  if (beat.layout === "split" && beat.avatarClipPath && beat.visualPath) {
    const halfW = Math.round(w / 2);
    runFfmpeg([
      "-i", beat.avatarClipPath,
      "-stream_loop", "-1", "-t", durSec, "-i", beat.visualPath,
      "-filter_complex",
      `[0:v]scale=${halfW}:${h}:force_original_aspect_ratio=increase,crop=${halfW}:${h},setsar=1,fps=${fps}[l];` +
        `[1:v]scale=${halfW}:${h}:force_original_aspect_ratio=increase,crop=${halfW}:${h},setsar=1,fps=${fps}[r];` +
        `[l][r]hstack=inputs=2[v]`,
      "-map", "[v]", "-t", durSec,
      ...encodeArgs(fps), outPath,
    ]);
    return;
  }

  // Full-screen B-roll (also the fallback for an avatar/split beat missing inputs).
  if (beat.visualPath) {
    runFfmpeg([
      "-stream_loop", "-1", "-t", durSec, "-i", beat.visualPath,
      "-vf", fit, "-map", "0:v:0", "-t", durSec,
      ...encodeArgs(fps), outPath,
    ]);
    return;
  }

  // Last resort: a full-screen avatar clip if that's all we have.
  if (beat.avatarClipPath) {
    runFfmpeg([
      "-i", beat.avatarClipPath,
      "-vf", fit, "-map", "0:v:0", "-t", durSec,
      ...encodeArgs(fps), outPath,
    ]);
    return;
  }

  throw new Error(`Beat ${beat.index} has neither a visual nor an avatar clip to render`);
}

export async function assemblePatriceVideo(
  runId: string,
  voiceoverPath: string,
  beats: RenderBeat[],
  outDir: string,
  resolution?: string
): Promise<string> {
  const beatsDir = path.join(outDir, "beats");
  fs.mkdirSync(beatsDir, { recursive: true });
  const dim = dims(resolution);
  log(runId, "info", `Compositing ${beats.length} beats over the voiceover (${dim.w}x${dim.h})`, { stage: "assemble" });

  const clipPaths: string[] = [];
  for (const beat of beats) {
    const clip = path.join(beatsDir, `beat_${String(clipPaths.length).padStart(4, "0")}.mp4`);
    try {
      renderBeat(beat, clip, dim);
      clipPaths.push(clip);
    } catch (e) {
      log(runId, "warn", `Beat ${beat.index} (${beat.layout}) render failed: ${(e as Error).message.slice(0, 150)} — skipped`, {
        stage: "assemble",
      });
    }
  }
  if (clipPaths.length === 0) throw new Error("No beats rendered — cannot assemble");

  // Concat silent beats (identical params → stream copy).
  const listFile = path.join(beatsDir, "concat.txt");
  fs.writeFileSync(
    listFile,
    clipPaths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"),
    "utf-8"
  );
  const silentPath = path.join(outDir, "silent.mp4");
  runFfmpeg(["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", "-y", silentPath]);

  // Mux the master voiceover over the whole timeline.
  const finalPath = path.join(outDir, "final.mp4");
  runFfmpeg([
    "-i", silentPath,
    "-i", voiceoverPath,
    "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "copy",
    "-c:a", "aac", "-b:a", "192k",
    "-shortest", "-movflags", "+faststart", "-y", finalPath,
  ]);

  try {
    fs.unlinkSync(silentPath);
  } catch {}

  log(runId, "success", `Final video: ${finalPath}`, { stage: "assemble" });
  return finalPath;
}
