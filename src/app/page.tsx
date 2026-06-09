"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

interface AvatarLite {
  id: number;
  name: string;
  status: "pending" | "training" | "ready" | "error";
  channel_id: number | null;
}
interface Channel {
  id: number;
  name: string;
  visual_mode: "ai" | "real" | "mix";
  ai_style: string | null;
  visual_prompt: string | null;
  interval_sec: number;
  format: string;
  avatar_id: number | null;
}
type VisualMode = "ai" | "real" | "mix";

export default function CreerVideoPage() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const [avatars, setAvatars] = useState<AvatarLite[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelId, setChannelId] = useState<number | null>(null);
  const [avatarId, setAvatarId] = useState<number | null>(null);
  const [visualMode, setVisualMode] = useState<VisualMode>("mix");
  const [realPercent, setRealPercent] = useState(80);
  const [secondsPerVisual, setSecondsPerVisual] = useState(4.5);
  const [avatarPercent, setAvatarPercent] = useState(15);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/avatars")
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: AvatarLite[]) => {
        const list = Array.isArray(rows) ? rows : [];
        setAvatars(list);
        const firstReady = list.find((a) => a.status === "ready");
        if (firstReady) setAvatarId(firstReady.id);
      })
      .catch(() => {});
    fetch("/api/channels")
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: Channel[]) => setChannels(Array.isArray(rows) ? rows : []))
      .catch(() => {});
  }, []);

  // Selecting a channel prefills its defaults.
  function applyChannel(id: number | null) {
    setChannelId(id);
    const ch = channels.find((c) => c.id === id);
    if (!ch) return;
    setVisualMode(ch.visual_mode);
    setSecondsPerVisual(ch.interval_sec);
    if (ch.avatar_id) setAvatarId(ch.avatar_id);
  }

  const readyAvatars = avatars.filter((a) => a.status === "ready");
  const preparing = avatars.filter((a) => a.status === "pending" || a.status === "training");
  const wordCount = script.trim() ? script.trim().split(/\s+/).length : 0;

  async function start() {
    if (!script.trim() || busy) return;
    setBusy(true);
    try {
      const r = await fetch("/api/patrice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim() || undefined,
          script,
          avatarId,
          channelId,
          visualMode,
          realPercent: visualMode === "mix" ? realPercent : undefined,
          secondsPerVisual,
          avatarPercent,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        alert(`Impossible de démarrer la vidéo :\n\n${j.error || r.statusText}`);
        return;
      }
      router.push(`/runs/${j.id}`);
    } finally {
      setBusy(false);
    }
  }

  const seg = (mode: VisualMode, label: string, desc: string) => (
    <button key={mode} type="button" onClick={() => setVisualMode(mode)} className="card"
      style={{ textAlign: "left", padding: "12px 14px", cursor: "pointer",
        borderColor: visualMode === mode ? "var(--accent)" : "var(--border)",
        background: visualMode === mode ? "var(--surface-2)" : "var(--surface)" }}>
      <div style={{ fontWeight: 650, fontSize: 13.5, marginBottom: 2 }}>{label}</div>
      <div className="faint" style={{ fontSize: 12, lineHeight: 1.4 }}>{desc}</div>
    </button>
  );

  return (
    <div>
      <h1>Créer une vidéo</h1>
      <p className="muted" style={{ marginBottom: 18, fontSize: 14, lineHeight: 1.6 }}>
        Collez un script, choisissez un avatar récurrent et la source des visuels — ElevenLabs narre,
        HeyGen anime l&apos;avatar, et le reste est illustré par du vrai footage ou des images IA.
      </p>

      <div className="card" style={{ display: "grid", gap: 18 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div>
            <label className="label">Titre (optionnel)</label>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="ex : Le secret amish oublié" />
          </div>
          <div>
            <label className="label">Chaîne</label>
            <select className="input" value={channelId ?? ""} onChange={(e) => applyChannel(e.target.value === "" ? null : Number(e.target.value))}>
              <option value="">Aucune — réglages manuels</option>
              {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        </div>

        <div>
          <label className="label">Script</label>
          <textarea className="input" value={script} onChange={(e) => setScript(e.target.value)}
            placeholder="Collez ici le script complet de la narration…" rows={9}
            style={{ resize: "vertical", lineHeight: 1.55, fontFamily: "inherit" }} />
          <div className="faint" style={{ fontSize: 12, marginTop: 5 }}>
            {wordCount} mots · ≈ {Math.max(1, Math.round(wordCount / 150))} min de narration
          </div>
        </div>

        <div>
          <label className="label">Avatar</label>
          <select className="input" value={avatarId ?? ""} onChange={(e) => setAvatarId(e.target.value === "" ? null : Number(e.target.value))}>
            <option value="">Aucun — sans visage (b-roll uniquement)</option>
            {readyAvatars.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <div className="faint" style={{ fontSize: 12, marginTop: 5 }}>
            {preparing.length > 0 && `${preparing.length} avatar(s) en préparation · `}
            <Link href="/avatars">Créer ou gérer les avatars →</Link>
          </div>
        </div>

        <div>
          <label className="label">Mode visuel</label>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
            {seg("ai", "Images IA", "B-roll généré (nano-banana / Veo)")}
            {seg("real", "Vrai footage", "Vidéos & images réelles d'internet")}
            {seg("mix", "Mix", "Mélange réel + IA")}
          </div>
        </div>

        {visualMode === "mix" && (
          <div>
            <label className="label">Équilibre réel / IA — {realPercent}% réel / {100 - realPercent}% IA</label>
            <input type="range" min={0} max={100} step={5} value={realPercent} onChange={(e) => setRealPercent(Number(e.target.value))} style={{ width: "100%" }} />
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div>
            <label className="label">Intervalle par visuel (s)</label>
            <input className="input" type="number" min={1.5} max={15} step={0.5} value={secondsPerVisual}
              onChange={(e) => { const n = Number(e.target.value); if (e.target.value !== "" && Number.isFinite(n)) setSecondsPerVisual(n); }} />
          </div>
          <div>
            <label className="label">Avatar à l&apos;écran — {avatarPercent}% des plans</label>
            <input type="range" min={0} max={60} step={5} value={avatarPercent} disabled={avatarId == null}
              onChange={(e) => setAvatarPercent(Number(e.target.value))} style={{ width: "100%", opacity: avatarId == null ? 0.4 : 1 }} />
            <div className="faint" style={{ fontSize: 12, marginTop: 5 }}>
              {avatarId == null ? "Choisissez un avatar pour activer." : "Fréquence d'apparition de l'avatar."}
            </div>
          </div>
        </div>

        <div>
          <button className="btn" onClick={start} disabled={busy || !script.trim()}>
            {busy ? "Démarrage…" : "Créer la vidéo"}
          </button>
        </div>
      </div>
    </div>
  );
}
