import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { voiceoverFromFile } from "../src/lib/services/voiceover-file";

/**
 * Manual harness: ingest a long uploaded voiceover end-to-end (transcode +
 * chunked Whisper alignment) and report timing-quality stats — word count,
 * monotonicity, max inter-word gap, and word distribution per 25-min bucket
 * (an empty bucket = a transcription chunk silently produced nothing).
 *
 * Usage: npx tsx scripts/verify-voiceover-upload.ts <audio-file> [work-dir]
 * Needs GROQ_API_KEY (and/or the TRANSCRIBE_FALLBACK_* gateway) configured.
 */
async function main() {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: npx tsx scripts/verify-voiceover-upload.ts <audio-file> [work-dir]");
    process.exit(2);
  }
  const workDir = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), "vo-verify-"));
  fs.mkdirSync(path.join(workDir, "audio"), { recursive: true });

  const t0 = Date.now();
  const vo = await voiceoverFromFile("vo-verify", input, path.join(workDir, "audio"));
  const mins = ((Date.now() - t0) / 60000).toFixed(1);
  const w = vo.words;
  fs.writeFileSync(path.join(workDir, "words.json"), JSON.stringify(w));

  console.log("=== RESULT ===");
  console.log("durationSec:", vo.durationSec);
  console.log("words:", w.length);
  console.log("first word:", JSON.stringify(w[0]));
  console.log("last word:", JSON.stringify(w[w.length - 1]));
  let maxGapMs = 0, nonMonotonic = 0;
  for (let i = 1; i < w.length; i++) {
    const gap = w[i].startMs - w[i - 1].endMs;
    if (w[i].startMs < w[i - 1].startMs) nonMonotonic++;
    if (gap > maxGapMs) maxGapMs = gap;
  }
  console.log("nonMonotonic:", nonMonotonic, "maxGapMs:", maxGapMs);
  const buckets = new Array(Math.ceil(vo.durationSec / 1500)).fill(0);
  for (const x of w) buckets[Math.min(buckets.length - 1, Math.floor(x.startMs / 1500000))]++;
  console.log("words per 25-min bucket:", buckets.join(","));
  console.log("elapsed min:", mins, "— artifacts in", workDir);
}
main().catch((e) => { console.error("FAILED:", e); process.exit(1); });
