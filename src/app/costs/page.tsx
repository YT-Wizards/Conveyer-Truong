"use client";
import { useEffect, useMemo, useState } from "react";

/** Shape returned by GET /api/costs. */
interface CostRun {
  runId: string;
  title: string;
  status: string;
  createdAt: string;
  durationSec: number | null;
  costs: { elevenlabs: number; geminiText: number; geminiVision: number; aiProviders: number };
  totalCost: number;
  costPerMinute: number | null;
}
interface Overview {
  totalSpend: number;
  elevenlabs: number;
  geminiText: number;
  geminiVision: number;
  aiProviders: number;
  avgCostPerMinute: number | null;
}

// EUR formatting. Cards (sums) use 2 decimals; per-bucket cells can be sub-cent,
// so eurFine keeps 4 decimals under €0.01 instead of misreporting a real cost as €0.00.
const eur = (v: number | null | undefined) => "€" + (v ?? 0).toFixed(2);
const eurFine = (v: number | null | undefined) => {
  const n = v ?? 0;
  if (n === 0) return "€0.00";
  return "€" + (n >= 0.01 ? n.toFixed(2) : n.toFixed(4));
};

// runs.created_at is sqlite "YYYY-MM-DD HH:MM:SS" (UTC, no Z). Format the date
// part directly to DD.MM.YYYY to avoid browser timezone-parsing quirks.
const fmtDate = (iso: string) => {
  const d = (iso || "").slice(0, 10).split("-");
  return d.length === 3 ? `${d[2]}.${d[1]}.${d[0]}` : iso;
};
const fmtDuration = (sec: number | null) => {
  if (!sec || sec <= 0) return "—";
  const s = Math.round(sec);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
const statusTag = (s: string) =>
  ["pending", "running", "done", "error", "cancelled"].includes(s) ? `tag-${s}` : "tag-pending";

type ProviderFilter = "all" | "elevenlabs" | "gemini" | "ai";

export default function CostsPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [runs, setRuns] = useState<CostRun[]>([]);
  const [loaded, setLoaded] = useState(false);

  // Filters
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [provider, setProvider] = useState<ProviderFilter>("all");

  useEffect(() => {
    let alive = true;
    async function tick() {
      try {
        const r = await fetch("/api/costs");
        if (!alive) return;
        const j = (await r.json()) as { overview: Overview; runs: CostRun[] };
        setOverview(j.overview);
        setRuns(Array.isArray(j.runs) ? j.runs : []);
      } catch {
        /* keep last good data */
      } finally {
        if (alive) setLoaded(true);
      }
    }
    tick();
    const id = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return runs.filter((r) => {
      if (q && !r.title.toLowerCase().includes(q)) return false;
      const day = (r.createdAt || "").slice(0, 10);
      if (from && day < from) return false;
      if (to && day > to) return false;
      if (provider === "elevenlabs" && r.costs.elevenlabs <= 0) return false;
      if (provider === "gemini" && r.costs.geminiText + r.costs.geminiVision <= 0) return false;
      if (provider === "ai" && r.costs.aiProviders <= 0) return false;
      return true;
    });
  }, [runs, search, from, to, provider]);

  const cards: { label: string; value: string }[] = [
    { label: "Total Spend", value: eur(overview?.totalSpend) },
    { label: "ElevenLabs", value: eur(overview?.elevenlabs) },
    { label: "Gemini Text", value: eur(overview?.geminiText) },
    { label: "Gemini Vision", value: eur(overview?.geminiVision) },
    { label: "AI Providers", value: eur(overview?.aiProviders) },
    { label: "Avg Cost / Min", value: overview?.avgCostPerMinute != null ? eur(overview.avgCostPerMinute) : "—" },
  ];

  const th: React.CSSProperties = {
    textAlign: "left",
    padding: "10px 12px",
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: "var(--fg-faint)",
    borderBottom: "1px solid var(--border)",
    whiteSpace: "nowrap",
  };
  const td: React.CSSProperties = {
    padding: "11px 12px",
    fontSize: 13,
    color: "var(--fg)",
    borderBottom: "1px solid var(--border)",
    whiteSpace: "nowrap",
  };
  const numTd: React.CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };

  return (
    <div>
      <h1>Costs</h1>
      <p className="muted" style={{ marginBottom: 20, fontSize: 14 }}>
        Generation spend per run — voiceover, Gemini, and AI media. Rates are configurable in{" "}
        <a href="/advanced">Advanced settings</a> (“Cost Monitoring Rates”); values are estimates from those rates, not provider invoices.
      </p>

      {/* Overview cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: 10,
          marginBottom: 18,
        }}
      >
        {cards.map((c) => (
          <div key={c.label} className="card" style={{ padding: "14px 16px" }}>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.07em",
                textTransform: "uppercase",
                color: "var(--fg-faint)",
                marginBottom: 7,
              }}
            >
              {c.label}
            </div>
            <div style={{ fontSize: 23, fontWeight: 700, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>
              {c.value}
            </div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div
        className="card"
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(180px, 2fr) repeat(2, minmax(120px, 1fr)) minmax(140px, 1fr)",
          gap: 12,
          marginBottom: 16,
          alignItems: "end",
        }}
      >
        <div>
          <label className="label">Search title</label>
          <input className="input" placeholder="Search by video title…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <div>
          <label className="label">From</label>
          <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label className="label">To</label>
          <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div>
          <label className="label">Provider</label>
          <select className="input" value={provider} onChange={(e) => setProvider(e.target.value as ProviderFilter)}>
            <option value="all">All</option>
            <option value="elevenlabs">ElevenLabs</option>
            <option value="gemini">Gemini</option>
            <option value="ai">AI</option>
          </select>
        </div>
      </div>

      {/* Runs table */}
      <div className="card" style={{ padding: 0, overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 820 }}>
          <thead>
            <tr>
              <th style={th}>Date</th>
              <th style={th}>Title</th>
              <th style={th}>Status</th>
              <th style={{ ...th, textAlign: "right" }}>Duration</th>
              <th style={{ ...th, textAlign: "right" }}>ElevenLabs</th>
              <th style={{ ...th, textAlign: "right" }}>Gemini</th>
              <th style={{ ...th, textAlign: "right" }}>AI Providers</th>
              <th style={{ ...th, textAlign: "right" }}>Total Cost</th>
              <th style={{ ...th, textAlign: "right" }}>Cost / Min</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr key={r.runId} className="hover-row">
                <td style={td}>{fmtDate(r.createdAt)}</td>
                <td style={{ ...td, maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis" }}>
                  <a href={`/runs/${r.runId}`} style={{ color: "var(--fg)", textDecoration: "none" }}>
                    {r.title}
                  </a>
                </td>
                <td style={td}>
                  <span className={`tag ${statusTag(r.status)}`}>{r.status}</span>
                </td>
                <td style={numTd}>{fmtDuration(r.durationSec)}</td>
                <td style={numTd}>{eurFine(r.costs.elevenlabs)}</td>
                <td style={numTd}>{eurFine(r.costs.geminiText + r.costs.geminiVision)}</td>
                <td style={numTd}>{eurFine(r.costs.aiProviders)}</td>
                <td style={{ ...numTd, fontWeight: 700 }}>{eurFine(r.totalCost)}</td>
                <td style={numTd}>{r.costPerMinute != null ? `${eurFine(r.costPerMinute)}/min` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {loaded && filtered.length === 0 && (
          <div style={{ padding: "26px 16px", textAlign: "center" }} className="muted">
            {runs.length === 0 ? "No runs with tracked costs yet." : "No runs match these filters."}
          </div>
        )}
      </div>
    </div>
  );
}
