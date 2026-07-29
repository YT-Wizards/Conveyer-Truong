import fs from "node:fs";
import { getSetting } from "../settings";
import { defaultAiModel } from "../providers";
import { checkCancelled } from "../cancellation";
import { assertStillDecodable } from "./ken-burns";

/**
 * GPT Image provider — OpenAI-compatible `/images/generations` endpoint.
 *
 * Points at any OpenAI-compatible gateway via GPT_IMAGE_BASE_URL (default:
 * v98store, which serves `gpt-image-2`). Unlike kie/69labs/Magnific there is NO
 * job queue: the request is synchronous and returns the image inline, either as
 * `data[0].b64_json` (the usual gpt-image behavior) or `data[0].url` (some
 * gateways). Both shapes are handled.
 *
 * Image-only — this provider has no video model, so the caller always takes the
 * still + Ken Burns path.
 *
 * Auth: `Authorization: Bearer <GPT_IMAGE_API_KEY>`.
 */

const DEFAULT_BASE = "https://v98store.com/v1";
const REQUEST_TIMEOUT_MS = 180_000; // gpt-image-2 can take >60s for a 1536px render
const DOWNLOAD_TIMEOUT_MS = 60_000;

function gptKey(): string {
  const k = getSetting("GPT_IMAGE_API_KEY");
  if (!k) throw new Error("GPT_IMAGE_API_KEY is not set — paste it in /settings.");
  return k;
}

/** Base URL without a trailing slash, so path joins stay predictable. */
function gptBase(): string {
  return (getSetting("GPT_IMAGE_BASE_URL") || DEFAULT_BASE).replace(/\/+$/, "");
}

/** True when the provider is usable — lets callers skip it without a thrown error. */
export function gptImageConfigured(): boolean {
  return Boolean(getSetting("GPT_IMAGE_API_KEY"));
}

/**
 * gpt-image sizes are fixed enums, not free-form ratios. Map our aspect strings
 * onto the three supported sizes; anything unknown falls back to landscape.
 */
function toGptSize(aspectRatio: string): string {
  if (aspectRatio === "9:16") return "1024x1536";
  if (aspectRatio === "1:1") return "1024x1024";
  return "1536x1024";
}

interface ImagesResponse {
  data?: { b64_json?: string; url?: string }[];
  error?: { message?: string; type?: string; code?: string };
}

/**
 * OpenAI-compatible gateways report application errors two ways: a real HTTP
 * error status, or HTTP 200 with an `error` object in the body. Surface both.
 */
function parseImages(text: string): ImagesResponse {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`GPT Image: non-JSON response: ${text.slice(0, 200)}`);
  }
  const err = (j as ImagesResponse).error;
  if (err) throw new Error(`GPT Image: ${err.message || err.code || err.type || "unknown error"}`);
  return j as ImagesResponse;
}

async function downloadTo(url: string, outPath: string): Promise<void> {
  const r = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`GPT Image download ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.byteLength === 0) throw new Error("GPT Image download empty");
  fs.writeFileSync(outPath, buf);
}

/**
 * Gateways occasionally return a truncated payload that still base64-decodes to
 * a non-empty buffer (seen live: a PNG whose zlib stream dies mid-file). Validate
 * with a full decode and delete the file on failure, so the throw lands in the
 * caller's retry loop and the image is regenerated instead of shipped downstream.
 */
function ensureValidImage(outPath: string): void {
  try {
    assertStillDecodable(outPath);
  } catch (e) {
    try { fs.unlinkSync(outPath); } catch {}
    throw new Error(`GPT Image returned a corrupt image: ${(e as Error).message.slice(0, 200)}`);
  }
}

/**
 * Generate one image and write it to `outPath`. Retries GPT_IMAGE_RETRIES times
 * on transient failures; throws once they're exhausted so the caller's own
 * regen/fallback loop takes over.
 */
export async function generateGptImage(
  runId: string,
  prompt: string,
  aspectRatio = "16:9",
  outPath: string
): Promise<void> {
  const model = getSetting("GPT_IMAGE_MODEL") || defaultAiModel("gpt", "image");
  const retries = Math.max(1, Math.min(6, Number(getSetting("GPT_IMAGE_RETRIES") || "3")));
  let lastErr: Error | null = null;

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (runId) checkCancelled(runId); // never start a new billable job for a cancelled run
    try {
      const r = await fetch(`${gptBase()}/images/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gptKey()}`,
        },
        body: JSON.stringify({
          model,
          prompt: prompt.slice(0, 5000),
          n: 1,
          size: toGptSize(aspectRatio),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await r.text();
      if (!r.ok) {
        // Body may still carry a structured error — prefer its message.
        try {
          parseImages(text);
        } catch (inner) {
          throw inner;
        }
        throw new Error(`GPT Image HTTP ${r.status}: ${text.slice(0, 200)}`);
      }
      const j = parseImages(text);
      const first = j.data?.[0];
      if (first?.b64_json) {
        const buf = Buffer.from(first.b64_json, "base64");
        if (buf.byteLength === 0) throw new Error("GPT Image returned an empty b64_json");
        fs.writeFileSync(outPath, buf);
        ensureValidImage(outPath);
        return;
      }
      if (first?.url) {
        await downloadTo(first.url, outPath);
        ensureValidImage(outPath);
        return;
      }
      throw new Error(`GPT Image returned no image: ${text.slice(0, 200)}`);
    } catch (e) {
      lastErr = e as Error;
      // A cancelled run must abort immediately — never burn the remaining retries.
      if (runId) checkCancelled(runId);
      if (attempt < retries) await new Promise((res) => setTimeout(res, 1500 * attempt));
    }
  }
  throw lastErr ?? new Error("GPT Image failed");
}
