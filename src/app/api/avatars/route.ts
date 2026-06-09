import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/run-paths";
import { ensureInit } from "@/lib/init";
import { listAvatars, createAvatar, getAvatar, updateAvatar, type AvatarEngine } from "@/lib/avatars";
import { ingestAvatar } from "@/lib/services/heygen-avatar";

export const runtime = "nodejs";

function avatarsDir(): string {
  const dir = path.join(DATA_DIR, "avatars");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function extFor(file: File): string {
  const t = (file.type || "").toLowerCase();
  if (t.includes("png")) return ".png";
  if (t.includes("webp")) return ".webp";
  const fromName = path.extname(file.name || "").toLowerCase();
  if (fromName === ".png" || fromName === ".webp" || fromName === ".jpg" || fromName === ".jpeg") {
    return fromName === ".jpeg" ? ".jpg" : fromName;
  }
  return ".jpg";
}

export async function GET() {
  ensureInit();
  return NextResponse.json(listAvatars());
}

export async function POST(req: Request) {
  ensureInit();

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "Expected multipart/form-data with an image." }, { status: 400 });
  }

  const name = String(form.get("name") || "").trim();
  if (!name) return NextResponse.json({ error: "Avatar name is required." }, { status: 400 });

  const imageVal = form.get("image");
  const hasImage = imageVal instanceof File && imageVal.size > 0;
  const description = String(form.get("description") || "").trim() || null;

  // Per the mockup: create from a reference IMAGE **or** a text DESCRIPTION
  // (the description is turned into an image via kie.ai nano-banana during ingest).
  if (!hasImage && !description) {
    return NextResponse.json(
      { error: "Provide a reference image or a text description." },
      { status: 400 }
    );
  }

  const engineRaw = String(form.get("engine") || "talking_photo");
  const engine: AvatarEngine = engineRaw === "photo_avatar_group" ? "photo_avatar_group" : "talking_photo";
  const motionPrompt = String(form.get("motionPrompt") || "").trim() || null;
  const useAvatarIv = String(form.get("useAvatarIv") || "") === "1";
  const channelIdRaw = String(form.get("channelId") || "").trim();
  const channelId = channelIdRaw ? Number(channelIdRaw) : null;

  let id: number;
  try {
    id = createAvatar({
      name,
      description,
      engine,
      motion_prompt: motionPrompt,
      use_avatar_iv: useAvatarIv,
      channel_id: channelId,
      status: "pending",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 409 });
  }

  // Persist a local copy of an uploaded reference image (UI thumbnail + HeyGen
  // source). For text-only avatars, ingestAvatar generates the image instead.
  if (hasImage) {
    const image = imageVal as File;
    const ext = extFor(image);
    const imgPath = path.join(avatarsDir(), `${id}${ext}`);
    try {
      const buf = Buffer.from(await image.arrayBuffer());
      fs.writeFileSync(imgPath, buf);
      updateAvatar(id, { ref_image_path: imgPath });
    } catch (e) {
      updateAvatar(id, { status: "error", error: `Failed to save reference image: ${(e as Error).message}` });
      return NextResponse.json({ error: "Failed to save reference image." }, { status: 500 });
    }
  }

  // Ingest into HeyGen in the background; the UI polls /api/avatars/[id] for status.
  ingestAvatar(id).catch((e) => {
    // eslint-disable-next-line no-console
    console.error("avatar ingest crash", e);
  });

  return NextResponse.json(getAvatar(id));
}
