"use client";
import { useEffect, useState, useCallback } from "react";
import Link from "next/link";

type Settings = Record<string, string>;
interface Voice { voice_id: string; name: string }

export default function ParametresPage() {
  const [s, setS] = useState<Settings>({});
  const [dirty, setDirty] = useState<Settings>({});
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [elVoices, setElVoices] = useState<Voice[] | null>(null);
  const [hgVoices, setHgVoices] = useState<Voice[] | null>(null);
  const [loadingVoices, setLoadingVoices] = useState<"el" | "hg" | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/settings");
      if (!r.ok) return;
      const j = await r.json();
      if (j && typeof j === "object" && !Array.isArray(j) && !("error" in j)) setS(j as Settings);
    } catch {
      /* keep current values; don't blank out the form on a transient failure */
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const val = (k: string) => (k in dirty ? dirty[k] : s[k] ?? "");
  const set = (k: string, v: string) => setDirty((d) => ({ ...d, [k]: v }));

  async function save() {
    setSaving(true);
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dirty),
      });
      if (!r.ok) { const j = await r.json().catch(() => ({})); alert(`Erreur : ${j.error || r.statusText}`); return; }
      setDirty({});
      await load();
      setSavedAt(new Date().toLocaleTimeString("fr-FR"));
    } finally { setSaving(false); }
  }

  async function loadVoices(which: "el" | "hg") {
    setLoadingVoices(which);
    try {
      const r = await fetch(`/api/voices/${which === "el" ? "elevenlabs" : "heygen"}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(`Impossible de charger les voix : ${j.error || r.statusText}`); return; }
      if (which === "el") setElVoices(j.voices ?? []); else setHgVoices(j.voices ?? []);
    } finally { setLoadingVoices(null); }
  }

  const field = (label: string, key: string, placeholder = "") => (
    <div>
      <label className="label">{label}</label>
      <input className="input" value={val(key)} onChange={(e) => set(key, e.target.value)} placeholder={placeholder} />
    </div>
  );

  const voicePicker = (label: string, key: string, which: "el" | "hg", voices: Voice[] | null) => (
    <div>
      <label className="label">{label}</label>
      <div style={{ display: "flex", gap: 8 }}>
        <input className="input" style={{ flex: 1 }} value={val(key)} onChange={(e) => set(key, e.target.value)} placeholder="voice_id" />
        <button className="btn btn-ghost" style={{ fontSize: 12.5, whiteSpace: "nowrap" }} disabled={loadingVoices === which} onClick={() => loadVoices(which)}>
          {loadingVoices === which ? "…" : "Charger les voix"}
        </button>
      </div>
      {voices && voices.length > 0 && (
        <select className="input" style={{ marginTop: 8 }} value="" onChange={(e) => e.target.value && set(key, e.target.value)}>
          <option value="">— choisir une voix ({voices.length}) —</option>
          {voices.map((v) => <option key={v.voice_id} value={v.voice_id}>{v.name}</option>)}
        </select>
      )}
    </div>
  );

  return (
    <div>
      <h1>Paramètres — Clés API</h1>
      <p className="muted" style={{ marginBottom: 18, fontSize: 14 }}>
        Stockées localement (SQLite). Réutilisées automatiquement. Les clés masquées (•••) restent inchangées si vous n&apos;y touchez pas.
      </p>

      <div className="card" style={{ display: "grid", gap: 16 }}>
        {field("ElevenLabs — API key", "ELEVENLABS_API_KEY")}
        {voicePicker("ElevenLabs — voice_id (narration)", "ELEVENLABS_VOICE_ID", "el", elVoices)}
        {field("kie.ai — API key (nano-banana / Veo)", "KIE_API_KEY")}
        {field("HeyGen — API key", "HEYGEN_API_KEY")}
        {voicePicker("HeyGen — voice_id (voix de l'avatar)", "HEYGEN_VOICE_ID", "hg", hgVoices)}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          {field("Pexels — API key (optionnel)", "PEXELS_API_KEY")}
          {field("Pixabay — API key (optionnel)", "PIXABAY_API_KEY")}
        </div>

        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14, display: "grid", gap: 16 }}>
          <div className="faint" style={{ fontSize: 12, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.06em" }}>Avancé</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <div>
              <label className="label">Provider IA</label>
              <select className="input" value={val("AI_PROVIDER") || "kie"} onChange={(e) => set("AI_PROVIDER", e.target.value)}>
                <option value="kie">kie.ai (nano-banana / Veo)</option>
                <option value="69labs">69labs (Grok)</option>
              </select>
            </div>
            <div>
              <label className="label">Média IA (kie.ai)</label>
              <select className="input" value={val("KIE_AI_MEDIA") || "image"} onChange={(e) => set("KIE_AI_MEDIA", e.target.value)}>
                <option value="image">Images (nano-banana + zoom)</option>
                <option value="video">Vidéo (Veo, + réaliste, + cher)</option>
              </select>
            </div>
          </div>
          {field("Google Gemini — API key (requêtes visuelles)", "GOOGLE_API_KEY")}
          {field("69labs — API key (si provider 69labs)", "LABS69_API_KEY")}
          {field("Style images IA par défaut", "AI_IMAGE_STYLE")}
          <div className="faint" style={{ fontSize: 12 }}>
            Sources de footage réel & options avancées : <Link href="/settings">réglages complets →</Link>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button className="btn" onClick={save} disabled={saving || Object.keys(dirty).length === 0}>
            {saving ? "Enregistrement…" : "Enregistrer"}
          </button>
          {savedAt && <span className="faint" style={{ fontSize: 12.5 }}>Enregistré à {savedAt}</span>}
        </div>
      </div>
    </div>
  );
}
