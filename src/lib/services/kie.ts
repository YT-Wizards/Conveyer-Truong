import fs from "node:fs";
import { getSetting } from "../settings";
import { defaultAiModel } from "../providers";
import { checkCancelled } from "../cancellation";

/**
 * kie.ai provider — nano-banana (image) + Veo (video).
 *
 * Two API families with DIFFERENT shapes (confirmed in research):
 *  - Jobs/Market API (nano-banana): POST /api/v1/jobs/createTask → taskId;
 *    GET /api/v1/jobs/recordInfo → data.state + data.resultJson (a JSON STRING
 *    you must parse → resultUrls[0]).
 *  - Veo dedicated API: POST /api/v1/veo/generate → taskId;
 *    GET /api/v1/veo/record-info → data.successFlag (int) + data.response.resultUrls (array).
 * Auth: `Authorization: Bearer <KIE_API_KEY>`. See docs/DESIGN.md.
 */

const BASE = "https://api.kie.ai";

function kieKey(): string {
  const k = getSetting("KIE_API_KEY");
  if (!k) throw new Error("KIE_API_KEY is not set — paste it in /parametres.");
  return k;
}

/**
 * kie.ai returns application-level errors as HTTP 200 with a non-200 `code` in
 * the body (401 auth, 402 no credits, 422 validation, 429 rate limit, 500 …).
 * Surface those as real errors instead of letting them masquerade as success.
 */
function parseKie<T>(label: string, text: string): T {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`kie.ai ${label}: non-JSON response: ${text.slice(0, 200)}`);
  }
  const code = (j as { code?: number }).code;
  const msg = (j as { msg?: string }).msg;
  if (typeof code === "number" && code !== 200) {
    throw new Error(`kie.ai ${label} code ${code}: ${msg || text.slice(0, 200)}`);
  }
  return j as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── request resilience: dead-socket detection without double-billing ─────────
// A naked fetch() in Node has NO timeout. When the machine sleeps, in-flight TCP
// connections die SILENTLY (no RST, no close), so the fetch waits on a dead socket
// forever — even after wake. A hung beat holds its VISUAL_CONCURRENCY slot
// permanently, so 3 hangs = the whole pipeline dead with no error. That is exactly
// how a client's 554-beat run froze twice. Hence: every fetch in this file is
// bounded. But a timeout must NEVER be turned into a blind retry — see below.

/** ~1000× headroom: a healthy poll returns in ~50ms and a healthy createTask in
 *  ~1–2s. At 60s this can only fire on a genuinely dead socket, never on
 *  healthy-but-slow traffic. A DEAD-CONNECTION DETECTOR, not a performance limit. */
const KIE_API_TIMEOUT_MS = 60_000;

/** Result media (a Veo 1080p mp4) is far bigger than an API JSON and rides a CDN,
 *  so it gets a much looser ceiling: minutes are legitimate on a slow line, and
 *  only a socket that is actually dead stays silent for 5 whole minutes. */
const KIE_DOWNLOAD_TIMEOUT_MS = 300_000;

/** Flatten message + `code` down the `cause` chain. Node's fetch buries the real
 *  network failure (ECONNRESET, ENOTFOUND) in `cause`, surfacing only a generic
 *  TypeError("fetch failed"), so matching the top-level message alone is blind. */
function errorChainText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    const o = cur as { name?: string; message?: string; code?: string; cause?: unknown };
    if (o.name) parts.push(o.name);
    if (o.message) parts.push(o.message);
    if (o.code) parts.push(o.code);
    cur = o.cause;
  }
  return parts.join(" | ");
}

/** Did WE hang up (timeout ceiling, or a caller's cancellation signal)? Classified
 *  by the structured `name` first — AbortSignal.timeout yields TimeoutError, a manual
 *  abort yields AbortError — with the message/cause chain only as a fallback guard
 *  (mirrors isTransientElevenLabsError in elevenlabs-voiceover.ts). */
function isOurAbort(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  return /TimeoutError|AbortError|operation was aborted/i.test(errorChainText(e));
}

/** Errors that PROVE the request never landed on kie.ai: the socket never opened
 *  (DNS/refused) or died before a reply. Safe to re-send even a billable POST —
 *  no task can have been created. Anything else is treated as "unknown outcome". */
function provesRequestNeverArrived(e: unknown): boolean {
  return /fetch failed|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo/i.test(errorChainText(e));
}

/** Compose our timeout with any caller signal, so cancellation still wins early. */
function signalFor(init: RequestInit, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return init.signal ? AbortSignal.any([init.signal, t]) : t;
}

interface KiePolicy {
  timeoutMs: number;
  /**
   * TRUE only for FREE + IDEMPOTENT requests (polls, result downloads): the job
   * generates on kie.ai's servers regardless of our connection, so hanging up and
   * asking again cannot lose or duplicate work — this is what rescues a dead socket.
   *
   * FALSE for BILLABLE createTask. An aborted POST may well have REACHED kie.ai and
   * created (and charged for) a task; we simply never saw the reply. Re-sending would
   * create a SECOND task and charge the customer twice — the exact bug already shipped
   * and fixed in elevenlabs-voiceover.ts. Losing one beat's image (it falls back to
   * stock/AI) is vastly cheaper than a double charge.
   */
  retryOnTimeout: boolean;
}

/** BILLABLE: createTask/generate. Our own abort is terminal. */
const BILLABLE_POST: KiePolicy = { timeoutMs: KIE_API_TIMEOUT_MS, retryOnTimeout: false };
/** FREE + IDEMPOTENT: recordInfo / record-info polls. Re-asking costs nothing. */
const IDEMPOTENT_GET: KiePolicy = { timeoutMs: KIE_API_TIMEOUT_MS, retryOnTimeout: true };

/** fetch + text with retries on transient failures (network error, 429, 5xx), bounded
 *  by a per-request timeout. Whether OUR OWN timeout is retryable is the caller's
 *  call — see KiePolicy.retryOnTimeout; getting that wrong costs real money. */
export async function kieFetchText(url: string, init: RequestInit, label: string, policy: KiePolicy): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(url, { ...init, signal: signalFor(init, policy.timeoutMs) });
    } catch (e) {
      if (isOurAbort(e)) {
        // We hung up. For a billable POST the server may already have the task —
        // stop here and say why, in words an operator can act on.
        if (!policy.retryOnTimeout) {
          throw new Error(
            `kie.ai ${label}: timed out after ${policy.timeoutMs / 1000}s — not retried ` +
              `(a retry could create a second billable task)`
          );
        }
        if (attempt < 3) {
          await sleep(2000 * attempt);
          continue;
        }
        throw new Error(`kie.ai ${label}: timed out after ${policy.timeoutMs / 1000}s`);
      }
      // A genuine connection error: the request never arrived, so re-sending is safe
      // even when billable. An unknown error on a billable POST is NOT re-sent.
      if (attempt < 3 && (policy.retryOnTimeout || provesRequestNeverArrived(e))) {
        await sleep(2000 * attempt);
        continue;
      }
      throw new Error(`kie.ai ${label}: ${(e as Error).message}`);
    }
    const text = await r.text();
    if (r.ok) return text;
    // The server answered and rejected → it definitely did not create a task.
    if ((r.status === 429 || r.status >= 500) && attempt < 3) {
      await sleep(2000 * attempt);
      continue;
    }
    throw new Error(`kie.ai ${label} ${r.status}: ${text.slice(0, 250)}`);
  }
}

export async function kiePost<T>(pathName: string, body: unknown): Promise<T> {
  const text = await kieFetchText(
    `${BASE}${pathName}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${kieKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    pathName,
    BILLABLE_POST // creates a billable task — our own timeout must never re-send it
  );
  return parseKie<T>(pathName, text);
}

export async function kieGet<T>(pathWithQuery: string): Promise<T> {
  const text = await kieFetchText(
    `${BASE}${pathWithQuery}`,
    { headers: { Authorization: `Bearer ${kieKey()}` } },
    pathWithQuery,
    IDEMPOTENT_GET // free poll — hanging up and re-asking is the dead-socket rescue
  );
  return parseKie<T>(pathWithQuery, text);
}

function toBananaAspect(ratio: string): string {
  // Accept "16:9"/"9:16"/"1:1" etc.; default 16:9 for landscape documentary.
  return /^\d+:\d+$/.test(ratio) ? ratio : "16:9";
}

// ── nano-banana image (Jobs API) ─────────────────────────────────────────────

interface CreateTaskResp {
  code?: number;
  msg?: string;
  data?: { taskId?: string };
}
interface JobRecordResp {
  data?: {
    state?: string; // waiting | queuing | generating | success | fail
    resultJson?: string;
    failCode?: string;
    failMsg?: string;
    progress?: number;
  };
}

/** Generate one image from a text prompt via nano-banana. Returns the image URL. */
export async function generateImageUrl(
  runId: string,
  prompt: string,
  aspectRatio = "16:9"
): Promise<string> {
  const model = getSetting("KIE_IMAGE_MODEL") || defaultAiModel("kie", "image");
  if (runId) checkCancelled(runId); // never start a new billable kie job for a cancelled run
  const created = await kiePost<CreateTaskResp>("/api/v1/jobs/createTask", {
    model,
    input: {
      prompt: prompt.slice(0, 5000),
      output_format: "png",
      aspect_ratio: toBananaAspect(aspectRatio),
      nsfw_checker: false,
    },
  });
  const taskId = created.data?.taskId;
  if (!taskId) throw new Error(`kie.ai createTask returned no taskId: ${JSON.stringify(created).slice(0, 200)}`);

  const DEADLINE = Date.now() + 5 * 60 * 1000;
  let delay = 4000;
  while (Date.now() < DEADLINE) {
    if (runId) checkCancelled(runId);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay + 1500, 12000);
    const rec = await kieGet<JobRecordResp>(`/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`);
    const state = rec.data?.state;
    if (state === "success" && rec.data?.resultJson) {
      try {
        const parsed = JSON.parse(rec.data.resultJson) as { resultUrls?: string[] };
        const url = parsed.resultUrls?.[0];
        if (url) return url;
      } catch {}
      throw new Error("kie.ai nano-banana success but no resultUrls");
    }
    if (state === "fail") throw new Error(`kie.ai nano-banana failed: ${rec.data?.failMsg || rec.data?.failCode || "unknown"}`);
  }
  throw new Error("kie.ai nano-banana timed out");
}

// ── Veo video (dedicated API) ────────────────────────────────────────────────

interface VeoRecordResp {
  data?: {
    successFlag?: number; // 0 generating, 1 success, 2/3 failed
    response?: { resultUrls?: string[] };
    errorMessage?: string;
    errorCode?: string | null;
  };
}

function toVeoAspect(ratio: string): string {
  if (ratio === "9:16") return "9:16";
  return "16:9";
}

/** Generate a video from a text prompt via Veo. Returns the video URL. */
export async function generateVideoUrl(
  runId: string,
  prompt: string,
  aspectRatio = "16:9",
  durationSec = 8
): Promise<string> {
  const model = getSetting("KIE_VIDEO_MODEL") || defaultAiModel("kie", "video");
  const duration = durationSec <= 4 ? 4 : durationSec <= 6 ? 6 : 8;
  if (runId) checkCancelled(runId); // never start a new billable kie job for a cancelled run
  const created = await kiePost<CreateTaskResp>("/api/v1/veo/generate", {
    prompt: prompt.slice(0, 5000),
    model,
    generationType: "TEXT_2_VIDEO",
    aspect_ratio: toVeoAspect(aspectRatio),
    duration,
    resolution: "1080p",
    enableTranslation: false,
  });
  const taskId = created.data?.taskId;
  if (!taskId) throw new Error(`kie.ai veo generate returned no taskId: ${JSON.stringify(created).slice(0, 200)}`);

  const DEADLINE = Date.now() + 12 * 60 * 1000;
  let delay = 6000;
  while (Date.now() < DEADLINE) {
    if (runId) checkCancelled(runId);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay + 2000, 20000);
    const rec = await kieGet<VeoRecordResp>(`/api/v1/veo/record-info?taskId=${encodeURIComponent(taskId)}`);
    const flag = rec.data?.successFlag;
    if (flag === 1) {
      const url = rec.data?.response?.resultUrls?.[0];
      if (url) return url;
      throw new Error("kie.ai Veo success but no resultUrls");
    }
    if (flag === 2 || flag === 3) {
      throw new Error(`kie.ai Veo failed: ${rec.data?.errorMessage || rec.data?.errorCode || "unknown"}`);
    }
  }
  throw new Error("kie.ai Veo timed out");
}

/** Download a kie.ai result URL to disk. Bounded + freely retryable: the result is
 *  already generated and paid for, so re-fetching its URL costs nothing and cannot
 *  duplicate work — the same reasoning that makes a poll safe to retry. The signal
 *  covers the body stream too, so a socket that dies mid-download aborts instead of
 *  hanging the beat forever. */
export async function downloadKie(url: string, outPath: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(KIE_DOWNLOAD_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`kie.ai download ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.byteLength === 0) throw new Error("kie.ai download empty");
      fs.writeFileSync(outPath, buf);
      return;
    } catch (e) {
      if (attempt >= 3) {
        throw isOurAbort(e)
          ? new Error(`kie.ai download: timed out after ${KIE_DOWNLOAD_TIMEOUT_MS / 1000}s`)
          : (e as Error);
      }
      await sleep(2000 * attempt);
    }
  }
}

/**
 * Generate an AI portrait image from a description and save it to `outPath`
 * (used to create an avatar from text). Returns outPath.
 */
export async function generateAvatarImage(prompt: string, outPath: string): Promise<string> {
  // 16:9 on purpose: HeyGen renders a talking photo at the photo's own aspect,
  // so a wide reference photo = a true full-frame 16:9 presenter (no pillarbox,
  // no blur-fill needed). Waist-up framing keeps the face large enough for good
  // lip-sync while still showing a believable environment.
  const styled =
    `${prompt}. Photorealistic medium shot, waist-up, centered, looking straight at the camera, ` +
    `natural realistic environment with soft depth of field, natural lighting, ultra-detailed, 4k. ` +
    `Wide 16:9 cinematic framing. No text, no watermark.`;
  const url = await generateImageUrl("", styled, "16:9");
  await downloadKie(url, outPath);
  return outPath;
}
