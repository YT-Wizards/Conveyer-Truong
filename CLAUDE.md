# CLAUDE.md — project context for Claude Code

Auto-loaded by Claude Code. Full picture of **Faceless Video Generator**.

---

## What Faceless Video Generator is

A **local web app** that turns a written script into a finished, avatar-fronted
**documentary YouTube video**. The operator pastes a script and picks a recurring
**avatar** (an ultra-realistic presenter created once from a reference photo).
**ElevenLabs** narrates the whole script; **HeyGen** brings the avatar to life,
lip-synced to that narration; the rest of the screen time is filled with **real
internet footage** (Pexels / Pixabay / Openverse / Wikimedia, optionally YouTube)
or **AI b-roll** (Grok via 69labs) — operator's choice (AI / real / mix). Still
images get a **Ken Burns** zoom. Runs entirely on the user's machine
(Next.js dev server + local SQLite + local FFmpeg).

**Target user**: non-technical YouTube creators. UX must stay simple.
**Built from**: Conveyer Grok – Bullnet 2.0 (faceless AI-video pipeline). It
adds the avatar library, the script→ElevenLabs→HeyGen flow, the broader
real-footage search, and Ken Burns on stills.

**Read `docs/DESIGN.md`** — it has the full design + the confirmed HeyGen,
ElevenLabs, footage-source and Ken Burns API details.

---

## Stack

- **Next.js 16** (App Router, Turbopack) · **React 19** · **TypeScript** · **Tailwind 4**
- **better-sqlite3** — local DB at `~/.faceless-studio/studio.db` (override `FACELESS_STUDIO_DATA_DIR`)
- **fluent-ffmpeg** / system FFmpeg — voiceover concat, Ken Burns, beat compositing
- Node ≥ 20. Dev server: `npm run dev` on port 3000.

---

## The studio pipeline (the new core)

`POST /api/studio` (script **or** `voiceoverUploadId`, + avatarId + visualMode +
timing) → inserts a `runs` row, snapshots the chosen avatar + channel onto it,
fires `runStudioPipeline()` in the background → UI streams logs at `/runs/[id]`.

`src/lib/studio-pipeline.ts` `runStudioPipeline(runId, script, voiceoverUploadPath?)`:
1. **Voiceover** — the ONLY place the two narration sources differ (see
   "Upload voiceover" below). Script mode: `services/elevenlabs-voiceover.ts`
   synthesizes the whole script via ElevenLabs `/with-timestamps`, returning
   `voiceover.mp3` + per-word timings (no Whisper pass); long scripts are chunked
   + timings offset to one timeline. Upload mode: `services/voiceover-file.ts`
   ingests the operator's file instead. **Both return the same `Voiceover`**, so
   steps 2–4 are shared verbatim.
2. **Beats** — `services/studio-plan.ts` folds words into ~`SECONDS_PER_VISUAL`
   beats (sentence-aware), picks ~`AVATAR_FREQUENCY_PERCENT` avatar beats
   (beat 0 = full "avatar", others = "split"), asks Gemini for a concrete visual
   query per b-roll beat, and assigns real-vs-AI source by ratio.
3. **Per beat** (concurrency-limited):
   - b-roll (broll/split) → `services/visual-source.ts`: real footage from
     Pexels/Pixabay/Openverse/Wikimedia (+ opt-in YouTube via yt-dlp), else AI
     via `img2vid.ts`. Stills → `services/ken-burns.ts` zoom clip.
   - avatar (avatar/split) → slice that beat's audio, `services/heygen-video.ts`
     generates a HeyGen talking-head clip for just that slice (cheap — only ~15%
     of beats), driven by our ElevenLabs audio.
4. **Composite** — `services/studio-assemble.ts` renders each beat silent to its
   exact length, concatenates (hard cuts), and muxes the one master voiceover.

The faceless base pipeline (`pipeline.ts`, scene-split) and the old "upload a
finished avatar MP4" flow (`avatar-pipeline.ts`, `/avatar`) still exist but are
not in the nav.

---

## Upload voiceover (narration the operator recorded themselves)

The operator picks a narration source on `/` — **Script** (paste text, we
synthesize) or **Upload voiceover** (their own recording). Upload mode exists
because a creator who already has a narration — their own voice, or one produced
elsewhere — was otherwise forced through one of our TTS providers to use the
product at all, and paid for a voice they didn't want.

### The `Voiceover` abstraction is the whole design

```
synthesizeVoiceover(script) → ElevenLabs → mp3 + alignment → Voiceover
voiceoverFromFile(upload)   → transcode  → mp3 + Whisper   → Voiceover
                                                              ↓
                     planner · avatar slicing · assembly · Resume
```

`Voiceover { filePath, durationSec, words }` is the **single seam**. Everything
downstream already treated the audio as opaque, so the feature adds ONE branch to
`runStudioPipeline` (step 1) and changes nothing else — no planner, visual,
avatar or assembly code is branched or duplicated. When you extend this, keep new
narration sources behind that same seam; a second branch further down the
pipeline is the thing this design exists to prevent.

### Flow

1. **`POST /api/uploads/voiceover?filename=…`** — audio is the **raw request
   body, not multipart**, so it streams to disk via `Readable.fromWeb` +
   `stream/promises.pipeline` in constant memory (measured: a 403 MB upload moved
   RSS by ~31 MB). `formData()`/`arrayBuffer()` would spike the heap by the full
   file size.
2. The file is staged at `<DATA_DIR>/uploads/<uuid>.<ext>` and validated by
   `services/voiceover-upload.ts` **before any run row exists** — a rejection
   costs nothing: no run, no voiceover spend, no HeyGen call. Rejected and
   half-written files are deleted immediately.
   → 200 `{ uploadId, durationSec, sizeBytes, codec, sampleRateHz, channels }`
   → 400 `{ error, reason }`, `reason ∈ empty | unreadable | no_audio_stream |
   no_duration | too_long`.
3. **`POST /api/studio` with `voiceoverUploadId`** (never raw audio). Script and
   upload are **mutually exclusive** — neither is 400 "Script is required."
   (byte-identical to the pre-feature check, so old clients can't tell the
   difference), both is 400.
4. `resolveStagedUpload()` maps the id to its file; `runStudioPipeline(runId, "",
   path)` ingests it via `services/voiceover-file.ts`.

### Formats & limits

- **Whatever ffmpeg can decode.** The UI advertises mp3/wav/m4a/aac/flac/ogg, but
  the file **extension is never a gate** — `extForUpload()` is cosmetic (unknown →
  `.bin`) and ffprobe sniffs the real container. A video file works too (`-vn`
  takes its audio track); a renamed `.txt` is rejected by the probe, not the name.
- **300 minutes** (`UPLOAD_MAX_MINUTES`). Groq caps ONE transcription request at
  25 MB (~54 min of our mono/16 kHz/64 kbps downmix), but `whisperWords` now
  SEGMENTS long audio at 25-min boundaries (ffmpeg `-f segment` on the downmix),
  transcribes each chunk (with 429/5xx retries honoring Retry-After — a multi-hour
  file can trip Groq's audio-seconds-per-hour quota mid-sequence), and offsets each
  chunk's words by the summed REAL durations of prior chunks (probed, not assumed —
  the last chunk is short). So the cap is a cost/render-time brake, not a Whisper
  limit; raise it freely. No byte-size cap — the stream never buys memory. A
  one-time migration bumped a stored legacy "50" to "300".
- `UPLOAD_MAX_MINUTES` is a DB/API-only key with no form field. Normal, not an
  oversight (see the settings note below).

### Invariants — the load-bearing ones

- **The master is ALWAYS `<runDir>/audio/voiceover.mp3`.** Any input is transcoded
  to it (libmp3lame 192k/44.1 kHz). That filename is why Resume needed **zero
  changes**: `canResumeStudioRun` and `resumeStudioPipeline` look it up by name,
  so an upload-sourced run resumes exactly like a script one. Don't "optimize"
  away the transcode for an mp3 input — normalizing the container is what makes
  the rest true.
- **Duration is probed from the TRANSCODED master, never the upload.** A truncated
  source can declare a longer duration in its header than it contains, and every
  beat timing derives from this number.
- **Validation uses `probeAudioStrict`, not `probeDurationSafe`** — the safe probe
  invents a duration from file size for unreadable input, which would let a
  renamed text file through the gate.
- **Timings are real or the run fails.** There is no script to fall back on, so
  `voiceoverFromFile` throws on zero words rather than accepting
  `proportionalWords()`. Evenly-spaced fabricated timings are precisely the defect
  that desynced every pre-Groq non-ElevenLabs run; a clear failure beats a
  silently drifting video.
- **`GROQ_API_KEY` is required, and refused early — twice.** `/api/studio` 409s
  before the run row exists; `voiceoverFromFile` re-checks *before* transcoding.
  Neither is redundant: the pipeline is also reachable without passing through the
  route. Whisper is the only way to time audio that has no script.
- **`resolveStagedUpload` treats the id as hostile.** It comes from a request
  body, so it is matched against a strict UUID pattern **before** the filesystem is
  touched — that, not sanitization afterwards, is what stops `../../etc/passwd`
  being joined onto the staging path. The extension is discovered by listing the
  directory, never trusted from input.
- **Script mode is byte-identical.** `config_json` gains `voiceoverSource:
  "upload"` **only** on upload runs, and nothing branches on it (the pipeline is
  handed the path directly) — it is provenance, so a run can be identified later.
  Verified against a pre-change run.

### Cost

No voiceover generation cost — the operator supplies the audio. The only spend is
Groq Whisper (`COST_GROQ_USD_PER_AUDIO_HOUR`, ~$0.11/h ⇒ ~$0.006 for a 3-min
video), metered by the existing `recordGroqTranscription` inside `alignWords`.

---

## Avatar library (the core feature)

- DB table `avatars` (see `db.ts`) + CRUD in `src/lib/avatars.ts`.
- Create: `/avatars` page → `POST /api/avatars` (multipart: name, description,
  engine, image). Saves a local copy of the reference image under
  `<DATA_DIR>/avatars/<id>.<ext>`, then `services/heygen-avatar.ts` `ingestAvatar()`
  registers it with HeyGen in the background; the UI polls status.
- Avatar **type** (`avatars.engine`): **talking_photo** (default, no training —
  upload → `talking_photo_id`) or **photo_avatar_group** (trained, slower).
  `status`: pending → training → ready → error.
- Render **engine** — a separate axis from the type, stored across TWO columns, and
  the operator's INTENT (never a cached capability). There is no `render_engine`
  column; don't add one, it would only drift:
  | stored | engine | rendered via |
  |---|---|---|
  | `api_engine = 'avatar_v'` | Avatar V | v3 `POST /v3/videos` |
  | `use_avatar_iv = '1'` | Avatar IV | v2 `use_avatar_iv_model: true` |
  | both NULL | Legacy (HeyGen calls it "Unlimited") | v2, flag omitted |
  NULL `use_avatar_iv` genuinely means Legacy, not "unset": the pipeline decodes it
  with a strict `=== "1"`, so pre-column rows really do render without the flag.
  `use_avatar_iv_model` is valid for **both** v2 character types (talking_photo AND
  avatar) — it applies to imported avatars too.
- **Avatar V availability is HeyGen's live `supported_api_engines`, per avatar, and is
  never cached or inferred.** HeyGen's docs claim Avatar V is Digital-Twin-only; the
  live API contradicts them and grants it to ordinary photo avatars, so nothing
  filters on `avatar_type` — follow the API, not the docs. Avatars created through our
  own upload flow arrive WITHOUT avatar_v, and no rule for how support is granted is
  documented or discoverable (several hypotheses were tested and falsified), so the UI
  never advises how to obtain it. A v3 look id IS a v2 avatar id — the same avatar
  through two APIs — which is why the Avatar V picker reuses the ordinary
  import-by-id flow instead of adding a second workflow.
- A run snapshots the resolved avatar onto `runs.avatar_*` columns at create time,
  **including `avatar_api_engine`** — that one is load-bearing, not bookkeeping: an
  Avatar V avatar stores as `engine='talking_photo'` + `use_avatar_iv=NULL`, byte-identical
  to a Legacy one, so without the snapshot a resumed run cannot tell them apart, falls onto
  v2, and renders Avatar V as Legacy at $1/min instead of $4. Don't "simplify" it into a
  live read of `avatars.api_engine`: the row can be edited or deleted between create and
  resume, and a run must replay what it was CREATED with.
- **Eligibility is re-checked live once per execution, never cached.** `/api/studio`
  checks before the run row exists (a refusal costs nothing); `resumeStudioPipeline`
  checks again, because resume re-enters the pipeline without passing through that route.
  Neither fails open, and neither ever downgrades to Avatar IV — a stored `api_engine`
  records what was CHOSEN, never that HeyGen still grants it.

### Rendering Avatar V (`POST /v3/videos`)

Verified live (2026-07-17) — the v3 body is built SEPARATELY from v2's in
`heygen-video.ts`, and must stay that way:

- **v3 validates strictly**: an unknown field is `400 "Extra inputs are not permitted"`,
  never a silent ignore. Every v2-only field is therefore fatal here — which is why there
  is no shared request builder, and why `buildV3Body`'s exact key set is pinned by a test.
  Do not add a field without probing it first.
- Body is a **tagged union on top-level `type`** (`avatar` | `image` | `cinematic_avatar`).
  Omitting it 400s before any other validation.
- `engine.type` (`avatar_v` | `avatar_iv` | `avatar_iii`) is **optional to the API** —
  omitted, it renders on HeyGen's default. Always send it: an omitted engine is a silent
  substitution.
- v2's `dimension: {width,height}` is **rejected**. v3 takes `resolution`
  (`4k`|`1080p`|`720p`) + `aspect_ratio` (`16:9`|`9:16`|`4:5`|`5:4`|`1:1`|`auto`).
  `v3Size()` maps our `WxH`, keying the tier off the **shorter** side (portrait 1080 is
  still 1080p). `1:1` is real here — square needs no coercion, unlike Veo.
- `expressiveness` is **rejected** for `avatar_v`. `title`, `background` and
  `motion_prompt` are accepted.
- **No `/v3/assets` upload path, deliberately.** An asset from the existing raw v1
  endpoint (`uploadAsset`) resolves via `GET /v3/assets/{id}` and is accepted as
  `audio_asset_id` — proven by a real render. So `uploadWithRetry` is shared, and its
  retry/cancellation handling is not duplicated. (The two endpoints return different
  shapes: v1 `data.id`, v3 `data.asset_id`.)
- Create returns `data.video_id`; the status payload calls the same thing `id`.
  Poll `GET /v3/videos/{id}`: `waiting` → `processing` → `completed`, with `video_url`
  and `duration` appearing only on completion. The failure payload has never been
  observed. Polling/deadline/cancellation and `download()` are the v2 ones, reused.

---

## Key external services

| Service | Used for | Setting |
|---|---|---|
| **ElevenLabs** | narration voiceover (+ word timings) | `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL` |
| **Groq (Whisper)** | word timings for an UPLOADED voiceover — **required** in upload mode (also single-shot TTS) | `GROQ_API_KEY`, `UPLOAD_MAX_MINUTES` |
| **HeyGen** | create avatar + render talking-head clips | `HEYGEN_API_KEY` |
| **Gemini** | per-beat visual search query | `GOOGLE_API_KEY` (optional) |
| **Pexels / Pixabay / Openverse / Wikimedia** | real footage + stills | `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `OPENVERSE_TOKEN`, `FOOTAGE_SOURCES` |
| **SERPHouse** | real stills via image search ("serphouse" source; open-web licensing is the operator's responsibility). Uses the **`/bing-image`** endpoint, NOT the Google image SERP — verified live 2026-07-28: Google items come back with `original:""` (thumbnails only). **The th.bing.com cache stores ONLY ~474px thumbnails** — an oversized `w=4000&h=4000` box returns a canvas of that size that is mostly WHITE PADDING with the thumb centred (a dimension probe reads "3840×2592" and lies; run 3aebde5e shipped that), and `rs=1` blur-upscales instead. So `serphouseFullSize()` fetches the thumb at NATIVE size only, `materialize()` upgrades a serphouse hit to the source page's **og:image** (the real original) with the thumb as fallback, watermarked stock-agency pages (dreamstime/alamy/istock/…) are dropped at parse time, and every downloaded still passes `gateStillImage` (padding-crop + ≥800×450). Bing needs `lang:"en-US"` (plain `en` 400s) and a `loc`. | `SERPHOUSE_API_KEY` |
| **yt-dlp (YouTube)** | OPT-IN real footage (copyright risk) | `YT_DLP_ENABLED`, `YT_DLP_PATH` |
| **GPT Image** | AI b-roll — **the default engine** (`AI_PROVIDER=gpt`) | `GPT_IMAGE_API_KEY`, `GPT_IMAGE_BASE_URL`, `GPT_IMAGE_MODEL`, `GPT_IMAGE_RETRIES`, `GPT_IMAGE_QUALITY` (default `medium` — unset, gateways render the slowest top tier), `GPT_IMAGE_TIMEOUT_SEC` (default 120; the old fixed 180s compounded with retries+regens to ~45 min on one beat) |
| **69labs (Grok)** | AI b-roll | `LABS69_API_KEY` |
| **Magnific AI** | AI b-roll (Mystic image + Ken Burns / Hailuo video) — extra backend + fallback | `MAGNIFIC_API_KEY`, `MAGNIFIC_ENABLED` |

**GPT Image** (`services/gpt-image.ts`) is an OpenAI-COMPATIBLE `/images/generations`
gateway (v98store by default), so the base URL is part of the credential and is
editable next to the key. Unlike every other AI backend there is no job queue —
the call is synchronous and returns `data[0].b64_json` (or `data[0].url` on some
gateways; both handled). It is **image-only**, so it has no `video` catalog, it
ignores `KIE_AI_MEDIA`, and an AI beat is always a still + Ken Burns. When it's the
chosen provider and nothing else is configured, exhausting its attempts throws a
clear error (rather than falling through to the 69labs floor and reporting a
misleading "LABS69_API_KEY is not set").

HeyGen v1/v2 API (supported through 2026-10-31): `X-Api-Key` header; upload asset
(raw binary) → `image_key`/audio `id`; `/v2/video/generate` with `voice.type:"audio"`
+ `audio_asset_id`; poll `/v1/video_status.get`. Details in `docs/DESIGN.md`.

---

## Conventions & gotchas (inherited base — still true)

- DB lives **outside** the project tree so `git pull` never touches user data.
  Schema changes use `tryAddColumn()` in `db.ts` (no `ADD COLUMN IF NOT EXISTS`).
- Settings form is schema-driven — add the key to `SETTING_KEYS` + `DEFAULTS` in
  `settings.ts`, and (only if it needs a form field) a field in
  **`app/full-settings/_groups.ts`** — NOT `app/settings/`, which is a hand-written
  page built from `_components/`. `MAIN_TITLES` there picks which groups appear on
  the main `/settings` page; the rest show on `/full-settings`.
  A key does **not** have to appear in the form: only 7 of the 35 `COST_*` rates do,
  and the `COST_HEYGEN_*` ones are deliberately DB/API-only. A settings key with no
  field is a normal, working key — not an oversight to "fix".
- Settings **seed the DB from `DEFAULTS` on first run, and the DB then wins over the
  environment**. So exporting an env var does nothing for any key that has a
  `DEFAULTS` value — change it in the DB (or via the settings API), not the env.
- Secrets are masked with `…` to the UI; the save handler skips values still
  containing `…` so it never overwrites a real key with the mask.
- Project path can contain spaces — always `path.join`; ffmpeg concat lists
  single-quote-escape paths.
- UI uses the `globals.css` design tokens / `.btn` / `.card` / `.input` classes.
- **`avatars.imported` = '1' means we only REFERENCE an avatar the operator made on
  HeyGen.** Deleting such a row must never DELETE it from their HeyGen account
  (`ownsHeygenAsset()` is the guard). Only avatars we created there are ours to remove.
- **"ready" in our DB ≠ still exists on HeyGen.** An avatar can be deleted on HeyGen's
  side while its row stays `ready` here; every avatar beat then 404s
  ("avatar look not found"). `/api/studio` pre-flights the asset with
  `verifyHeygenAvatar` BEFORE the voiceover is paid for — it fails **open**
  (only a definitive `checked && !engine` refuses), so a network blip never blocks a
  run. If beats still fail mid-run they degrade to b-roll, and the run records
  `runs.degraded` ('avatar_all' | 'avatar_partial') so it can't pass for a clean
  success. Keep that honest: a run that quietly ships a faceless video as "done" is
  the bug this exists to prevent.

## Verify a change

1. `npx tsc --noEmit` — 0 errors.
2. `npx vitest run` — all pass. Tests import with **relative** paths (`./avatars`),
   not the `@/` alias: that alias is a Next tsconfig path and vitest does not resolve
   it, so `@/lib/...` in a test fails to import even though `tsc` is happy.
3. `npx next build` — compiles + prerenders all pages. (It rewrites `next-env.d.ts`;
   that edit is a build artifact, not yours — revert it.)
4. `npm run dev`, exercise the changed page. A real end-to-end render needs
   HeyGen + ElevenLabs keys (you provide them).

**A curl of the page proves almost nothing about the UI.** Client-side effects don't
run, so a render loop, a request storm or a dead handler all look fine. To check
behaviour, drive the real page over the Chrome DevTools Protocol
(`--headless=new --remote-debugging-port=9222`), and stub server data by intercepting
the API with `Fetch.enable`/`fulfillRequest` rather than writing fixtures into the
user's DB. When asserting on `innerText`, pick a string unique to the block you're
testing — `innerText` includes `<option>` labels, so probing for text that also
appears in a `<select>` matches in every state.

## Known follow-ups

- **Staged uploads are never swept.** `<DATA_DIR>/uploads/<uuid>.<ext>` is deleted on
  rejection and on a failed transfer, but a *successful* upload stays on disk forever —
  including one the operator staged and then never started a run with. Nothing breaks
  (ids are UUIDs, `resolveStagedUpload` only ever finds the right one), it just grows.
  A sweep of files older than N days is the fix; deleting on consumption is NOT, because
  a run must stay re-runnable from its staged source.
- **Two Groq call sites are unmetered.** `recordGroqTranscription` is called only from
  `alignWords` in `elevenlabs-voiceover.ts` — the upload path, which is metered.
  `services/transcribe.ts` and `services/tts-align.ts` also hit `api.groq.com` and bill
  nothing to the ledger, so `/costs` understates Groq for runs using those paths.
- **Avatar V pricing is measured, not published.** `COST_HEYGEN_AVATAR_V_USD_PER_MIN`
  ($4.00) remains an estimate: HeyGen prices Avatar V only for Digital Twin, and this
  combination is unpriced. Measured 2026-07-17 — 14.977s of avatar beats over 3 renders
  consumed 20 plan credits (80.1 credits/min), consistent with $4.00/min **if** a credit
  is $0.05, which HeyGen's API does not expose. Consumption also rounds up per render
  (a 1s clip cost 2 credits vs the 1.3 a linear rate predicts), so very short avatar
  beats cost more than the per-second model says. Settle it from an invoice, not by
  guessing.
- `AvatarHandle.motionPrompt` is **dead**: collected, stored and snapshotted, but
  never put on any HeyGen request. `/v3/videos` accepts `motion_prompt` (verified) —
  wire it on the Avatar V path, or drop the field. It does nothing today.
- **Avatar V at 4K is untested.** `v3Size()` will emit `resolution: "4k"` for a ≥2160
  channel. The enum accepts it, but no 4K Avatar V render has ever been attempted —
  validation stopped at the audio check. If it fails it fails loudly (the beat degrades
  to b-roll and the run is marked `degraded`), but don't claim it works.
- `useT()` returns a **NEW function on every render**. It is therefore unsafe as a
  `useCallback`/`useEffect` dependency — doing so gives the callback a new identity
  every render, which re-fires the effect, which sets state, which re-renders. That
  loop already shipped once and hammered the HeyGen API from a single page view. Keep
  `tr()` out of those deps (translate at render), or memoize `useT`.
- Channels (`channels` table) carry a default avatar (`channels.avatar_id`); the
  Chaînes UI doesn't yet expose picking it (set via API). A stale/deleted channel
  default degrades to a faceless run (it won't block the channel).
- YouTube/yt-dlp source is wired but OFF by default (legal); needs the `yt-dlp`
  binary installed.
- Avatar beats each call HeyGen separately — could be batched to cut render time.
- Veo can't render 1:1, so a square channel + `KIE_AI_MEDIA=video` coerces to 16:9
  (nano-banana images and real footage honor square). Minor.
- Per-channel `format` (resolution) IS threaded end-to-end (voiceover→beats→
  Ken Burns→HeyGen dimension/v3Size→assemble) as of the post-review pass.

## Verified (2026-07-24) — Upload voiceover

`tsc` 0 · `vitest` 279 pass · `next build` exit 0. Shipped in six staged commits
(rate constant → strict probe → upload route → `Voiceover` abstraction → pipeline seam →
UI), each audited and gated separately.

- **End-to-end**: an uploaded mp3 produced a finished video — transcribed by Groq
  Whisper, beats planned from those timings, avatar beats lip-synced, assembled.
- **Script mode is byte-identical**: `config_json` compared byte-for-byte against a
  pre-change run; identical tokens and beat structure.
- **Streaming, not buffering**: a 403.7 MB upload moved RSS by ~31 MB (~7.7%).
- **Resume unchanged**: an upload-sourced run resumes through the existing code path
  because the master is normalized to `audio/voiceover.mp3`. No Resume code was touched.
- **Traversal**: `resolveStagedUpload` rejects `../../etc/passwd` and 7 other hostile
  ids without touching the filesystem.
- **UI** driven over CDP (31/31) with `/api/*` intercepted — no runs created, DB untouched.

## Verified (2026-07-17)

`tsc` 0 · `vitest` 200 pass · `next build` exit 0 · DB migrations apply. The avatar
engine selector, Avatar V picker and run pages were driven in a real browser (CDP)
against a live HeyGen account; every HeyGen v3 fact above comes from probing that
account, not from the docs — which are wrong about Avatar V.

**Avatar V renders end-to-end through the pipeline.** Two real runs (2026-07-17)
produced 3 Avatar V beats via `POST /v3/videos`, `done`, not degraded.

Open, and deliberately not guessed at: the **credit→USD rate** (see pricing follow-up),
**4K** on Avatar V, and the **v3 failure payload** — no Avatar V render has ever failed,
so `pollVideoV3`'s error branch is written defensively but has never fired.

Earlier (2026-06-08): a 3-dimension adversarial review (kie/contract/UI) found 9
issues — all fixed (non-array fetch guards, kie.ai body-`code` error surfacing,
channel-default-avatar graceful degrade, format threading, empty-number input guard,
broken-thumbnail fallback, settings-load guard, dead-branch cleanup).
