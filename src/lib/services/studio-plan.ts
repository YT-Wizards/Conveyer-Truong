import { getSetting } from "../settings";
import { log } from "../logger";
import type { WordTiming } from "./elevenlabs-voiceover";

/**
 * Beat planner.
 *
 * 1. Fold the ElevenLabs word timeline into BEATS of ~secondsPerVisual each,
 *    preferring to end a beat on sentence punctuation.
 * 2. Decide each beat's layout:
 *      - the hook (beat 0) and an even spread of ~avatarPercent of beats show
 *        the recurring AVATAR. Beat 0 is full-screen "avatar"; the others are
 *        "split" (avatar shares the screen with a relevant visual).
 *      - every other beat is full-screen B-roll ("broll").
 * 3. For every visual beat (broll/split) ask Gemini for a short concrete visual
 *    search query, and assign its source (real footage vs AI) by realPercent,
 *    evenly spread across the timeline.
 *
 * Mirrors the base avatar-plan.ts but is driven by the script's own word timings
 * (not a transcription of an uploaded video) and adds the real/AI + image/video
 * source decision.
 */

export type BeatLayout = "avatar" | "split" | "broll";

export interface Beat {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  layout: BeatLayout;
  /** Concrete search/generation query for the B-roll. "" when layout = avatar. */
  visualQuery: string;
  /** Rich Gemini-written prompt for AI generation (falls back to visualQuery). */
  aiPrompt?: string;
  /** Which visual engine fills the B-roll. Ignored when layout = avatar. */
  source: "real" | "ai";
}

const SENTENCE_END = /[.!?]["')\]]?$/;
const CLAUSE_BREAK = /[,;:—–]["')\]]?$/;

/**
 * Fold words into beats of ~targetSec, breaking at natural pauses.
 *
 * Beats vary between minSec and maxSec (defaults 3–10 s, settings
 * BEAT_MIN_SEC / BEAT_MAX_SEC) instead of all hitting the hard cap:
 *  - a sentence end closes the beat once it's past ~max(min, 55% of target);
 *  - a clause break (comma, colon…) closes it once it's ~15% past target —
 *    long sentences used to ride to the cap, making every beat the same length;
 *  - maxSec is the hard cap (mid-sentence cut as a last resort).
 */
export function buildBeats(
  words: WordTiming[],
  targetSec: number,
  minSec = 3,
  maxSec = 10
): Omit<Beat, "layout" | "visualQuery" | "source">[] {
  const target = Math.max(1.5, targetSec) * 1000;
  const minMs = Math.max(1000, Math.min(minSec, targetSec) * 1000);
  const maxMs = Math.max(target * 1.15, maxSec * 1000);
  const sentenceFloor = Math.max(minMs, target * 0.55);
  const beats: Omit<Beat, "layout" | "visualQuery" | "source">[] = [];
  let cur: WordTiming[] = [];
  let startMs = words[0]?.startMs ?? 0;

  const flush = () => {
    if (cur.length === 0) return;
    beats.push({
      index: beats.length,
      startMs,
      endMs: cur[cur.length - 1].endMs,
      text: cur.map((w) => w.word).join(" "),
    });
    cur = [];
  };

  for (const w of words) {
    if (cur.length === 0) startMs = w.startMs;
    cur.push(w);
    const dur = w.endMs - startMs;
    if (
      (SENTENCE_END.test(w.word) && dur >= sentenceFloor) ||
      (CLAUSE_BREAK.test(w.word) && dur >= target * 1.15) ||
      dur >= maxMs
    ) {
      flush();
    }
  }
  flush();
  return beats;
}

interface GeminiQuery {
  index: number;
  visual_query?: string;
  ai_prompt?: string;
}

export interface PlannedVisual {
  /** Short concrete stock-search query (3–9 words). */
  query: string;
  /** Rich 30–60 word generation prompt for AI beats (nano-banana / Veo). */
  aiPrompt?: string;
}

/**
 * Default "split"/visual prompt — the editable guidance that tells the model what
 * to show on screen for each beat. A channel's `visual_prompt` overrides this.
 * The JSON-contract scaffolding (numbered list + return format) is always added
 * around it, so a channel only edits the creative guidance, never the contract.
 */
export const DEFAULT_VISUAL_GUIDANCE =
  "You are sourcing B-roll for a documentary-style narration. Choose what a viewer should see on screen " +
  "for each line: concrete nouns, places and actions — searchable, real-world imagery, never abstract concepts. " +
  "Always depict what the line actually says; any style preference only shapes the look, not the subject.";

/** Ask Gemini for a concrete visual search query (+ AI prompt) per beat. Best-effort. */
async function planVisualQueries(
  beats: { index: number; text: string }[],
  runId: string,
  guidance?: string,
  scriptContext?: string
): Promise<Map<number, PlannedVisual>> {
  const out = new Map<number, PlannedVisual>();
  const apiKey = getSetting("GOOGLE_API_KEY");
  if (!apiKey) {
    log(runId, "warn", "GOOGLE_API_KEY not set — using beat text as the visual query", { stage: "plan" });
    return out;
  }
  const model = getSetting("SCENE_SPLIT_MODEL") || "gemini-flash-latest";
  const numbered = beats.map((b) => `[${b.index}] ${b.text}`).join("\n");
  // The contract below is FIXED scaffolding (not editable by the channel prompt):
  // the literal-content rule prevents a style-heavy channel prompt from steering
  // every beat to the same scenery regardless of what the narration says.
  const prompt =
    `${(guidance && guidance.trim()) || DEFAULT_VISUAL_GUIDANCE}\n\n` +
    (scriptContext ? `Overall video context (use it to keep visuals coherent): "${scriptContext}"\n\n` : "") +
    `Narration lines:\n${numbered}\n\n` +
    `For EACH line return BOTH:\n` +
    `- "visual_query": 3-9 words of concrete nouns/actions that LITERALLY depict what this line says. ` +
    `Style/region guidance above only flavors HOW it looks — it must never replace WHAT the line is about.\n` +
    `- "ai_prompt": a 30-60 word PHOTOREALISTIC, real-world documentary image-generation prompt for the same line ` +
    `(concrete subject, real setting, composition, lighting), consistent with the overall video topic above. ` +
    `It must depict a believable real photograph — NEVER fantasy, sci-fi, surreal, abstract, magical or artistic imagery, ` +
    `even if the sentence is metaphorical (translate metaphors into a literal real-world object/scene). NO on-screen text.\n\n` +
    `Return STRICTLY a JSON array, one object per line IN ORDER: {"index": <int>, "visual_query": "<string>", "ai_prompt": "<string>"}. No markdown.`;
  // Gemini under load returns 503 ("high demand") — retry with backoff, then
  // once on a fallback model, before giving up to the keyword fallback. A failed
  // plan is the single biggest quality killer (raw sentences → bad matches +
  // baked-in text), so we try hard here.
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.5, maxOutputTokens: 20000, thinkingConfig: { thinkingBudget: 0 } },
  });
  // Retry ladder: two shots at the configured model, then progressively less
  // busy fallbacks — 2.5-flash-lite usually has spare capacity during the
  // "high demand" windows that 503 the main flash model.
  const ladder = [...new Set([model, "gemini-2.5-flash", "gemini-2.5-flash-lite"])];
  let lastErr = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const useModel = ladder[Math.min(attempt === 0 ? 0 : attempt - 1, ladder.length - 1)];
    if (attempt > 0) await new Promise((r) => setTimeout(r, 4000 * attempt));
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${useModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
      // 45s hard timeout: a hung Gemini request once stalled planning for
      // minutes — better to abort and retry than to wait indefinitely.
      const ctrl = new AbortController();
      const tt = setTimeout(() => ctrl.abort(), 45_000);
      let r: Response;
      try {
        r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: ctrl.signal });
      } catch (e) {
        throw e instanceof Error && e.name === "AbortError" ? new Error("Gemini timeout after 45s") : e;
      } finally {
        clearTimeout(tt);
      }
      if (!r.ok) throw new Error(`Gemini ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      const arr = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] ?? text) as GeminiQuery[];
      for (const q of arr) {
        if (typeof q.index === "number" && q.visual_query) {
          out.set(q.index, { query: q.visual_query.trim(), aiPrompt: q.ai_prompt?.trim() || undefined });
        }
      }
      return out;
    } catch (e) {
      lastErr = (e as Error).message;
      // 404 "model no longer available" is retryable here because the next
      // attempt climbs the model ladder.
      const transient = /503|429|404|overloaded|high demand|no longer available|fetch failed|timeout/i.test(lastErr);
      if (!transient) break;
      log(runId, "warn", `Gemini attempt ${attempt + 1}/5 failed (${lastErr.slice(0, 100)}) — retrying`, { stage: "plan" });
    }
  }
  log(runId, "warn", `Visual-query planning failed (${lastErr.slice(0, 120)}) — using keyword fallback`, {
    stage: "plan",
  });
  return out;
}

// When Gemini is unavailable, we must NOT feed the raw narration sentence as the
// visual query — image models (nano-banana/Veo) render it as on-screen text, and
// stock search treats a whole sentence poorly. Reduce it to a few keywords.
const STOPWORDS = new Set(
  ("the a an and or but of to in on for with by at from as is are was were be been being this that these those it its " +
    "you your we our they their he she his her will would can could should what why how when where who whom about into " +
    "over under then than so just most more very really there here i me my do does did have has had not no yes if then " +
    "this video understand end").split(/\s+/)
);
function keywordsFrom(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  const kept = words.filter((w) => w.length > 2 && !STOPWORDS.has(w));
  return (kept.length ? kept : words).slice(0, 8).join(" ");
}

/** Evenly-spread `count` indices across `total` (always includes 0 if count>0). */
function spread(total: number, count: number): Set<number> {
  const picks = new Set<number>();
  if (count <= 0 || total <= 0) return picks;
  if (count >= total) {
    for (let i = 0; i < total; i++) picks.add(i);
    return picks;
  }
  const step = total / count;
  for (let i = 0; picks.size < count && i < total; i++) picks.add(Math.floor(i * step));
  return picks;
}

export async function planBeats(
  words: WordTiming[],
  opts: {
    secondsPerVisual: number;
    avatarPercent: number;
    realPercent: number;
    hasAvatar: boolean;
    runId: string;
    /** Channel's editable visual/"split" guidance; default used when empty. */
    visualPrompt?: string;
  }
): Promise<Beat[]> {
  const minSec = Math.max(1.5, Number(getSetting("BEAT_MIN_SEC") || "3"));
  const maxSec = Math.max(minSec + 1, Number(getSetting("BEAT_MAX_SEC") || "10"));
  const base = buildBeats(words, opts.secondsPerVisual, minSec, maxSec);
  if (base.length === 0) return [];

  // 1. Choose avatar beats (only if an avatar is selected for this run).
  // The hook (beat 0, full-screen) is free — it does not consume the percent —
  // so the avatar keeps reappearing THROUGHOUT the video, not just at the start:
  // extra avatar beats are spread evenly over the rest of the timeline and
  // alternate split-screen → full-screen → split-screen…
  const avatarSet = new Set<number>();
  const fullSet = new Set<number>([0]);
  if (opts.hasAvatar && opts.avatarPercent > 0) {
    avatarSet.add(0);
    const extra = Math.round((base.length * Math.min(100, opts.avatarPercent)) / 100);
    if (extra > 0 && base.length > 1) {
      const step = (base.length - 1) / extra;
      let ordinal = 0;
      for (let i = 1; i <= extra; i++) {
        const idx = Math.min(base.length - 1, Math.max(1, Math.round((i - 0.5) * step)));
        if (avatarSet.has(idx)) continue;
        avatarSet.add(idx);
        ordinal++;
        if (ordinal % 2 === 0) fullSet.add(idx); // every 2nd reappearance is full-screen
      }
    }
  }

  // 2. Visual queries from Gemini for the non-avatar (and split) beats, with the
  // opening of the script as shared context so per-beat choices stay coherent.
  const scriptContext = words.slice(0, 60).map((w) => w.word).join(" ");
  // Full-screen avatar beats need no visual; broll + split beats do.
  const visualBeats = base.filter((b) => !(avatarSet.has(b.index) && fullSet.has(b.index)));
  const queries = await planVisualQueries(
    visualBeats.map((b) => ({ index: b.index, text: b.text })),
    opts.runId,
    opts.visualPrompt,
    scriptContext
  );

  // 3. Assemble beats with layout.
  const beats: Beat[] = base.map((b) => {
    let layout: BeatLayout = "broll";
    if (avatarSet.has(b.index)) layout = fullSet.has(b.index) ? "avatar" : "split";
    const planned = queries.get(b.index);
    const visualQuery = layout === "avatar" ? "" : planned?.query || keywordsFrom(b.text);
    return { ...b, layout, visualQuery, aiPrompt: planned?.aiPrompt, source: "ai" };
  });

  // 4. Assign real vs AI across the visual beats (broll + split), evenly spread.
  const visual = beats.filter((b) => b.layout !== "avatar");
  const realCount = Math.round((visual.length * Math.max(0, Math.min(100, opts.realPercent))) / 100);
  const realOrdinals = spread(visual.length, realCount);
  let ordinal = 0;
  for (const b of beats) {
    if (b.layout === "avatar") continue;
    b.source = realOrdinals.has(ordinal) ? "real" : "ai";
    ordinal++;
  }

  const c = { avatar: 0, split: 0, broll: 0 };
  for (const b of beats) c[b.layout]++;
  const realN = beats.filter((b) => b.layout !== "avatar" && b.source === "real").length;
  const aiN = beats.filter((b) => b.layout !== "avatar" && b.source === "ai").length;
  log(
    opts.runId,
    "success",
    `Plan: ${beats.length} beats · avatar=${c.avatar} split=${c.split} broll=${c.broll} · real=${realN} ai=${aiN}`,
    { stage: "plan" }
  );
  return beats;
}
