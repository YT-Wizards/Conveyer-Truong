"use client";
import { useEffect, useState, useCallback } from "react";

interface Channel {
  id: number;
  name: string;
  visual_mode: "ai" | "real" | "mix";
  ai_style: string | null;
  visual_prompt: string | null;
  interval_sec: number;
  format: string;
}

const FORMATS = ["1920x1080", "1080x1920", "1280x720", "1080x1080"];
const VISUAL_PROMPT_PLACEHOLDER =
  "Laissez vide pour le prompt par défaut. Sinon, décrivez quoi montrer à l'écran pour chaque phrase " +
  "(ex : « Documentaire historique. Pour chaque ligne, donne une requête visuelle de 3-8 mots concrets : lieux, objets, archives réelles… »).";

interface Draft {
  name: string;
  visual_mode: "ai" | "real" | "mix";
  ai_style: string;
  visual_prompt: string;
  interval_sec: number;
  format: string;
}

const EMPTY: Draft = { name: "", visual_mode: "mix", ai_style: "cinematic, photo realistic", visual_prompt: "", interval_sec: 6, format: "1920x1080" };

export default function ChainesPage() {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [edit, setEdit] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/channels");
      const j = r.ok ? await r.json() : [];
      setChannels(Array.isArray(j) ? j : []);
    } catch {
      setChannels([]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  function bodyOf(d: Draft) {
    return {
      name: d.name.trim(),
      visual_mode: d.visual_mode,
      ai_style: d.ai_style,
      visual_prompt: d.visual_prompt,
      interval_sec: d.interval_sec,
      format: d.format,
    };
  }

  async function create() {
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    try {
      const r = await fetch("/api/channels", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bodyOf(draft)) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(`Impossible de créer la chaîne :\n\n${j.error || r.statusText}`); return; }
      setDraft(EMPTY);
      await load();
    } finally { setBusy(false); }
  }

  function startEdit(c: Channel) {
    setEditingId(c.id);
    setEdit({
      name: c.name,
      visual_mode: c.visual_mode,
      ai_style: c.ai_style ?? "",
      visual_prompt: c.visual_prompt ?? "",
      interval_sec: c.interval_sec,
      format: c.format,
    });
  }

  async function saveEdit() {
    if (editingId == null || busy) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/channels/${editingId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bodyOf(edit)) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(`Erreur : ${j.error || r.statusText}`); return; }
      setEditingId(null);
      await load();
    } finally { setBusy(false); }
  }

  async function remove(id: number, label: string) {
    if (!confirm(`Supprimer la chaîne « ${label} » ?`)) return;
    await fetch(`/api/channels/${id}`, { method: "DELETE" });
    if (editingId === id) setEditingId(null);
    await load();
  }

  const fields = (d: Draft, set: (d: Draft) => void) => (
    <>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
        <div>
          <label className="label">Nom</label>
          <input className="input" value={d.name} onChange={(e) => set({ ...d, name: e.target.value })} placeholder="Ma chaîne" />
        </div>
        <div>
          <label className="label">Mode visuel</label>
          <select className="input" value={d.visual_mode} onChange={(e) => set({ ...d, visual_mode: e.target.value as Draft["visual_mode"] })}>
            <option value="mix">Mix</option>
            <option value="real">Vrai footage</option>
            <option value="ai">Images IA</option>
          </select>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 16 }}>
        <div>
          <label className="label">Style images IA (animation / rendu)</label>
          <input className="input" value={d.ai_style} onChange={(e) => set({ ...d, ai_style: e.target.value })} placeholder="cinematic, photo realistic" />
        </div>
        <div>
          <label className="label">Intervalle (s)</label>
          <input className="input" type="number" min={1.5} max={15} step={0.5} value={d.interval_sec}
            onChange={(e) => { const n = Number(e.target.value); if (e.target.value !== "" && Number.isFinite(n)) set({ ...d, interval_sec: n }); }} />
        </div>
        <div>
          <label className="label">Format</label>
          <select className="input" value={d.format} onChange={(e) => set({ ...d, format: e.target.value })}>
            {FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        </div>
      </div>

      <div>
        <label className="label">Prompt visuel (découpage / choix des images) — optionnel</label>
        <textarea className="input" rows={5} value={d.visual_prompt} onChange={(e) => set({ ...d, visual_prompt: e.target.value })}
          placeholder={VISUAL_PROMPT_PLACEHOLDER} style={{ resize: "vertical", lineHeight: 1.5, fontFamily: "inherit" }} />
        <div className="faint" style={{ fontSize: 12, marginTop: 5 }}>
          Guide ce qui est cherché/montré pour chaque phrase de la narration. Vide = prompt par défaut.
        </div>
      </div>
    </>
  );

  return (
    <div>
      <h1>Chaînes</h1>
      <p className="muted" style={{ marginBottom: 18, fontSize: 14 }}>
        Une chaîne = des réglages par défaut (mode visuel, style, prompt visuel, intervalle, format).
      </p>

      <div className="card" style={{ display: "grid", gap: 16, marginBottom: 22 }}>
        {fields(draft, setDraft)}
        <div>
          <button className="btn" onClick={create} disabled={busy || !draft.name.trim()}>
            {busy ? "Création…" : "Créer la chaîne"}
          </button>
        </div>
      </div>

      {channels.length > 0 && (
        <div style={{ display: "grid", gap: 10 }}>
          {channels.map((c) => (
            <div key={c.id} className="card" style={{ padding: editingId === c.id ? 16 : "12px 16px", display: "grid", gap: editingId === c.id ? 16 : 0 }}>
              {editingId === c.id ? (
                <>
                  {fields(edit, setEdit)}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="btn" onClick={saveEdit} disabled={busy}>Enregistrer</button>
                    <button className="btn btn-ghost" onClick={() => setEditingId(null)}>Annuler</button>
                    <button className="btn btn-ghost" style={{ marginLeft: "auto", color: "#b91c1c" }} onClick={() => remove(c.id, c.name)}>Supprimer</button>
                  </div>
                </>
              ) : (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div style={{ fontSize: 13.5, minWidth: 0 }}>
                    <strong>{c.name}</strong>
                    <span className="faint"> — {c.visual_mode}, {c.format}, {c.interval_sec}s{c.ai_style ? `, ${c.ai_style}` : ""}{c.visual_prompt ? " · prompt ✓" : ""}</span>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                    <button className="btn btn-ghost" style={{ fontSize: 12, padding: "5px 12px" }} onClick={() => startEdit(c)}>Modifier</button>
                    <button className="btn btn-ghost" style={{ fontSize: 12, padding: "5px 12px", color: "#b91c1c" }} onClick={() => remove(c.id, c.name)}>Supprimer</button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
