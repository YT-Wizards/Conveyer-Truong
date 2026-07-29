import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import db from "./db";
import { log } from "./logger";
import { getSetting } from "./settings";
import { resolveFfmpeg, resolveFfprobe, assertFfmpegAvailable } from "./ffmpeg-bin";
import { getRunDir } from "./run-paths";
import { pLimit } from "./plimit";
import { checkCancelled, clearCancelled, CancelledError } from "./cancellation";
import { APP_VERSION } from "./version";
import { synthesizeVoiceover } from "./services/elevenlabs-voiceover";
import { voiceoverFromFile } from "./services/voiceover-file";
import { planBeats, type Beat } from "./services/studio-plan";
import { acquireVisual, createTopicPool } from "./services/visual-source";
import { generateAvatarClip, type AvatarHandle } from "./services/heygen-video";
import { checkAvatarVSupport } from "./services/heygen-avatar";
import { assembleStudioVideo, sliceAudio, decodeToWav, type RenderBeat } from "./services/studio-assemble";
import { recordHeygenEngine } from "./services/cost-ledger";
import type { HeygenEngine } from "./pricing";
import { beginRun, endRun } from "./run-lifecycle";

/**
 * AVATAR DOCUMENTARY pipeline.
 *
 *   script → ElevenLabs voiceover (+ word timings) → beats → per beat:
 *     real/AI b-roll (Ken Burns on stills) + a HeyGen avatar clip on avatar
 *     beats → composite over the one voiceover → final.mp4.
 *
 * See docs/DESIGN.md for the full design and confirmed API shapes.
 */

const updateRun = db.prepare(
  "UPDATE runs SET status = ?, output_path = ?, updated_at = datetime('now') WHERE id = ?"
);
/**
 * Records what the run actually delivered ('avatar_all' | 'avatar_partial' | NULL).
 * Always written on completion, NULL included: a Resume that finally renders the
 * avatar must CLEAR an earlier degrade, or the run would keep warning about a
 * problem it no longer has.
 */
const setDegraded = db.prepare("UPDATE runs SET degraded = ? WHERE id = ?");
// Cost Monitoring — final video length, persisted once at completion (cost/min).
const setDuration = db.prepare("UPDATE runs SET duration_sec = ? WHERE id = ?");
const getConfigStmt = db.prepare("SELECT config_json FROM runs WHERE id = ?");
const getAvatarSnapStmt = db.prepare(
  "SELECT avatar_db_id, avatar_engine, avatar_heygen_id, avatar_image_key, avatar_use_iv, avatar_motion_prompt, avatar_api_engine FROM runs WHERE id = ?"
);
const getVoiceSnapStmt = db.prepare("SELECT preset_voice_id, voice_speed FROM runs WHERE id = ?");
const getTitleStmt = db.prepare("SELECT title FROM runs WHERE id = ?");

interface StudioConfig {
  visualMode: "ai" | "real" | "mix";
  secondsPerVisual: number;
  avatarPercent: number;
  realPercent: number;
  aiStyle: string | undefined;
  format: string | undefined;
  visualPrompt: string | undefined;
  /** Per-run dip-to-black toggle (Create Video → Advanced). undefined → global default. */
  sceneTransitions: boolean | undefined;
  /**
   * Real Footage fallback behavior (Create Video → Advanced), "real" mode only.
   * "ai" (default) = today's behavior: a beat with no good real match falls back to AI.
   * "strict" = Real footage only — never generate AI for this run's real beats.
   * Snapshotted here rather than read from settings so Resume can't flip a finished
   * run's mode mid-video (config_json is what resumeStudioPipeline replays).
   */
  realFallback: "ai" | "strict";
}

function readConfig(runId: string): StudioConfig {
  const row = getConfigStmt.get(runId) as { config_json: string | null } | undefined;
  let cfg: Partial<StudioConfig> & { mode?: string } = {};
  try {
    cfg = row?.config_json ? JSON.parse(row.config_json) : {};
  } catch {}
  const visualMode = (cfg.visualMode as StudioConfig["visualMode"]) || "mix";
  const realFromMode = visualMode === "ai" ? 0 : visualMode === "real" ? 100 : undefined;
  return {
    visualMode,
    secondsPerVisual: Number(cfg.secondsPerVisual) || Number(getSetting("SECONDS_PER_VISUAL") || "4.5"),
    avatarPercent: cfg.avatarPercent != null ? Number(cfg.avatarPercent) : Number(getSetting("AVATAR_FREQUENCY_PERCENT") || "15"),
    realPercent: realFromMode ?? (cfg.realPercent != null ? Number(cfg.realPercent) : Number(getSetting("REAL_RATIO_PERCENT") || "80")),
    aiStyle: typeof cfg.aiStyle === "string" && cfg.aiStyle.trim() ? cfg.aiStyle.trim() : undefined,
    format: typeof cfg.format === "string" && /^\d+\s*[x×]\s*\d+$/i.test(cfg.format) ? cfg.format.trim() : undefined,
    visualPrompt: typeof cfg.visualPrompt === "string" && cfg.visualPrompt.trim() ? cfg.visualPrompt.trim() : undefined,
    sceneTransitions: typeof cfg.sceneTransitions === "boolean" ? cfg.sceneTransitions : undefined,
    // Only "strict" opts in; anything else (missing, unknown, older runs) = today's AI fallback.
    realFallback: cfg.realFallback === "strict" ? "strict" : "ai",
  };
}

/**
 * Real-footage-only is armed ONLY for a "real"-mode run that asked for it. Mix keeps its
 * AI fallback (that's the point of mix) and ai-mode has no real beats to protect.
 */
function strictRealFor(cfg: StudioConfig): boolean {
  return cfg.visualMode === "real" && cfg.realFallback === "strict";
}

/**
 * What the run delivered, as a stored code. NULL = as planned.
 *
 * `dropped >= planned` rather than `===`: the two are counted at different moments and
 * a future change could make dropped overshoot. "All of them failed" must not fall
 * through to the milder "some of them" just because a count drifted.
 */
export function degradeCode(dropped: number, planned: number): "avatar_all" | "avatar_partial" | null {
  if (dropped <= 0) return null;
  return dropped >= planned ? "avatar_all" : "avatar_partial";
}

/**
 * Decode the snapshotted avatar TYPE.
 *
 * This used to be `x === "photo_avatar_group" ? … : "talking_photo"` — an `else` that
 * silently turned ANY unrecognized type into a talking photo, rendering (and billing)
 * on something nobody chose.
 *
 * So: fail loudly instead. A run that can't be rendered correctly must stop, not
 * improvise. (Avatar V is NOT a value here — it's the render ENGINE, and lives in
 * `avatar_api_engine`; see decodeApiEngine.)
 */
export function decodeEngine(raw: string | null): AvatarHandle["engine"] {
  if (raw === "talking_photo" || raw === "photo_avatar_group") return raw;
  throw new Error(`Unknown avatar engine "${raw}" on this run — refusing to guess how to render it.`);
}

function readAvatar(runId: string): (AvatarHandle & { dbId: number }) | null {
  const row = getAvatarSnapStmt.get(runId) as
    | {
        avatar_db_id: number | null;
        avatar_engine: string | null;
        avatar_heygen_id: string | null;
        avatar_image_key: string | null;
        avatar_use_iv: string | null;
        avatar_motion_prompt: string | null;
        avatar_api_engine: string | null;
      }
    | undefined;
  if (!row?.avatar_db_id || !row.avatar_heygen_id) return null;
  return {
    dbId: row.avatar_db_id,
    engine: decodeEngine(row.avatar_engine),
    heygenId: row.avatar_heygen_id,
    imageKey: row.avatar_image_key,
    useAvatarIv: row.avatar_use_iv === "1",
    motionPrompt: row.avatar_motion_prompt,
    apiEngine: decodeApiEngine(row.avatar_api_engine),
  };
}

/**
 * Decode the snapshotted render engine. Strict, like decodeEngine: an unrecognized
 * value must NOT quietly become "not Avatar V", because that renders on v2 — a
 * different engine, a different price, and exactly the silent substitution the whole
 * feature is built to avoid. NULL is the only legitimate "v2" answer.
 */
export function decodeApiEngine(raw: string | null): "avatar_v" | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (raw === "avatar_v") return "avatar_v";
  throw new Error(`Unknown avatar api_engine "${raw}" on this run — refusing to guess which engine to render with.`);
}

/** The engine this run bills at — the one it actually renders with. */
export function billingEngine(avatar: Pick<AvatarHandle, "apiEngine" | "useAvatarIv">): HeygenEngine {
  if (avatar.apiEngine === "avatar_v") return "avatar_v";
  return avatar.useAvatarIv ? "avatar_iv" : "unlimited";
}

/**
 * One live Avatar V eligibility check, for an execution that did NOT come through
 * /api/studio (i.e. Resume). Throws — failing the run — rather than rendering on
 * another engine: an ineligible avatar would 400 on every beat anyway, and "fall back
 * to Avatar IV" would silently deliver a different engine at a different price.
 *
 * No-op for v2 runs, so the resume path is untouched for Avatar IV / Legacy.
 */
async function assertAvatarVStillEligible(runId: string, avatar: AvatarHandle | null): Promise<void> {
  if (avatar?.apiEngine !== "avatar_v") return;
  const cap = await checkAvatarVSupport(avatar.heygenId);
  if (cap.ok && cap.supported) {
    log(runId, "info", "Avatar V still supported for this avatar — resuming", { stage: "avatar_video" });
    return;
  }
  throw new Error(
    cap.ok
      ? "This avatar no longer supports Avatar V on your HeyGen account, so this run cannot be resumed as it was created. Nothing was regenerated. Create a new video with an eligible avatar."
      : `Could not verify Avatar V support before resuming (${cap.error}). Nothing was regenerated — try again.`
  );
}

/**
 * @param voiceoverUploadPath  When set, the operator supplied a finished narration and
 *   `script` is empty: the voiceover is INGESTED from this file instead of synthesized.
 *   That is the only difference between the two modes — planning, avatar rendering,
 *   visual acquisition and assembly below are shared verbatim. Omitted (script mode) every
 *   branch it guards is skipped, so the path through this function is unchanged.
 */
export async function runStudioPipeline(
  runId: string,
  script: string,
  voiceoverUploadPath?: string
): Promise<void> {
  const runDir = getRunDir(runId);
  const audioDir = path.join(runDir, "audio");
  const brollDir = path.join(runDir, "broll");
  const avatarDir = path.join(runDir, "avatar");
  for (const d of [runDir, audioDir, brollDir, avatarDir]) fs.mkdirSync(d, { recursive: true });

  try {
    clearCancelled(runId);
    updateRun.run("running", null, runId);
    beginRun(runId); // claim ownership + take the in-process lock (blocks duplicate Resume)
    // Phase 0 — per-stage timing baseline (additive, observability only; no
    // behavior/concurrency change). Stage marks are taken at each stage boundary
    // and summarized in one PERF log line at the end.
    const tStart = Date.now();
    const cfg = readConfig(runId);
    const strictReal = strictRealFor(cfg);
    const avatar = readAvatar(runId);
    log(
      runId,
      "info",
      `Pipeline started (v${APP_VERSION}) · mode=${cfg.visualMode} · ${cfg.secondsPerVisual}s/visual · avatar=${avatar ? `${cfg.avatarPercent}%` : "none"} · real=${cfg.realPercent}%${strictReal ? " · real-footage-only (never AI)" : ""}`,
      { stage: "pipeline" }
    );

    // An uploaded voiceover legitimately has no script; otherwise this is the original guard.
    if (!voiceoverUploadPath && !script.trim()) {
      throw new Error("Script is empty — paste a script on the New Video page.");
    }

    // Preflight: ffmpeg must be usable BEFORE we spend on voiceover / HeyGen. Fails
    // fast with an actionable message instead of a cryptic mid-run "rc=null" crash
    // after credits are already burned. (No-op cost: a single `ffmpeg -version`.)
    assertFfmpegAvailable();

    // 1. Voiceover (+ word timings). THE ONLY POINT THE TWO MODES DIFFER: either we
    // synthesize the script, or we ingest the operator's recording. Both return the same
    // `Voiceover` { filePath, durationSec, words }, and everything below consumes only
    // that — so no planning, avatar or assembly logic is duplicated or branched.
    let voiceover;
    if (voiceoverUploadPath) {
      voiceover = await voiceoverFromFile(runId, voiceoverUploadPath, audioDir);
    } else {
      const voiceRow = getVoiceSnapStmt.get(runId) as { preset_voice_id: string | null; voice_speed: number | null } | undefined;
      voiceover = await synthesizeVoiceover(runId, script, audioDir, {
        voiceOverride: voiceRow?.preset_voice_id ?? null,
        speedOverride: voiceRow?.voice_speed ?? null,
      });
    }
    const tVoice = Date.now();
    fs.writeFileSync(path.join(runDir, "words.json"), JSON.stringify(voiceover.words, null, 2), "utf-8");
    checkCancelled(runId);
    if (voiceover.words.length === 0) {
      // voiceoverFromFile already fails loudly on empty transcription, so this can only be
      // the TTS path — keep its original message rather than making it vaguer for both.
      throw new Error("ElevenLabs returned no word timings — cannot place visuals. Check the API key / model.");
    }

    // 2. Plan beats.
    const beats = await planBeats(voiceover.words, {
      secondsPerVisual: cfg.secondsPerVisual,
      avatarPercent: cfg.avatarPercent,
      realPercent: cfg.realPercent,
      hasAvatar: !!avatar,
      runId,
      visualPrompt: cfg.visualPrompt,
    });
    if (beats.length === 0) throw new Error("No beats produced from the voiceover.");

    // TILE the beats across the whole timeline: each beat's end = the next
    // beat's start, first beat starts at 0, last ends at the audio end.
    //
    // Beats came from word timings as [firstWord.start, lastWord.end], leaving a
    // GAP between one beat's last word and the next beat's first word (the pause
    // between sentences). The compositor renders each beat back-to-back with no
    // gap, but the master narration KEEPS those pauses — so the video ran
    // progressively ahead of the audio: avatar lips matched on beat 0 and drifted
    // further out of sync on every later avatar beat (and b-roll showed "early").
    // Tiling removes the gaps from the model entirely → video length == audio
    // length, and every beat (its HeyGen audio slice AND its rendered frames)
    // is pinned to its true position on the narration timeline.
    const durMs = Math.round(voiceover.durationSec * 1000);
    beats[0].startMs = 0;
    for (let i = 0; i < beats.length - 1; i++) {
      beats[i].endMs = beats[i + 1].startMs;
    }
    beats[beats.length - 1].endMs = Math.max(beats[beats.length - 1].startMs + 200, durMs);
    fs.writeFileSync(path.join(runDir, "beats.json"), JSON.stringify(beats, null, 2), "utf-8");
    const tPlan = Date.now();

    // 3. Fetch visuals + generate avatar clips per beat (concurrency-limited).
    // Avatar slices are cut from a PCM WAV copy of the narration — MP3 input
    // seeking is approximate, which offset every slice except the first and
    // made later avatar lips drift from the master track.
    const voiceoverWav = decodeToWav(voiceover.filePath, path.join(runDir, "voiceover.wav"));
    const visualConc = Math.max(1, Number(getSetting("VISUAL_CONCURRENCY") || "3"));
    const avatarConc = Math.max(1, Number(getSetting("AVATAR_CONCURRENCY") || "2"));
    const limitVisual = pLimit(visualConc);
    const limitAvatar = pLimit(avatarConc);
    const usedIds = new Set<string>();
    // Topic Pool Retrieval (P1) — one cache per run so beats sharing a topicKey reuse a single
    // provider gather. Passed to every acquireVisual call; a no-op unless TOPIC_POOL=1.
    const topicPool = createTopicPool();
    // One-line topic of the whole video — passed to the footage scorer so a clip
    // must fit the overall context, not just its own sentence.
    // One-line topic of the whole video. An uploaded voiceover has no script, so the
    // narration is rebuilt from the transcribed words — the same text, just recovered
    // rather than typed. In script mode `script` is non-empty (guarded above), so this
    // resolves to `script` and the expression is byte-identical to what it was.
    const contextSource = script.trim() ? script : voiceover.words.map((w) => w.word).join(" ");
    const videoContext = contextSource.replace(/\s+/g, " ").trim().slice(0, 400);

    // Observability only (Patch 2.0b): realized visual source per beat, keyed by
    // beat.index. "real" = stock/footage hit (res.kind !== "ai"), "ai" = generated
    // (res.kind === "ai"). Beats absent from the map either are avatar-only (no
    // visual) or failed retrieval and were filled from a neighbour (failed_or_reused).
    // Writing from the parallel .map callbacks is safe — JS is single-threaded.
    const actualSource = new Map<number, "real" | "ai">();

    /**
     * Avatar beats the plan asked for, counted BEFORE the loop: a beat that fails is
     * rewritten to `layout = "broll"` in the catch below, so counting afterwards would
     * report zero avatar beats were ever wanted — the failure would erase its own
     * evidence. `avatarDropped` is what the final line reports on.
     */
    const avatarPlanned = beats.filter((b) => b.layout === "avatar" || b.layout === "split").length;
    let avatarDropped = 0;

    // Promise.allSettled (not Promise.all): when the run is cancelled mid-batch,
    // beats reject with CancelledError. allSettled awaits ALL of them so in-flight
    // beats wind down cleanly and no late rejection becomes an unhandledRejection
    // (Promise.all would reject on the first and orphan the siblings). We surface
    // the cancel via the explicit checkCancelled right after.
    const settledBeats = await Promise.allSettled(
      beats.map(async (beat): Promise<RenderBeat> => {
        let visualPath: string | null = null;
        let avatarClipPath: string | null = null;

        // B-roll for broll/split beats.
        if (beat.layout !== "avatar") {
          try {
            const out = path.join(brollDir, `beat_${String(beat.index).padStart(4, "0")}.mp4`);
            const res = await limitVisual(() => acquireVisual(runId, beat, out, usedIds, { aiStyle: cfg.aiStyle, resolution: cfg.format, videoContext, topicPool, strictReal }));
            visualPath = res.path;
            actualSource.set(beat.index, res.kind === "ai" ? "ai" : "real");
          } catch (e) {
            if (e instanceof CancelledError) throw e; // cancel aborts the beat — never fall back to more work
            log(runId, "warn", `Beat ${beat.index} visual failed (${(e as Error).message.slice(0, 120)}) — will reuse a neighbour`, {
              stage: "visual",
            });
            visualPath = null; // filled from the nearest good visual after all beats resolve
          }
        }

        // Avatar clip for avatar/split beats.
        if (avatar && (beat.layout === "avatar" || beat.layout === "split")) {
          try {
            const beatAudio = path.join(avatarDir, `beat_${String(beat.index).padStart(4, "0")}.mp3`);
            sliceAudio(voiceoverWav, beat.startMs, beat.endMs, beatAudio);
            const clip = path.join(avatarDir, `beat_${String(beat.index).padStart(4, "0")}.mp4`);
            await limitAvatar(() =>
              generateAvatarClip(runId, avatar, beatAudio, clip, { title: `beat ${beat.index}`, resolution: cfg.format })
            );
            // Cost Monitoring — HeyGen billed per generated clip-second (this beat slice),
            // at the rate of the engine this avatar actually renders with.
            recordHeygenEngine(runId, Math.max(0, (beat.endMs - beat.startMs) / 1000), billingEngine(avatar));
            avatarClipPath = clip;
          } catch (e) {
            if (e instanceof CancelledError) throw e; // cancel aborts the beat — never degrade to a new b-roll call
            // Surface undici's hidden `.cause.code` (ETIMEDOUT/ECONNRESET/EAI_AGAIN/…),
            // otherwise a network failure only ever shows as the opaque "fetch failed".
            const err = e as Error & { cause?: { code?: string; message?: string } };
            const cause = err.cause?.code || err.cause?.message;
            const detail = (cause ? `${err.message} [cause: ${cause}]` : err.message).slice(0, 180);
            log(runId, "warn", `Beat ${beat.index} avatar failed (${detail}) — using b-roll for it`, {
              stage: "avatar_video",
            });
            avatarDropped++;
            // Degrade to b-roll: if there's no visual yet (was a full avatar beat), fetch one.
            if (!visualPath) {
              try {
                const out = path.join(brollDir, `beat_${String(beat.index).padStart(4, "0")}.mp4`);
                const res = await limitVisual(() => acquireVisual(runId, { ...beat, source: beat.source }, out, usedIds, { aiStyle: cfg.aiStyle, resolution: cfg.format, videoContext, topicPool, strictReal }));
                visualPath = res.path;
                actualSource.set(beat.index, res.kind === "ai" ? "ai" : "real");
              } catch (e) {
                if (e instanceof CancelledError) throw e; // cancel aborts the beat
                visualPath = null; // filled from the nearest good visual after all beats resolve
              }
            }
            beat.layout = "broll";
          }
        }

        return { ...beat, visualPath, avatarClipPath };
      })
    );
    const tAcquire = Date.now();
    // If the run was cancelled, beats rejected with CancelledError — throw now
    // (caught below as a clean cancel) before touching any results.
    checkCancelled(runId);
    // Non-cancel runs never reject (every per-beat error is handled inline and
    // returns a RenderBeat). Surface any unexpected rejection as a real error.
    const renderBeats: RenderBeat[] = settledBeats.map((s) => {
      if (s.status === "fulfilled") return s.value;
      throw s.reason;
    });

    // 3b. No black screens: any non-avatar beat whose visual failed reuses the
    // NEAREST beat that has a visual (carry-over) instead of a dark placeholder.
    const goodIdx = renderBeats.map((b, i) => (b.visualPath ? i : -1)).filter((i) => i >= 0);
    let reused = 0;
    for (let i = 0; i < renderBeats.length; i++) {
      const b = renderBeats[i];
      if (b.layout === "avatar" || b.visualPath) continue; // avatar-only beats need no visual
      let best: string | null = null;
      let bestDist = Infinity;
      for (const gi of goodIdx) {
        const d = Math.abs(gi - i);
        if (d < bestDist) {
          bestDist = d;
          best = renderBeats[gi].visualPath;
        }
      }
      b.visualPath = best ?? placeholder(brollDir, b, cfg.format); // placeholder only if nothing else exists
      if (best) reused++;
    }
    if (reused > 0) {
      log(runId, "info", `${reused} beat(s) reused a neighbouring visual (no black screens)`, { stage: "visual" });
    }

    // 3c. Observability only (Patch 2.0b): planned vs realized source split.
    // Denominator = the planner's exact non-avatar visual beats. failed_or_reused
    // counts visual beats with no directly-resolved source (retrieval threw → filled
    // from a neighbour). avatar→broll degrades can make actual_* exceed planned_*.
    const visualBeats = renderBeats.filter((b) => b.layout !== "avatar");
    const plannedReal = visualBeats.filter((b) => b.source === "real").length;
    const plannedAi = visualBeats.filter((b) => b.source === "ai").length;
    let actualReal = 0;
    let actualAi = 0;
    let fallbacksRealToAi = 0;
    let failedOrReused = 0;
    for (const b of visualBeats) {
      const got = actualSource.get(b.index);
      if (got === undefined) failedOrReused++;
      else if (got === "ai") {
        actualAi++;
        if (b.source === "real") fallbacksRealToAi++;
      } else actualReal++;
    }
    log(
      runId,
      "info",
      `FINAL SOURCE RATIO: planned_real=${plannedReal} planned_ai=${plannedAi} | ` +
        `actual_real=${actualReal} actual_ai=${actualAi} | ` +
        `fallbacks_real_to_ai=${fallbacksRealToAi} | failed_or_reused=${failedOrReused}`,
      { stage: "visual" }
    );

    // 4. Composite over the master voiceover.
    const finalPath = await assembleStudioVideo(runId, voiceover.filePath, renderBeats, runDir, cfg.format, cfg.sceneTransitions);
    const tAssemble = Date.now();
    try { setDuration.run(voiceover.durationSec, runId); } catch {} // Cost Monitoring — fail-open
    updateRun.run("done", finalPath, runId);

    // Phase 0 — per-stage timing baseline. One PERF summary line: per-stage
    // wall-clock + beat counts (realized real/AI source) + average acquisition
    // wall-time per beat. Observability only — no effect on the rendered output.
    const sec = (ms: number) => (ms / 1000).toFixed(1);
    const avgAcquire = renderBeats.length > 0 ? (tAcquire - tPlan) / renderBeats.length : 0;
    log(
      runId,
      "info",
      `PERF: Voiceover ${sec(tVoice - tStart)}s · Planning ${sec(tPlan - tVoice)}s · ` +
        `Acquire ${sec(tAcquire - tPlan)}s · Assemble ${sec(tAssemble - tAcquire)}s · ` +
        `Total ${sec(tAssemble - tStart)}s | beats=${renderBeats.length} ` +
        `real=${actualReal} ai=${actualAi} avg_acquire=${sec(avgAcquire)}s/beat`,
      { stage: "pipeline" }
    );
    /**
     * The outcome must say what was actually delivered.
     *
     * Degrading a failed avatar beat to b-roll is right for a transient hiccup — it saves
     * a long render whose voiceover is already paid for. But the run used to end on an
     * unqualified "Pipeline complete" even when EVERY avatar beat was dropped, so an
     * operator who picked an avatar got a faceless video and a green tick. The warnings
     * were in the log, but the outcome contradicted them, and the outcome is what people
     * read. The status stays "done" — a real video did render, and it is downloadable —
     * but the run no longer claims to be something it isn't.
     */
    setDegraded.run(degradeCode(avatarDropped, avatarPlanned), runId);
    if (avatarDropped > 0) {
      const all = avatarDropped >= avatarPlanned;
      log(
        runId,
        "warn",
        `Pipeline complete — but WITHOUT the avatar on ${avatarDropped}/${avatarPlanned} avatar beat(s). ` +
          (all
            ? "The final video contains NO avatar footage — it was rendered faceless. Check the avatar still exists on your HeyGen account."
            : "Those beats show b-roll instead."),
        { stage: "pipeline", data: { finalPath, avatarDropped, avatarPlanned } }
      );
    } else {
      log(runId, "success", "Pipeline complete", { stage: "pipeline", data: { finalPath } });
    }
  } catch (e) {
    if (e instanceof CancelledError) {
      log(runId, "warn", "Pipeline cancelled by user", { stage: "pipeline" });
    } else {
      const msg = e instanceof Error ? e.message : String(e);
      log(runId, "error", `Pipeline crashed: ${msg}`, { stage: "pipeline" });
      updateRun.run("error", null, runId);
    }
  } finally {
    endRun(runId); // release the in-process lock (run is terminal: done/error/cancelled)
  }
}

/** The run's pipeline mode from its config snapshot ("studio" = avatar documentary). */
export function getRunMode(runId: string): string | null {
  const row = getConfigStmt.get(runId) as { config_json: string | null } | undefined;
  try {
    return row?.config_json ? (JSON.parse(row.config_json).mode ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * A studio run can be resumed once its voiceover + beat plan are on disk. These
 * are the expensive front matter that must NOT be regenerated — regenerating the
 * voiceover/plan would shift beat indices + timings and orphan every clip that was
 * already rendered (clips are keyed by beat index).
 */
export function canResumeStudioRun(runId: string): boolean {
  const runDir = getRunDir(runId);
  return (
    fs.existsSync(path.join(runDir, "audio", "voiceover.mp3")) &&
    fs.existsSync(path.join(runDir, "beats.json"))
  );
}

/**
 * True if a beat clip on disk is complete and decodable. Guards against a file
 * that was half-written when the process died mid-encode (a size check alone would
 * accept a truncated mp4 that then breaks the concat).
 */
function isReusableClip(clipPath: string): boolean {
  try {
    if (!fs.existsSync(clipPath) || fs.statSync(clipPath).size < 1024) return false;
    const r = spawnSync(
      resolveFfprobe(),
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", clipPath],
      { stdio: "pipe" }
    );
    if (r.status !== 0) return false;
    const dur = parseFloat(String(r.stdout).trim());
    return Number.isFinite(dur) && dur > 0;
  } catch {
    return false;
  }
}

/**
 * RESUME a studio run interrupted before final.mp4 (crash, server restart, cancel).
 *
 * Reuses the on-disk voiceover.mp3 + beats.json AS-IS and every beat clip already
 * rendered (broll/beat_XXXX.mp4, avatar/beat_XXXX.mp4). Only beats whose clip is
 * missing or corrupt are regenerated — so already-paid HeyGen/AI clips are never
 * re-billed — then the final video is reassembled.
 *
 * Intentionally self-contained (it does NOT share runStudioPipeline's per-beat body)
 * so the battle-tested first-run generation path stays untouched. The small overlap
 * (per-beat acquire, neighbour carry-over) mirrors that path deliberately.
 */
export async function resumeStudioPipeline(runId: string): Promise<void> {
  const runDir = getRunDir(runId);
  const audioDir = path.join(runDir, "audio");
  const brollDir = path.join(runDir, "broll");
  const avatarDir = path.join(runDir, "avatar");
  for (const d of [runDir, audioDir, brollDir, avatarDir]) fs.mkdirSync(d, { recursive: true });

  const voiceoverPath = path.join(audioDir, "voiceover.mp3");
  const beatsPath = path.join(runDir, "beats.json");
  if (!fs.existsSync(voiceoverPath) || !fs.existsSync(beatsPath)) {
    const missing = [
      !fs.existsSync(voiceoverPath) && "audio/voiceover.mp3",
      !fs.existsSync(beatsPath) && "beats.json",
    ]
      .filter(Boolean)
      .join(", ");
    throw new Error(
      `Cannot resume this studio run — missing ${missing}. It failed before those were produced; start a fresh run instead.`
    );
  }

  try {
    clearCancelled(runId);
    updateRun.run("running", null, runId);
    beginRun(runId); // claim ownership + take the in-process lock (blocks duplicate Resume)
    const tStart = Date.now();
    const cfg = readConfig(runId);
    // Resume replays the ORIGINAL run's config_json, so real-footage-only survives a
    // resume even if global settings changed in between.
    const strictReal = strictRealFor(cfg);
    const avatar = readAvatar(runId);
    // Resume re-enters here WITHOUT passing through /api/studio, so the route's Avatar V
    // eligibility check never ran for this execution. Re-check now: eligibility is
    // mutable and may have lapsed since the run was created (a resume can be days
    // later). Billable HeyGen work starts below, so this is the last free moment —
    // one live check per execution, exactly as on the fresh path.
    await assertAvatarVStillEligible(runId, avatar);
    const beats = JSON.parse(fs.readFileSync(beatsPath, "utf-8")) as Beat[];
    if (!Array.isArray(beats) || beats.length === 0) {
      throw new Error("beats.json is empty or invalid — start a fresh run instead.");
    }
    const titleRow = getTitleStmt.get(runId) as { title: string | null } | undefined;
    const videoContext = (titleRow?.title || "").replace(/\s+/g, " ").trim().slice(0, 400);
    log(
      runId,
      "info",
      `Resuming studio run (v${APP_VERSION}) — reusing voiceover + ${beats.length} planned beats; regenerating only missing/corrupt clips`,
      { stage: "pipeline" }
    );

    const voiceoverWav = decodeToWav(voiceoverPath, path.join(runDir, "voiceover.wav"));
    const visualConc = Math.max(1, Number(getSetting("VISUAL_CONCURRENCY") || "3"));
    const avatarConc = Math.max(1, Number(getSetting("AVATAR_CONCURRENCY") || "2"));
    const limitVisual = pLimit(visualConc);
    const limitAvatar = pLimit(avatarConc);
    const usedIds = new Set<string>();
    const topicPool = createTopicPool();
    let reusedClips = 0;
    let regenVisual = 0;
    // Same accounting as the main path — a resumed run that drops the avatar must not
    // claim success either. Counted before the loop rewrites a failed beat to "broll".
    const avatarPlanned = beats.filter((b) => b.layout === "avatar" || b.layout === "split").length;
    let avatarDropped = 0;
    let regenAvatar = 0;

    const settled = await Promise.allSettled(
      beats.map(async (beat): Promise<RenderBeat> => {
        const pad = String(beat.index).padStart(4, "0");
        let visualPath: string | null = null;
        let avatarClipPath: string | null = null;

        // B-roll for broll/split beats — reuse the on-disk clip if it's intact.
        if (beat.layout !== "avatar") {
          const out = path.join(brollDir, `beat_${pad}.mp4`);
          if (isReusableClip(out)) {
            visualPath = out;
            reusedClips++;
          } else {
            try {
              const res = await limitVisual(() =>
                acquireVisual(runId, beat, out, usedIds, { aiStyle: cfg.aiStyle, resolution: cfg.format, videoContext, topicPool, strictReal })
              );
              visualPath = res.path;
              regenVisual++;
            } catch (e) {
              if (e instanceof CancelledError) throw e;
              log(runId, "warn", `Beat ${beat.index} visual failed (${(e as Error).message.slice(0, 120)}) — will reuse a neighbour`, {
                stage: "visual",
              });
              visualPath = null;
            }
          }
        }

        // Avatar clip for avatar/split beats — reuse the on-disk clip if it's intact.
        if (avatar && (beat.layout === "avatar" || beat.layout === "split")) {
          const clip = path.join(avatarDir, `beat_${pad}.mp4`);
          if (isReusableClip(clip)) {
            avatarClipPath = clip;
            reusedClips++;
          } else {
            try {
              const beatAudio = path.join(avatarDir, `beat_${pad}.mp3`);
              sliceAudio(voiceoverWav, beat.startMs, beat.endMs, beatAudio);
              await limitAvatar(() =>
                generateAvatarClip(runId, avatar, beatAudio, clip, { title: `beat ${beat.index}`, resolution: cfg.format })
              );
              recordHeygenEngine(runId, Math.max(0, (beat.endMs - beat.startMs) / 1000), billingEngine(avatar));
              avatarClipPath = clip;
              regenAvatar++;
            } catch (e) {
              if (e instanceof CancelledError) throw e;
              const err = e as Error & { cause?: { code?: string; message?: string } };
              const cause = err.cause?.code || err.cause?.message;
              const detail = (cause ? `${err.message} [cause: ${cause}]` : err.message).slice(0, 180);
              log(runId, "warn", `Beat ${beat.index} avatar failed (${detail}) — using b-roll for it`, { stage: "avatar_video" });
              avatarDropped++;
              if (!visualPath) {
                const out = path.join(brollDir, `beat_${pad}.mp4`);
                if (isReusableClip(out)) {
                  visualPath = out;
                  reusedClips++;
                } else {
                  try {
                    const res = await limitVisual(() =>
                      acquireVisual(runId, { ...beat, source: beat.source }, out, usedIds, { aiStyle: cfg.aiStyle, resolution: cfg.format, videoContext, topicPool, strictReal })
                    );
                    visualPath = res.path;
                    regenVisual++;
                  } catch (e2) {
                    if (e2 instanceof CancelledError) throw e2;
                    visualPath = null;
                  }
                }
              }
              beat.layout = "broll";
            }
          }
        }

        return { ...beat, visualPath, avatarClipPath };
      })
    );
    checkCancelled(runId);
    const renderBeats: RenderBeat[] = settled.map((s) => {
      if (s.status === "fulfilled") return s.value;
      throw s.reason;
    });

    // No black screens — same neighbour carry-over as the first-run pipeline.
    const goodIdx = renderBeats.map((b, i) => (b.visualPath ? i : -1)).filter((i) => i >= 0);
    let reusedNeighbour = 0;
    for (let i = 0; i < renderBeats.length; i++) {
      const b = renderBeats[i];
      if (b.layout === "avatar" || b.visualPath) continue;
      let best: string | null = null;
      let bestDist = Infinity;
      for (const gi of goodIdx) {
        const d = Math.abs(gi - i);
        if (d < bestDist) {
          bestDist = d;
          best = renderBeats[gi].visualPath;
        }
      }
      b.visualPath = best ?? placeholder(brollDir, b, cfg.format);
      if (best) reusedNeighbour++;
    }

    log(
      runId,
      "info",
      `Resume plan: reused ${reusedClips} clip(s) from disk · regenerated ${regenVisual} b-roll + ${regenAvatar} avatar · ${reusedNeighbour} neighbour fill(s)`,
      { stage: "pipeline" }
    );

    const finalPath = await assembleStudioVideo(runId, voiceoverPath, renderBeats, runDir, cfg.format, cfg.sceneTransitions);
    const durationSec = Math.max(...beats.map((b) => b.endMs)) / 1000;
    try {
      setDuration.run(durationSec, runId);
    } catch {}
    updateRun.run("done", finalPath, runId);
    const took = `${((Date.now() - tStart) / 1000).toFixed(1)}s`;
    setDegraded.run(degradeCode(avatarDropped, avatarPlanned), runId);
    if (avatarDropped > 0) {
      const all = avatarDropped >= avatarPlanned;
      log(
        runId,
        "warn",
        `Resume complete (${took}) — but WITHOUT the avatar on ${avatarDropped}/${avatarPlanned} avatar beat(s). ` +
          (all
            ? "The final video contains NO avatar footage — it was rendered faceless. Check the avatar still exists on your HeyGen account."
            : "Those beats show b-roll instead."),
        { stage: "pipeline", data: { finalPath, avatarDropped, avatarPlanned } }
      );
    } else {
      log(runId, "success", `Resume complete — reassembled in ${took}`, {
        stage: "pipeline",
        data: { finalPath },
      });
    }
  } catch (e) {
    if (e instanceof CancelledError) {
      log(runId, "warn", "Resume cancelled by user", { stage: "pipeline" });
    } else {
      const msg = e instanceof Error ? e.message : String(e);
      log(runId, "error", `Resume crashed: ${msg}`, { stage: "pipeline" });
      updateRun.run("error", null, runId);
    }
  } finally {
    endRun(runId); // release the in-process lock (run is terminal: done/error/cancelled)
  }
}

/** Solid-color filler clip so a failed beat still holds its slot in the timeline. */
function placeholder(dir: string, beat: Beat, resolution?: string): string {
  const out = path.join(dir, `ph_${String(beat.index).padStart(4, "0")}.mp4`);
  const res = resolution || getSetting("VIDEO_RESOLUTION") || "1920x1080";
  const fps = Math.max(1, Number(getSetting("VIDEO_FPS") || "30"));
  const dur = Math.max(0.3, (beat.endMs - beat.startMs) / 1000).toFixed(3);
  const color = getSetting("AVATAR_BACKGROUND") || "#101418";
  const ff = resolveFfmpeg();
  const r = spawnSync(
    ff,
    [
      "-f", "lavfi",
      "-i", `color=c=${color}:s=${res.replace("×", "x")}:r=${fps}:d=${dur}`,
      "-t", dur,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-an",
      "-movflags", "+faststart", "-y", out,
    ],
    { stdio: "pipe" }
  );
  if (r.status !== 0) throw new Error(`placeholder clip failed: ${r.stderr?.toString().slice(-200)}`);
  return out;
}
