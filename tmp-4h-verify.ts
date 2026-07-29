import fs from "node:fs";
import { voiceoverFromFile } from "./src/lib/services/voiceover-file";

async function main() {
  const t0 = Date.now();
  const vo = await voiceoverFromFile(
    "4h-verify",
    "/Users/truongdinh/.faceless-studio/uploads/e7d34bdf-9caf-464a-9080-0f9723ba9837.mp3",
    "/tmp/vo-4h-test/audio"
  );
  const mins = ((Date.now() - t0) / 60000).toFixed(1);
  const w = vo.words;
  fs.writeFileSync("/tmp/vo-4h-test/words.json", JSON.stringify(w));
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
  console.log("elapsed min:", mins);
}
main().catch((e) => { console.error("FAILED:", e); process.exit(1); });
