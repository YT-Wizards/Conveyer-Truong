import { NextResponse } from "next/server";
import db from "@/lib/db";
import { ensureInit } from "@/lib/init";
import { aggregateCostsByRun, type RunCostBreakdown } from "@/lib/services/cost-ledger";

/**
 * Cost Monitoring data for the /costs page.
 *
 * Overview totals are GLOBAL (summed across the whole cost ledger). The runs
 * array carries per-run breakdowns + cost/min for the table. Cost/min and the
 * overview "avg cost/min" only count runs that have a known duration — a run
 * with no duration shows cost/min as null ("—") and is excluded from the avg
 * so an unmeasured run can't divide by zero or skew the average.
 */
const listRuns = db.prepare(
  `SELECT id, title, status, created_at, duration_sec
   FROM runs ORDER BY created_at DESC LIMIT 200`
);

interface RunRow {
  id: string;
  title: string | null;
  status: string;
  created_at: string;
  duration_sec: number | null;
}

const EMPTY: RunCostBreakdown = { elevenlabs: 0, geminiText: 0, geminiVision: 0, aiProviders: 0, total: 0 };

export async function GET() {
  ensureInit();

  const byRun = aggregateCostsByRun();
  const rows = listRuns.all() as RunRow[];

  const runs = rows.map((r) => {
    const c = byRun.get(r.id) ?? EMPTY;
    const durationSec = typeof r.duration_sec === "number" && r.duration_sec > 0 ? r.duration_sec : null;
    const costPerMinute = durationSec ? c.total / (durationSec / 60) : null;
    return {
      runId: r.id,
      title: r.title || r.id.slice(0, 8),
      status: r.status,
      createdAt: r.created_at,
      durationSec,
      costs: {
        elevenlabs: c.elevenlabs,
        geminiText: c.geminiText,
        geminiVision: c.geminiVision,
        aiProviders: c.aiProviders,
      },
      totalCost: c.total,
      costPerMinute,
    };
  });

  // Global overview — summed across the ENTIRE ledger, independent of the 200-row
  // table window, so "Total Spend" is always the true all-runs figure.
  const overview = { totalSpend: 0, elevenlabs: 0, geminiText: 0, geminiVision: 0, aiProviders: 0 };
  for (const b of byRun.values()) {
    overview.totalSpend += b.total;
    overview.elevenlabs += b.elevenlabs;
    overview.geminiText += b.geminiText;
    overview.geminiVision += b.geminiVision;
    overview.aiProviders += b.aiProviders;
  }

  // Avg cost/min = total spend on timed runs ÷ total minutes of those runs.
  let timedSpend = 0;
  let timedMinutes = 0;
  for (const r of runs) {
    if (r.durationSec) {
      timedSpend += r.totalCost;
      timedMinutes += r.durationSec / 60;
    }
  }
  const avgCostPerMinute = timedMinutes > 0 ? timedSpend / timedMinutes : null;

  return NextResponse.json({ overview: { ...overview, avgCostPerMinute }, runs });
}
