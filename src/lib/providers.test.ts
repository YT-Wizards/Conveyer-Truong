import { describe, it, expect } from "vitest";
import {
  AI_PROVIDERS,
  aiProviderMeta,
  aiModelsFor,
  defaultAiModel,
  isSupportedAiModel,
  type AiMedia,
} from "./providers";
import { DEFAULTS } from "./settings";

/** Pure, dependency-free — the registry is plain data + helpers. */
describe("AI provider/model registry", () => {
  it("resolves known providers and falls back to the first (kie) for unknown/empty", () => {
    expect(aiProviderMeta("magnific").id).toBe("magnific");
    expect(aiProviderMeta("nope").id).toBe("kie");
    expect(aiProviderMeta(null).id).toBe("kie");
  });

  it("every media catalog marks exactly one recommended model, and defaultAiModel returns it", () => {
    for (const p of AI_PROVIDERS) {
      for (const media of ["image", "video"] as AiMedia[]) {
        const models = aiModelsFor(p.id, media);
        if (!models.length) continue; // provider doesn't do that media
        const recommended = models.filter((m) => m.recommended);
        expect(recommended, `${p.id}/${media} recommended count`).toHaveLength(1);
        expect(defaultAiModel(p.id, media)).toBe(recommended[0].id);
      }
    }
  });

  it("SINGLE SOURCE OF TRUTH: each provider's recommended id equals the settings.ts DEFAULT for its key", () => {
    // If these drift, a run would generate with a model the UI doesn't show as default.
    for (const p of AI_PROVIDERS) {
      if (p.image) expect(DEFAULTS[p.image.key], `${p.id} image default`).toBe(defaultAiModel(p.id, "image"));
      if (p.video) expect(DEFAULTS[p.video.key], `${p.id} video default`).toBe(defaultAiModel(p.id, "video"));
    }
  });

  it("isSupportedAiModel gates catalogued ids only (drives Custom… detection)", () => {
    expect(isSupportedAiModel("kie", "image", "google/nano-banana")).toBe(true);
    expect(isSupportedAiModel("kie", "video", "veo3_fast")).toBe(true);
    expect(isSupportedAiModel("kie", "image", "some-brand-new-model")).toBe(false);
    expect(isSupportedAiModel("magnific", "image", "realism")).toBe(true);
    expect(isSupportedAiModel("69labs", "image", "imagen-4")).toBe(true);
  });

  it("all three current providers support both image and video", () => {
    for (const id of ["kie", "69labs", "magnific"]) {
      expect(aiModelsFor(id, "image").length, `${id} image`).toBeGreaterThan(0);
      expect(aiModelsFor(id, "video").length, `${id} video`).toBeGreaterThan(0);
    }
  });
});
