"use client";
import { useEffect, useRef, useState, useCallback } from "react";
import { useT } from "../_i18n";

interface Avatar {
  id: number;
  name: string;
  description: string | null;
  engine: "talking_photo" | "photo_avatar_group";
  status: "pending" | "training" | "ready" | "error";
  error: string | null;
  use_avatar_iv: string | null;
  channel_id: number | null;
}
interface Channel { id: number; name: string }

const STATUS_COLOR: Record<Avatar["status"], { color: string; bg: string }> = {
  pending: { color: "#b45309", bg: "rgba(245,158,11,0.14)" },
  training: { color: "#b45309", bg: "rgba(245,158,11,0.14)" },
  ready: { color: "#15803d", bg: "rgba(34,197,94,0.15)" },
  error: { color: "#b91c1c", bg: "rgba(239,68,68,0.15)" },
};

export default function AvatarsPage() {
  const tr = useT();
  const [avatars, setAvatars] = useState<Avatar[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [name, setName] = useState("");
  const [channelId, setChannelId] = useState<number | null>(null);
  const [description, setDescription] = useState("");
  const [engine, setEngine] = useState<"talking_photo" | "photo_avatar_group">("talking_photo");
  const [useIv, setUseIv] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const statusLabel = (s: Avatar["status"]) =>
    s === "ready" ? tr("Prêt", "Ready")
    : s === "error" ? tr("Erreur", "Error")
    : s === "training" ? tr("Entraînement…", "Training…")
    : tr("Préparation…", "Preparing…");

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/avatars");
      const j = r.ok ? await r.json() : [];
      setAvatars(Array.isArray(j) ? j : []);
    } catch {
      setAvatars([]);
    }
  }, []);

  useEffect(() => {
    load();
    fetch("/api/channels")
      .then((r) => (r.ok ? r.json() : []))
      .then((j) => setChannels(Array.isArray(j) ? j : []))
      .catch(() => {});
  }, [load]);

  useEffect(() => {
    if (!avatars.some((a) => a.status === "pending" || a.status === "training")) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [avatars, load]);

  async function create() {
    if (!name.trim() || (!file && !description.trim())) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("name", name.trim());
      fd.set("description", description.trim());
      fd.set("engine", engine);
      fd.set("useAvatarIv", useIv ? "1" : "");
      if (channelId != null) fd.set("channelId", String(channelId));
      if (file) fd.set("image", file);
      const r = await fetch("/api/avatars", { method: "POST", body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(`${tr("Impossible de créer l'avatar", "Couldn't create the avatar")} :\n\n${j.error || r.statusText}`); return; }
      setName(""); setDescription(""); setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      await load();
    } finally { setBusy(false); }
  }

  async function remove(id: number, label: string) {
    if (!confirm(tr(`Supprimer l'avatar « ${label} » ?`, `Delete avatar "${label}"?`))) return;
    await fetch(`/api/avatars/${id}`, { method: "DELETE" });
    await load();
  }

  return (
    <div>
      <h1>{tr("Avatars", "Avatars")}</h1>
      <p className="muted" style={{ marginBottom: 18, fontSize: 14, lineHeight: 1.6 }}>
        {tr(
          "Créez un avatar récurrent à partir d'une image OU d'une description. Il est mémorisé et réutilisable.",
          "Create a recurring avatar from an image OR a description. It's memorized and reusable."
        )}
      </p>

      <div className="card" style={{ display: "grid", gap: 16, marginBottom: 22 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div>
            <label className="label">{tr("Nom", "Name")}</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={tr("ex : Narrateur Alex", "e.g. Narrator Alex")} />
          </div>
          <div>
            <label className="label">{tr("Chaîne (optionnel)", "Channel (optional)")}</label>
            <select className="input" value={channelId ?? ""} onChange={(e) => setChannelId(e.target.value === "" ? null : Number(e.target.value))}>
              <option value="">{tr("Toutes", "All")}</option>
              {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div>
            <label className="label">{tr("Moteur", "Engine")}</label>
            <select className="input" value={engine} onChange={(e) => setEngine(e.target.value as typeof engine)}>
              <option value="talking_photo">{tr("Talking Photo — rapide (recommandé)", "Talking Photo — fast (recommended)")}</option>
              <option value="photo_avatar_group">{tr("Photo Avatar Group — entraîné", "Photo Avatar Group — trained")}</option>
            </select>
          </div>
          <label style={{ display: "flex", alignItems: "flex-end", gap: 8, fontSize: 13, paddingBottom: 8, cursor: "pointer" }}>
            <input type="checkbox" checked={useIv} onChange={(e) => setUseIv(e.target.checked)} />
            {tr("Moteur Avatar IV (plus réaliste, + de crédits)", "Avatar IV engine (more realistic, more credits)")}
          </label>
        </div>

        <div>
          <label className="label">{tr("Image de référence (upload)", "Reference image (upload)")}</label>
          <div onClick={() => fileRef.current?.click()}
            style={{ border: `1.5px dashed ${file ? "var(--accent)" : "var(--border-strong)"}`, borderRadius: "var(--r-sm)",
              padding: "16px", textAlign: "center", cursor: "pointer", background: "var(--surface)" }}>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" style={{ display: "none" }}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            {file ? <div style={{ fontWeight: 600, fontSize: 13.5 }}>{file.name}</div>
              : <div className="faint" style={{ fontSize: 13 }}>{tr("Choisir le fichier — portrait net, de face", "Choose a file — sharp, front-facing portrait")}</div>}
          </div>
        </div>

        <div>
          <div className="faint" style={{ textAlign: "center", fontSize: 12, margin: "-4px 0 6px" }}>{tr("— ou —", "— or —")}</div>
          <label className="label">{tr("Description textuelle (génère l'image via nano-banana)", "Text description (generates the image via nano-banana)")}</label>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)}
            placeholder="a friendly man in his 30s, short brown hair, blue shirt" />
        </div>

        <div>
          <button className="btn" onClick={create} disabled={busy || !name.trim() || (!file && !description.trim())}>
            {busy ? tr("Création…", "Creating…") : tr("Créer l'avatar", "Create avatar")}
          </button>
        </div>
      </div>

      {avatars.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 14 }}>
          {avatars.map((a) => {
            const st = STATUS_COLOR[a.status];
            return (
              <div key={a.id} className="card" style={{ padding: 12, display: "grid", gap: 9 }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/avatars/${a.id}/image`} alt={a.name}
                  onError={(e) => {
                    const t = e.currentTarget;
                    t.onerror = null;
                    t.src =
                      "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><rect width='120' height='120' fill='%23242a31'/><circle cx='60' cy='48' r='22' fill='%233a424c'/><rect x='28' y='78' width='64' height='34' rx='17' fill='%233a424c'/></svg>";
                  }}
                  style={{ width: "100%", aspectRatio: "1 / 1", objectFit: "cover", borderRadius: "var(--r-sm)", background: "var(--surface-2)" }} />
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ fontWeight: 650, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.name}</div>
                  <span style={{ fontSize: 10.5, fontWeight: 600, color: st.color, background: st.bg, padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap" }}>{statusLabel(a.status)}</span>
                </div>
                {a.status === "error" && a.error && <div style={{ fontSize: 11, color: "#b91c1c", lineHeight: 1.4 }}>{a.error}</div>}
                <button className="btn btn-ghost" style={{ fontSize: 12, padding: "5px 10px" }} onClick={() => remove(a.id, a.name)}>{tr("Supprimer", "Delete")}</button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
