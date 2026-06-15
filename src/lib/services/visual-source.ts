import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getSetting } from "../settings";
import { log } from "../logger";
import { kenBurns } from "./ken-burns";
import { animateScene } from "./img2vid";
import { generateImageUrl, generateVideoUrl, downloadKie } from "./kie";
import {
  searchPexelsVideos,
  pickBestVideoFile,
  visualPromptToQuery,
  type Orientation,
} from "./stock-footage";
import type { Scene } from "./scene-split";
import type { Beat } from "./studio-plan";
import { DATA_DIR } from "../run-paths";

/**
 * Visual source — produces ONE mp4 per visual beat.
 *
 * For source = "real": search the configured footage providers in priority
 * order. A video hit is downloaded as-is; a still-image hit gets the Ken Burns
 * zoom into a clip. For source = "ai" (or when every real provider fails): the
 * 69labs/Grok text-to-video engine generates the clip. A beat is never empty —
 * real failures fall back to AI, AI failure throws.
 *
 * Default safe stack (licensed/CC): Pexels, Pixabay, Openverse, Wikimedia.
 * yt-dlp is an opt-in power source, OFF by default (copyright/ToS risk).
 * See docs/DESIGN.md.
 */

export interface VisualResult {
  path: string;
  kind: "video" | "image" | "ai";
  provider: string;
  attribution?: { author?: string | null; sourceUrl?: string; license?: string | null };
}

type ProviderKind = "video" | "image";
interface ProviderHit {
  kind: ProviderKind;
  /** Direct download URL (video file or image file). */
  url: string;
  /** Stable dedupe id, e.g. "pexels:123". */
  dedupeId: string;
  /** Small preview image the vision scorer actually looks at (a video's poster
   *  frame, or the image itself). Undefined → scored by title text only. */
  thumbUrl?: string;
  author?: string | null;
  sourceUrl?: string;
  license?: string | null;
  /** Which provider produced it (filled by gatherCandidates). */
  provider?: string;
}

function orientationSetting(): Orientation {
  const o = (getSetting("STOCK_FOOTAGE_ORIENTATION") || "landscape").toLowerCase();
  return o === "portrait" || o === "square" ? (o as Orientation) : "landscape";
}

async function downloadToFile(url: string, outPath: string, headers?: Record<string, string>): Promise<void> {
  // Retry on rate-limit / transient server errors with backoff. Wikimedia
  // (upload.wikimedia.org) 429s aggressively under the parallel beat load, which
  // used to throw away high-scoring matches; a short backoff usually clears it.
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 * attempt));
    const resp = await fetch(url, headers ? { headers } : undefined);
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength === 0) throw new Error(`empty download: ${url.slice(0, 120)}`);
      fs.writeFileSync(outPath, buf);
      return;
    }
    lastErr = `download ${resp.status}: ${url.slice(0, 120)}`;
    if (resp.status !== 429 && resp.status < 500) break; // not transient → stop
  }
  throw new Error(lastErr);
}

const UA = "FacelessVideoGenerator/0.1 (local video tool; contact: operator)";

// ── Providers ────────────────────────────────────────────────────────────────

/**
 * `minDurSec` = the beat's duration. A clip shorter than the beat gets looped by
 * the compositor, which reads as a jarring visible repeat — so we ask Pexels for
 * clips that cover the whole beat first, and only fall back to the global
 * minimum (shorter clips) when that returns nothing.
 */
async function pexelsSearch(query: string, runId: string, minDurSec?: number): Promise<ProviderHit[]> {
  const globalMin = Math.max(0, Number(getSetting("STOCK_FOOTAGE_MIN_DURATION") || "3"));
  const wanted = Math.max(globalMin, Math.ceil(minDurSec ?? 0));
  const maxH = Math.max(360, Number(getSetting("STOCK_FOOTAGE_MAX_HEIGHT") || "1080"));

  const search = (minDuration: number) =>
    searchPexelsVideos(query, { orientation: orientationSetting(), minDuration, perPage: 15, runId });

  let videos = await search(wanted);
  if (videos.length === 0 && wanted > globalMin) videos = await search(globalMin);

  const hits: ProviderHit[] = [];
  for (const v of videos) {
    const file = pickBestVideoFile(v, { maxHeight: maxH });
    if (file) {
      hits.push({
        kind: "video",
        url: file.link,
        dedupeId: `pexels:${v.id}`,
        thumbUrl: v.image, // poster frame — what the vision scorer judges
        author: v.user?.name ?? null,
        sourceUrl: v.url,
        license: "Pexels License",
      });
    }
  }
  return hits;
}

async function pixabayVideoSearch(query: string, minDurSec?: number): Promise<ProviderHit[]> {
  const key = getSetting("PIXABAY_API_KEY");
  if (!key) return [];
  const orient = orientationSetting();
  const url = new URL("https://pixabay.com/api/videos/");
  url.searchParams.set("key", key);
  url.searchParams.set("q", query.slice(0, 100));
  url.searchParams.set("video_type", "film");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("per_page", "20");
  if (orient !== "square") url.searchParams.set("orientation", orient === "portrait" ? "vertical" : "horizontal");
  const resp = await fetch(url, { headers: { "User-Agent": UA } });
  if (!resp.ok) throw new Error(`Pixabay videos ${resp.status}`);
  const data = (await resp.json()) as {
    hits?: { id: number; duration?: number; pageURL?: string; user?: string; videos?: Record<string, { url: string; width: number; height: number }> }[];
  };
  const all = (data.hits ?? [])
    .map((h): (ProviderHit & { durationSec?: number }) | null => {
      const v = h.videos?.large?.url ? h.videos.large : h.videos?.medium;
      if (!v?.url) return null;
      return { kind: "video", url: v.url, dedupeId: `pixabay:${h.id}`, author: h.user ?? null, sourceUrl: h.pageURL, license: "Pixabay License", durationSec: h.duration };
    })
    .filter((x): x is ProviderHit & { durationSec?: number } => x !== null);
  // Prefer clips that cover the whole beat (no visible looping); fall back to all.
  const want = Math.ceil(minDurSec ?? 0);
  const covering = want > 0 ? all.filter((h) => (h.durationSec ?? 0) >= want) : all;
  return covering.length > 0 ? covering : all;
}

async function pixabayImageSearch(query: string): Promise<ProviderHit[]> {
  const key = getSetting("PIXABAY_API_KEY");
  if (!key) return [];
  const url = new URL("https://pixabay.com/api/");
  url.searchParams.set("key", key);
  url.searchParams.set("q", query.slice(0, 100));
  url.searchParams.set("image_type", "photo");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("per_page", "30");
  url.searchParams.set("min_width", "1280");
  url.searchParams.set("orientation", orientationSetting() === "portrait" ? "vertical" : "horizontal");
  const resp = await fetch(url, { headers: { "User-Agent": UA } });
  if (!resp.ok) throw new Error(`Pixabay images ${resp.status}`);
  const data = (await resp.json()) as {
    hits?: { id: number; pageURL?: string; user?: string; largeImageURL?: string; fullHDURL?: string; webformatURL?: string; previewURL?: string }[];
  };
  return (data.hits ?? [])
    .map((h): ProviderHit | null => {
      const u = h.fullHDURL || h.largeImageURL;
      if (!u) return null;
      return { kind: "image", url: u, dedupeId: `pixabay-img:${h.id}`, thumbUrl: h.webformatURL || h.previewURL || u, author: h.user ?? null, sourceUrl: h.pageURL, license: "Pixabay License" };
    })
    .filter((x): x is ProviderHit => x !== null);
}

async function openverseSearch(query: string): Promise<ProviderHit[]> {
  const url = new URL("https://api.openverse.org/v1/images/");
  url.searchParams.set("q", query);
  url.searchParams.set("license", "pdm,cc0,by,by-sa");
  url.searchParams.set("license_type", "commercial,modification");
  url.searchParams.set("page_size", "20");
  const headers: Record<string, string> = { "User-Agent": UA };
  const token = getSetting("OPENVERSE_TOKEN");
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(url, { headers });
  if (!resp.ok) throw new Error(`Openverse ${resp.status}`);
  const data = (await resp.json()) as {
    results?: { id: string; url?: string; thumbnail?: string; creator?: string; foreign_landing_url?: string; license?: string; attribution?: string }[];
  };
  return (data.results ?? [])
    .filter((r) => r.url)
    .map((r): ProviderHit => ({
      kind: "image",
      url: r.url as string,
      dedupeId: `openverse:${r.id}`,
      thumbUrl: r.thumbnail || r.url,
      author: r.creator ?? null,
      sourceUrl: r.foreign_landing_url,
      license: r.license ?? null,
    }));
}

async function wikimediaSearch(query: string): Promise<ProviderHit[]> {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", "20");
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|mime|extmetadata");
  url.searchParams.set("iiurlwidth", "1920");
  const resp = await fetch(url, { headers: { "User-Agent": UA } });
  if (!resp.ok) throw new Error(`Wikimedia ${resp.status}`);
  const data = (await resp.json()) as {
    query?: { pages?: Record<string, { title?: string; imageinfo?: { url?: string; thumburl?: string; mime?: string; descriptionurl?: string; extmetadata?: Record<string, { value?: string }> }[] }> };
  };
  const pages = data.query?.pages ? Object.values(data.query.pages) : [];
  const hits: ProviderHit[] = [];
  for (const p of pages) {
    const info = p.imageinfo?.[0];
    if (!info) continue;
    const mime = info.mime ?? "";
    // Stills only here (Commons video is webm and would need transcode); prefer the 1920 thumb.
    if (!/^image\//.test(mime)) continue;
    const u = info.thumburl || info.url;
    if (!u) continue;
    hits.push({
      kind: "image",
      url: u,
      dedupeId: `wikimedia:${p.title}`,
      thumbUrl: info.thumburl || u,
      author: info.extmetadata?.Artist?.value?.replace(/<[^>]+>/g, "").slice(0, 120) ?? null,
      sourceUrl: info.descriptionurl,
      license: info.extmetadata?.LicenseShortName?.value ?? null,
    });
  }
  return hits;
}

const PROVIDERS: Record<string, (q: string, runId: string, minDurSec?: number) => Promise<ProviderHit[]>> = {
  pexels: (q, runId, minDurSec) => pexelsSearch(q, runId, minDurSec),
  pixabay: async (q, _runId, minDurSec) => [...(await safe(pixabayVideoSearch(q, minDurSec))), ...(await safe(pixabayImageSearch(q)))],
  openverse: (q) => openverseSearch(q),
  wikimedia: (q) => wikimediaSearch(q),
  archive: (q) => archiveSearch(q),
  web: (q) => googleCseSearch(q),
};

async function safe<T>(p: Promise<T[]>): Promise<T[]> {
  try {
    return await p;
  } catch {
    return [];
  }
}

/**
 * Internet Archive (archive.org) — vast CC/public-domain pool of vintage
 * commercials, industrial & educational films. Opt-in via FOOTAGE_SOURCES
 * ("archive"). Two-step API: advancedsearch for identifiers, then per-item
 * metadata to pick a reasonably small mp4 derivative.
 */
async function archiveSearch(query: string): Promise<ProviderHit[]> {
  const search = new URL("https://archive.org/advancedsearch.php");
  search.searchParams.set("q", `(${query.slice(0, 120)}) AND mediatype:(movies)`);
  search.searchParams.append("fl[]", "identifier");
  search.searchParams.append("fl[]", "title");
  search.searchParams.append("sort[]", "downloads desc");
  search.searchParams.set("rows", "8");
  search.searchParams.set("output", "json");
  const resp = await fetch(search, { headers: { "User-Agent": UA } });
  if (!resp.ok) throw new Error(`archive.org search ${resp.status}`);
  const data = (await resp.json()) as { response?: { docs?: { identifier?: string; title?: string }[] } };
  const docs = (data.response?.docs ?? []).filter((d) => d.identifier).slice(0, 3);

  const hits: ProviderHit[] = [];
  for (const d of docs) {
    try {
      const metaResp = await fetch(`https://archive.org/metadata/${encodeURIComponent(d.identifier!)}`, {
        headers: { "User-Agent": UA },
      });
      if (!metaResp.ok) continue;
      const meta = (await metaResp.json()) as {
        files?: { name?: string; size?: string; format?: string }[];
        metadata?: { licenseurl?: string; creator?: string };
      };
      // Smallest mp4 derivative under 80MB — archive masters are often huge MPEG2.
      const mp4s = (meta.files ?? [])
        .filter((f) => f.name?.toLowerCase().endsWith(".mp4") && Number(f.size || 0) > 0 && Number(f.size) < 80 * 1024 * 1024)
        .sort((a, b) => Number(a.size) - Number(b.size));
      const file = mp4s[0];
      if (!file?.name) continue;
      hits.push({
        kind: "video",
        url: `https://archive.org/download/${encodeURIComponent(d.identifier!)}/${encodeURIComponent(file.name)}`,
        dedupeId: `archive:${d.identifier}`,
        thumbUrl: `https://archive.org/services/img/${encodeURIComponent(d.identifier!)}`,
        author: meta.metadata?.creator ?? null,
        sourceUrl: `https://archive.org/details/${encodeURIComponent(d.identifier!)}`,
        license: meta.metadata?.licenseurl ?? "archive.org item license",
      });
    } catch {
      // skip this item, keep the rest
    }
  }
  return hits;
}

/**
 * Web-wide image search via Google Programmable Search (Custom Search JSON API).
 * Opt-in "web" source: needs GOOGLE_CSE_KEY + GOOGLE_CSE_CX (a search engine with
 * Image search enabled). Returns real photos from across the web — the broadest
 * still-image pool — each scored by the same vision pass. Free tier is 100
 * queries/day, then paid; returns [] when not configured.
 */
async function googleCseSearch(query: string): Promise<ProviderHit[]> {
  const key = getSetting("GOOGLE_CSE_KEY");
  const cx = getSetting("GOOGLE_CSE_CX");
  if (!key || !cx) return [];
  const url = new URL("https://www.googleapis.com/customsearch/v1");
  url.searchParams.set("key", key);
  url.searchParams.set("cx", cx);
  url.searchParams.set("q", query.slice(0, 120));
  url.searchParams.set("searchType", "image");
  url.searchParams.set("num", "8");
  url.searchParams.set("safe", "active");
  url.searchParams.set("imgSize", "large");
  const resp = await fetch(url, { headers: { "User-Agent": UA } });
  if (!resp.ok) throw new Error(`Google CSE ${resp.status}`);
  const data = (await resp.json()) as {
    items?: { link?: string; mime?: string; image?: { thumbnailLink?: string; contextLink?: string } }[];
  };
  return (data.items ?? [])
    .filter((it) => it.link && /^image\//.test(it.mime ?? "image/"))
    .map((it, i): ProviderHit => ({
      kind: "image",
      url: it.link as string,
      dedupeId: `web:${(it.link as string).slice(0, 80)}:${i}`,
      thumbUrl: it.image?.thumbnailLink || it.link,
      author: null,
      sourceUrl: it.image?.contextLink,
      license: "Web (user responsibility)",
    }));
}

function configuredProviders(): string[] {
  const raw = getSetting("FOOTAGE_SOURCES") || "pexels,pixabay,openverse,wikimedia";
  const list = raw
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s in PROVIDERS || s === "youtube");
  return list.length > 0 ? list : ["pexels", "pixabay", "openverse", "wikimedia"];
}

let ytDlpResolved: string | null | undefined;
/**
 * Locate yt-dlp, auto-downloading the standalone binary on first use so the
 * non-technical operator doesn't have to install anything. Order: explicit
 * YT_DLP_PATH → cached download → on PATH → fresh download to the data dir.
 * Returns null if it can't be obtained (YouTube source then no-ops with a log).
 */
async function ensureYtDlp(runId: string): Promise<string | null> {
  if (ytDlpResolved !== undefined) return ytDlpResolved;
  const explicit = getSetting("YT_DLP_PATH");
  if (explicit && fs.existsSync(explicit)) return (ytDlpResolved = explicit);

  const isWin = process.platform === "win32";
  const binDir = path.join(DATA_DIR, "bin");
  const cached = path.join(binDir, isWin ? "yt-dlp.exe" : "yt-dlp");
  if (fs.existsSync(cached)) return (ytDlpResolved = cached);

  // Already on PATH?
  const probe = spawnSync(isWin ? "yt-dlp.exe" : "yt-dlp", ["--version"], { stdio: "ignore", timeout: 15000 });
  if (!probe.error && probe.status === 0) return (ytDlpResolved = isWin ? "yt-dlp.exe" : "yt-dlp");

  // Download the standalone binary once.
  const asset = isWin ? "yt-dlp.exe" : process.platform === "darwin" ? "yt-dlp_macos" : "yt-dlp";
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  try {
    fs.mkdirSync(binDir, { recursive: true });
    log(runId, "info", "Downloading yt-dlp (one-time, for the YouTube source)…", { stage: "visual" });
    await downloadToFile(url, cached);
    if (!isWin) fs.chmodSync(cached, 0o755);
    log(runId, "success", "yt-dlp ready", { stage: "visual" });
    return (ytDlpResolved = cached);
  } catch (e) {
    log(runId, "warn", `Could not obtain yt-dlp (${(e as Error).message.slice(0, 100)}) — YouTube source disabled`, { stage: "visual" });
    return (ytDlpResolved = null);
  }
}

/**
 * Read a YouTube video's license via yt-dlp metadata (no download). Returns true
 * only for Creative Commons ("reuse allowed"). Used to keep the YouTube source to
 * CC-licensed clips by default, which the uploader explicitly allowed others to
 * reuse — dramatically lower Content-ID / copyright risk than arbitrary videos.
 */
function youtubeIsCC(bin: string, id: string): boolean {
  const r = spawnSync(
    bin,
    ["--dump-json", "--skip-download", "--no-warnings", "--no-playlist", `https://www.youtube.com/watch?v=${id}`],
    { encoding: "utf8", timeout: 45000, maxBuffer: 32 * 1024 * 1024 }
  );
  if (r.status !== 0 || !r.stdout) return false;
  try {
    const j = JSON.parse(r.stdout) as { license?: string | null };
    return /creative commons/i.test(j.license ?? "");
  } catch {
    return false;
  }
}

/**
 * yt-dlp YouTube source — OPT-IN and OFF by default (copyright / ToS risk).
 * Only runs when YT_DLP_ENABLED = "1" AND "youtube" is in FOOTAGE_SOURCES.
 * By default (YT_DLP_CC_ONLY="1") only Creative-Commons clips are used — the
 * uploader allowed reuse. The operator is responsible for what they publish.
 */
async function acquireYouTube(
  runId: string,
  query: string,
  beatDurSec: number,
  outPath: string,
  usedIds: Set<string>
): Promise<VisualResult | null> {
  const bin = await ensureYtDlp(runId);
  if (!bin) return null;
  const ccOnly = getSetting("YT_DLP_CC_ONLY") !== "0";
  const need = Math.ceil(beatDurSec) + 1;

  // 1. Search (metadata only, no download). Pull more when CC-only since most
  // get filtered out. The `sp` token is YouTube's "Creative Commons" filter.
  const searchTarget = ccOnly
    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIwAQ%3D%3D`
    : `ytsearch12:${query}`;
  const search = spawnSync(
    bin,
    [searchTarget, "--dump-json", "--flat-playlist", "--no-warnings", "--playlist-end", "12"],
    { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024 }
  );
  if (search.status !== 0 || !search.stdout) {
    log(runId, "debug", `yt-dlp search failed: ${(search.stderr || "").slice(0, 140)}`, { stage: "visual" });
    return null;
  }
  const candidates = search.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as { id?: string; duration?: number };
      } catch {
        return null;
      }
    })
    .filter((c): c is { id: string; duration?: number } => !!c?.id && !usedIds.has(`youtube:${c.id}`))
    .filter((c) => (c.duration == null ? true : c.duration >= need && c.duration <= 3600));

  // 2. Download a beat-length segment from a mid offset (skip intros).
  let checked = 0;
  for (const c of candidates) {
    if (checked >= 3) break;
    usedIds.add(`youtube:${c.id}`);
    // Authoritative CC guard: verify the actual license before downloading.
    if (ccOnly && !youtubeIsCC(bin, c.id)) {
      log(runId, "debug", `Beat: YouTube ${c.id} not Creative-Commons — skipping`, { stage: "visual" });
      continue;
    }
    checked++;
    const start = c.duration && c.duration > 20 ? 8 : 0;
    const dl = spawnSync(
      bin,
      [
        "--download-sections", `*${start}-${start + need}`,
        "--force-keyframes-at-cuts",
        "-f", "bv*[height<=1080]+ba/b[height<=1080]/b",
        "--merge-output-format", "mp4",
        "--no-warnings", "--no-playlist",
        "-o", outPath,
        `https://www.youtube.com/watch?v=${c.id}`,
      ],
      { encoding: "utf8", timeout: 180000, maxBuffer: 16 * 1024 * 1024 }
    );
    if (dl.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      log(runId, "info", `Beat: YouTube clip via yt-dlp (${c.id}${ccOnly ? ", CC" : ""}, ${query})`, { stage: "visual" });
      return {
        path: outPath,
        kind: "video",
        provider: "youtube",
        attribution: {
          sourceUrl: `https://www.youtube.com/watch?v=${c.id}`,
          license: ccOnly ? "YouTube Creative Commons (attribution required)" : "YouTube (user responsibility)",
        },
      };
    }
  }
  return null;
}

/** Human-readable title for a hit (slug from its page URL) — text the scorer reads. */
function hitLabel(h: ProviderHit): string {
  try {
    const p = new URL(h.sourceUrl || "").pathname;
    const slug = p.split("/").filter(Boolean).pop() || "";
    const words = decodeURIComponent(slug).replace(/\.[a-z0-9]+$/i, "").replace(/\d+/g, " ").replace(/[-_]+/g, " ").trim();
    if (words.length > 3) return words;
  } catch {}
  return h.dedupeId.replace(/^[a-z-]+:/, "").replace(/[-_]+/g, " ");
}

/** Progressively broaden a query to widen the candidate net on retries. */
function broadenQuery(query: string, level: number): string {
  if (level <= 0) return query;
  const words = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
  const keep = level === 1 ? 4 : 2; // attempt 2 → top 4 words, attempt 3 → top 2
  return (words.length ? words : query.split(/\s+/)).slice(0, keep).join(" ") || query;
}

const SOURCE_POOL_PER_PROVIDER = 5; // candidates pulled from each source
const SOURCE_POOL_MAX = 14;         // total candidates scored per attempt

/**
 * Gather candidates from EVERY enabled source for one search query (in
 * parallel, failure-isolated), tagged with their provider, deduped, and minus
 * anything already used. No early "first source wins" — the scorer picks the
 * global best across all sources.
 */
async function gatherCandidates(
  runId: string,
  searchQuery: string,
  beatDurSec: number,
  usedIds: Set<string>
): Promise<ProviderHit[]> {
  const names = configuredProviders().filter((n) => n !== "youtube" && PROVIDERS[n]);
  const lists = await Promise.all(
    names.map(async (name) => {
      try {
        const hits = await PROVIDERS[name](searchQuery, runId, beatDurSec);
        return hits.slice(0, SOURCE_POOL_PER_PROVIDER).map((h) => ({ ...h, provider: name }));
      } catch (e) {
        log(runId, "debug", `${name} search failed: ${(e as Error).message.slice(0, 120)}`, { stage: "visual" });
        return [] as ProviderHit[];
      }
    })
  );
  const seen = new Set<string>();
  const pool: ProviderHit[] = [];
  // Round-robin across providers so the pool isn't dominated by one source.
  for (let i = 0; i < SOURCE_POOL_PER_PROVIDER; i++) {
    for (const list of lists) {
      const h = list[i];
      if (!h || usedIds.has(h.dedupeId) || seen.has(h.dedupeId)) continue;
      seen.add(h.dedupeId);
      pool.push(h);
      if (pool.length >= SOURCE_POOL_MAX) return pool;
    }
  }
  return pool;
}

/** Fetch a candidate's preview as base64 for the vision scorer (small images only). */
async function fetchThumb(url: string): Promise<{ mime: string; data: string } | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal }).finally(() => clearTimeout(t));
    if (!r.ok) return null;
    const mime = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
    if (!/^image\//.test(mime)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 4 * 1024 * 1024) return null; // skip empty/huge
    return { mime, data: buf.toString("base64") };
  } catch {
    return null;
  }
}

/**
 * Score the whole candidate pool with ONE Gemini vision call and return the
 * single best hit if it clears the threshold. Gemini actually LOOKS at each
 * candidate's preview image (not just its title — that is why a clip titled
 * "yellow boxes" but showing Chinese soybean paste used to slip through) and
 * scores 0-100 for how well it fits BOTH the scene line AND the overall video
 * context. Fail-open: with no Gemini key or on error, falls back to the first
 * candidate so a run never stalls.
 */
async function scoreAndPick(
  runId: string,
  beatIndex: number,
  sceneQuery: string,
  sceneText: string,
  videoContext: string | undefined,
  pool: ProviderHit[]
): Promise<{ hit: ProviderHit; score: number }[]> {
  if (pool.length === 0) return [];
  const threshold = Math.max(0, Math.min(100, Number(getSetting("REAL_MATCH_THRESHOLD") || "85")));
  const apiKey = getSetting("GOOGLE_API_KEY");
  if (!apiKey || threshold <= 0) return pool.map((h) => ({ hit: h, score: 100 })); // can't judge → accept best-effort

  const thumbs = await Promise.all(pool.map((h) => (h.thumbUrl ? fetchThumb(h.thumbUrl) : Promise.resolve(null))));

  // Build a single multimodal request: instructions + (title + image) per candidate.
  const parts: ({ text: string } | { inline_data: { mime_type: string; data: string } })[] = [
    {
      text:
        `You are choosing the single best stock clip for ONE scene of a documentary video.\n` +
        `OVERALL VIDEO TOPIC: "${(videoContext || sceneText).slice(0, 400)}"\n` +
        `THIS SCENE (narration): "${sceneText.slice(0, 240)}"\n` +
        `WANTED VISUAL: "${sceneQuery}"\n\n` +
        `Below are numbered candidates, each as a title line then its preview image. ` +
        `For EACH, score 0-100 how well the IMAGE itself fits this scene AND belongs to the overall video topic.\n` +
        `CRITICAL RULE: an image that merely LOOKS similar but belongs to a DIFFERENT real-world domain than the video topic is WRONG — score it 20 or below. ` +
        `Example: for a laundry-detergent video, a bowl of food / whipped cream / baking ingredients, a random street, a person's face, or an unrelated product is OFF-TOPIC even if the colours or shapes match the wanted visual. ` +
        `The subject must plausibly belong to THIS video's topic, not just resemble the words. 100 = exactly the wanted subject AND on-topic; 0 = wrong subject, wrong domain, wrong region, off-topic, or low quality. ` +
        `Judge what you actually SEE, not the title. Return STRICTLY JSON: [{"i":<int>,"score":<int>}]. No markdown.`,
    },
  ];
  pool.forEach((h, i) => {
    parts.push({ text: `[${i}] ${h.kind} from ${h.provider}: ${hitLabel(h)}` });
    const thumb = thumbs[i];
    if (thumb) parts.push({ inline_data: { mime_type: thumb.mime, data: thumb.data } });
  });

  try {
    const model = getSetting("VISION_MATCH_MODEL") || getSetting("SCENE_SPLIT_MODEL") || "gemini-flash-latest";
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 2000, thinkingConfig: { thinkingBudget: 0 } },
        }),
      }
    );
    if (!r.ok) throw new Error(`Gemini ${r.status}`);
    const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    const arr = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] ?? text) as { i: number; score: number }[];
    const scored = arr
      .map((x) => ({ hit: pool[Number(x.i)], score: Number(x.score) }))
      .filter((x) => x.hit && Number.isFinite(x.score))
      .sort((a, b) => b.score - a.score);
    const best = scored[0];
    const withThumbs = thumbs.filter(Boolean).length;
    log(runId, "debug", `Beat ${beatIndex}: scored ${pool.length} candidates (${withThumbs} with image) — best ${best ? best.score : "n/a"}/${threshold} (${best ? best.hit.provider : "—"})`, { stage: "visual" });
    return scored.length ? scored : pool.map((h) => ({ hit: h, score: 0 }));
  } catch (e) {
    log(runId, "debug", `Beat ${beatIndex}: scoring failed (${(e as Error).message.slice(0, 80)}) — using candidates unscored`, { stage: "visual" });
    return pool.map((h) => ({ hit: h, score: 100 })); // fail-open
  }
}

/** Download/render a chosen hit into outPath as a beat clip. */
async function materialize(
  runId: string,
  beat: Beat,
  hit: ProviderHit,
  beatDurSec: number,
  outPath: string,
  resolution?: string
): Promise<VisualResult> {
  if (hit.kind === "video") {
    await downloadToFile(hit.url, outPath, { "User-Agent": UA });
    return { path: outPath, kind: "video", provider: hit.provider ?? "real", attribution: hit };
  }
  const tmpImg = path.join(os.tmpdir(), `kb_${runId.slice(0, 8)}_${beat.index}${path.extname(new URL(hit.url).pathname) || ".jpg"}`);
  await downloadToFile(hit.url, tmpImg, { "User-Agent": UA });
  kenBurns(tmpImg, outPath, beatDurSec, beat.index % 2 === 1, resolution);
  try {
    fs.unlinkSync(tmpImg);
  } catch {}
  return { path: outPath, kind: "image", provider: hit.provider ?? "real", attribution: hit };
}

function ffmpegBinPath(): string {
  return getSetting("FFMPEG_PATH") || "ffmpeg";
}

/** Grab a representative frame (~1s in) from a clip for vision scoring. */
function extractFrame(clipPath: string, outJpg: string): boolean {
  const r = spawnSync(ffmpegBinPath(), ["-ss", "1", "-i", clipPath, "-frames:v", "1", "-q:v", "3", "-y", outJpg], {
    stdio: "ignore",
    timeout: 30000,
  });
  return r.status === 0 && fs.existsSync(outJpg) && fs.statSync(outJpg).size > 0;
}

/**
 * Opt-in YouTube clip fallback (yt-dlp). Downloads a beat-length segment, scores
 * one of its frames with the same vision pass (relevance to the scene + overall
 * topic, and rejecting on-screen text per the fair-use "no text" rule), and uses
 * it only if it clears the threshold. The user is responsible for the legality
 * of anything published (copyright / monetization can't be detected here).
 * Returns null when disabled, yt-dlp is missing, or nothing clean matched.
 */
async function youtubeScoredFallback(
  runId: string,
  beat: Beat,
  query: string,
  beatDurSec: number,
  outPath: string,
  usedIds: Set<string>,
  videoContext: string | undefined,
  threshold: number
): Promise<VisualResult | null> {
  if (getSetting("YT_DLP_ENABLED") !== "1" || !configuredProviders().includes("youtube")) return null;
  const tmpClip = path.join(os.tmpdir(), `yt_${runId.slice(0, 8)}_${beat.index}.mp4`);
  let res: VisualResult | null = null;
  try {
    res = await acquireYouTube(runId, query, beatDurSec, tmpClip, usedIds);
  } catch (e) {
    log(runId, "debug", `Beat ${beat.index}: youtube fetch failed (${(e as Error).message.slice(0, 100)})`, { stage: "visual" });
    return null;
  }
  if (!res) return null;

  const frame = `${tmpClip}.jpg`;
  let score = 100;
  if (extractFrame(tmpClip, frame)) {
    score = await scoreLocalImage(runId, beat.index, query, beat.text, videoContext, frame);
    try { fs.unlinkSync(frame); } catch {}
  }
  if (score < threshold) {
    log(runId, "info", `Beat ${beat.index}: YouTube clip scored ${score}% (<${threshold}) — skipping, generating with AI`, { stage: "visual" });
    try { fs.unlinkSync(tmpClip); } catch {}
    return null;
  }
  try {
    fs.renameSync(tmpClip, outPath);
  } catch {
    fs.copyFileSync(tmpClip, outPath);
    try { fs.unlinkSync(tmpClip); } catch {}
  }
  log(runId, "info", `Beat ${beat.index}: real video via YouTube — match ${score}%`, { stage: "visual" });
  return { path: outPath, kind: "video", provider: "youtube", attribution: res.attribution };
}

/**
 * Real footage, best-of-all-sources. For up to 3 attempts (exact query, then two
 * broader searches) it gathers candidates from EVERY enabled source into one
 * pool and asks Gemini-vision to pick the single best match for the scene AND
 * the overall video context. The winner is used only if it clears
 * REAL_MATCH_THRESHOLD; otherwise the next attempt runs, a YouTube clip is tried,
 * then the caller falls back to AI. (Source order/"priority" no longer matters.)
 */
async function acquireReal(
  runId: string,
  beat: Beat,
  beatDurSec: number,
  outPath: string,
  usedIds: Set<string>,
  resolution?: string,
  videoContext?: string
): Promise<VisualResult | null> {
  const query = visualPromptToQuery(beat.visualQuery || beat.text);
  if (!query) return null;
  const threshold = Math.max(0, Math.min(100, Number(getSetting("REAL_MATCH_THRESHOLD") || "85")));

  for (let attempt = 0; attempt < 3; attempt++) {
    const searchQuery = broadenQuery(query, attempt);
    if (attempt > 0) {
      log(runId, "info", `Beat ${beat.index}: best real match below ${threshold}% — retry ${attempt}/2 (broader: "${searchQuery}")`, { stage: "visual" });
    }
    const pool = await gatherCandidates(runId, searchQuery, beatDurSec, usedIds);
    if (pool.length === 0) continue;
    const scored = await scoreAndPick(runId, beat.index, query, beat.text, videoContext, pool);
    // Try EVERY candidate that clears the bar, best first. A download failure
    // (e.g. Wikimedia 429 rate-limit) used to discard a 95% match and fall
    // straight to AI — now it just moves to the next passing candidate.
    const passing = scored.filter((s) => s.score >= threshold);
    for (const cand of passing) {
      if (usedIds.has(cand.hit.dedupeId)) continue;
      usedIds.add(cand.hit.dedupeId);
      try {
        const res = await materialize(runId, beat, cand.hit, beatDurSec, outPath, resolution);
        log(runId, "info", `Beat ${beat.index}: real ${res.kind} via ${cand.hit.provider} — match ${cand.score}% (${searchQuery})`, { stage: "visual" });
        return res;
      } catch (e) {
        log(runId, "debug", `Beat ${beat.index}: ${cand.hit.provider} ${cand.score}% failed to download (${(e as Error).message.slice(0, 80)}) — trying next candidate`, { stage: "visual" });
      }
    }
  }

  // YouTube clip fallback (opt-in) — real MOVING footage when stock/web stills
  // didn't clear the bar, BEFORE giving up to AI. The clip's own frame is scored
  // by the same vision pass (relevance + reject on-screen text), so a clip is
  // only used if it actually matches and is clean.
  const yt = await youtubeScoredFallback(runId, beat, query, beatDurSec, outPath, usedIds, videoContext, threshold);
  if (yt) return yt;

  return null;
}

function aiAspect(resolution?: string): string {
  const m = (resolution || "").match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (h > w) return "9:16";
    if (w === h) return "1:1";
    return "16:9";
  }
  const o = orientationSetting();
  return o === "portrait" ? "9:16" : o === "square" ? "1:1" : "16:9";
}

const IMG_STOPWORDS = new Set(
  ("the a an and or but of to in on for with by at from as is are was were be this that these those it its you your we our they their will would can could should what why how when where who about into over under then than so just more very really there here not no yes if have has had do does did".split(/\s+/))
);
/** Reduce a sentence to a few concrete keywords — NEVER feed raw narration to an
 *  image model (it renders the sentence as on-screen text, e.g. a card with the
 *  script written on it). */
function keywordsOnly(text: string): string {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => w.length > 2 && !IMG_STOPWORDS.has(w));
  return (kept.length ? kept : words).slice(0, 8).join(" ");
}

/** Score ONE locally-generated image 0-100 for fit to the scene + video context (vision). */
async function scoreLocalImage(
  runId: string,
  beatIndex: number,
  sceneQuery: string,
  sceneText: string,
  videoContext: string | undefined,
  filePath: string
): Promise<number> {
  const apiKey = getSetting("GOOGLE_API_KEY");
  if (!apiKey) return 100; // can't judge → accept
  let data: string;
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.byteLength === 0 || buf.byteLength > 6 * 1024 * 1024) return 100; // too big to send → accept
    data = buf.toString("base64");
  } catch {
    return 100;
  }
  const mime = filePath.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  const instr =
    `You are quality-checking ONE AI-generated image for a documentary scene.\n` +
    `OVERALL VIDEO TOPIC: "${(videoContext || sceneText).slice(0, 300)}"\n` +
    `THIS SCENE: "${sceneText.slice(0, 200)}"\nWANTED VISUAL: "${sceneQuery}"\n` +
    `Score 0-100: does the IMAGE fit this scene AND the topic, look photorealistic and high quality, ` +
    `and contain NO readable text/letters/captions/fake labels? Any baked-in text, gibberish words, fantasy/abstract look, ` +
    `or off-topic subject must score LOW. Return STRICTLY JSON {"score":<int>}.`;
  try {
    const model = getSetting("VISION_MATCH_MODEL") || getSetting("SCENE_SPLIT_MODEL") || "gemini-flash-latest";
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: instr }, { inline_data: { mime_type: mime, data } }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 500, thinkingConfig: { thinkingBudget: 0 } },
        }),
      }
    );
    if (!r.ok) throw new Error(`Gemini ${r.status}`);
    const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    const m = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text) as { score?: number };
    return Number.isFinite(m.score) ? Math.max(0, Math.min(100, Number(m.score))) : 100;
  } catch {
    return 100; // fail-open
  }
}

/** AI b-roll for a beat — kie.ai (nano-banana image + Ken Burns, or Veo video) or 69labs/Grok. */
async function acquireAi(
  runId: string,
  beat: Beat,
  beatDurSec: number,
  outPath: string,
  aiStyle?: string,
  resolution?: string,
  videoContext?: string
): Promise<VisualResult> {
  const provider = (getSetting("AI_PROVIDER") || "kie").toLowerCase();
  const style = (aiStyle ?? getSetting("AI_IMAGE_STYLE")) || "";
  // Hard ban on baked-in text — nano-banana/Veo love to render the prompt (or the
  // narration) onto cards, boxes and signs. Also blank/unlabeled packaging so it
  // doesn't invent fake brand labels.
  const noText =
    "absolutely no text, no captions, no words, no letters, no numbers, no labels, no brand names, no logos, " +
    "no signs, no posters, no handwriting, no writing on any object, blank unlabeled plain packaging, no watermark";
  // Anchor the generation to the WHOLE video's topic, not just this sentence —
  // an abstract per-scene prompt was producing off-topic art (e.g. a fantasy
  // mage for a laundry-detergent video). Plus hard quality + realism negatives.
  const topic = (videoContext || "").trim().slice(0, 160);
  const contextAnchor = topic ? `in a documentary about: ${topic}` : "";
  const realism =
    "photorealistic, real-world, high quality, sharp focus, high resolution, natural lighting, documentary photography. " +
    "NOT fantasy, NOT sci-fi, NOT surreal, NOT abstract, NOT digital art, NOT illustration, NOT 3D render, no glowing magic, no neon";
  // Prefer the rich Gemini-written generation prompt; fall back to the short stock
  // query, then to KEYWORDS of the narration — never the raw sentence (it gets
  // rendered as on-screen text).
  const base = beat.aiPrompt || beat.visualQuery || keywordsOnly(beat.text);
  const VARIANTS = ["", "alternative composition, different camera angle", "another realistic shot, cleaner simple framing", "wider establishing shot", "tighter close-up detail"];
  const buildPrompt = (v: string) => [base, contextAnchor, style, realism, noText, v].filter(Boolean).join(", ");
  const aspect = aiAspect(resolution);
  const gateQuery = visualPromptToQuery(beat.visualQuery || beat.text) || base;
  const threshold = Math.max(0, Math.min(100, Number(getSetting("REAL_MATCH_THRESHOLD") || "85")));
  // Regenerate until the image clears the threshold, capped so an impossible
  // scene can't loop forever (then the best of the attempts is kept).
  const maxAttempts = Math.max(1, Math.min(8, Number(getSetting("AI_REGEN_ATTEMPTS") || "5")));

  if (provider === "kie") {
    const media = (getSetting("KIE_AI_MEDIA") || "image").toLowerCase();
    if (media === "video") {
      const url = await generateVideoUrl(runId, buildPrompt(""), aspect, Math.ceil(beatDurSec));
      await downloadKie(url, outPath);
      log(runId, "info", `Beat ${beat.index}: AI video via kie.ai/Veo`, { stage: "visual" });
      return { path: outPath, kind: "ai", provider: "kie:veo" };
    }
    // nano-banana image → score against the scene/context → regenerate if weak.
    // The SAME REAL_MATCH_THRESHOLD that gates real footage also gates AI here.
    let best: { path: string; score: number } | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const tmpImg = path.join(os.tmpdir(), `kie_${runId.slice(0, 8)}_${beat.index}_${attempt}.png`);
      try {
        const url = await generateImageUrl(runId, buildPrompt(VARIANTS[attempt % VARIANTS.length]), aspect);
        await downloadKie(url, tmpImg);
      } catch (e) {
        log(runId, "debug", `Beat ${beat.index}: AI image gen failed (${(e as Error).message.slice(0, 80)})`, { stage: "visual" });
        continue;
      }
      const score = maxAttempts === 1 ? 100 : await scoreLocalImage(runId, beat.index, gateQuery, beat.text, videoContext, tmpImg);
      if (!best || score > best.score) {
        if (best) { try { fs.unlinkSync(best.path); } catch {} }
        best = { path: tmpImg, score };
      } else {
        try { fs.unlinkSync(tmpImg); } catch {}
      }
      if (score >= threshold) break;
      if (attempt < maxAttempts - 1) {
        log(runId, "info", `Beat ${beat.index}: AI image scored ${score}% (<${threshold}) — regenerating ${attempt + 1}/${maxAttempts - 1}`, { stage: "visual" });
      }
    }
    if (!best) throw new Error(`AI image generation produced nothing for beat ${beat.index}`);
    kenBurns(best.path, outPath, beatDurSec, beat.index % 2 === 1, resolution);
    try { fs.unlinkSync(best.path); } catch {}
    log(runId, "info", `Beat ${beat.index}: AI still via kie.ai/nano-banana + Ken Burns — match ${best.score}%`, { stage: "visual" });
    return { path: outPath, kind: "ai", provider: "kie:nano-banana" };
  }
  const prompt = buildPrompt("");

  // 69labs / Grok text-to-video (reuses the existing engine + retries).
  const dir = path.dirname(outPath);
  const pseudo: Scene = {
    index: beat.index,
    text: beat.text,
    visual_prompt: prompt,
    duration_hint_sec: Math.max(2, Math.round(beatDurSec)),
  };
  const generated = await animateScene(runId, pseudo, null, dir, { motionOverride: null });
  if (!generated) throw new Error(`AI generation produced no clip for beat ${beat.index}`);
  if (path.resolve(generated) !== path.resolve(outPath)) {
    fs.renameSync(generated, outPath);
  }
  return { path: outPath, kind: "ai", provider: "69labs" };
}

/**
 * Acquire the visual mp4 for one beat. Real beats try the configured providers,
 * then fall back to AI. AI beats go straight to generation.
 */
export async function acquireVisual(
  runId: string,
  beat: Beat,
  outPath: string,
  usedIds: Set<string>,
  opts: { aiStyle?: string; resolution?: string; videoContext?: string } = {}
): Promise<VisualResult> {
  const beatDurSec = Math.max(0.8, (beat.endMs - beat.startMs) / 1000);
  if (beat.source === "real") {
    const real = await acquireReal(runId, beat, beatDurSec, outPath, usedIds, opts.resolution, opts.videoContext);
    if (real) return real;
    log(runId, "warn", `Beat ${beat.index}: no ≥80% real match after 3 attempts — generating with AI`, { stage: "visual" });
  }
  return acquireAi(runId, beat, beatDurSec, outPath, opts.aiStyle, opts.resolution, opts.videoContext);
}
