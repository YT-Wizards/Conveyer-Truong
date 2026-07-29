import { describe, it, expect, vi } from "vitest";

/**
 * What a finished run reports it delivered.
 *
 * The bug this guards: an avatar could be deleted on HeyGen's side, every avatar beat
 * would 404 and degrade to b-roll, and the run still ended on an unqualified success.
 * The operator picked an avatar and got a faceless video with a green tick. This code
 * is what the UI keys on to say otherwise, so "no avatar at all" must never be
 * mistakable for "delivered as planned".
 */

// studio-pipeline pulls in the whole render stack at import; stub the leaves so this
// stays a pure unit test.
vi.mock("./settings", () => ({ getSetting: () => "" }));
vi.mock("./logger", () => ({ log: () => {} }));
vi.mock("./db", () => ({ default: { prepare: () => ({ get: () => undefined, run: () => {}, all: () => [] }) } }));

import { degradeCode } from "./studio-pipeline";

describe("degradeCode", () => {
  it("reports nothing when the avatar rendered on every beat", () => {
    expect(degradeCode(0, 12)).toBeNull();
  });

  it("reports 'avatar_all' when every avatar beat was dropped (the faceless video)", () => {
    expect(degradeCode(12, 12)).toBe("avatar_all");
  });

  it("reports 'avatar_partial' when only some beats fell back to b-roll", () => {
    expect(degradeCode(3, 12)).toBe("avatar_partial");
  });

  it("still says 'avatar_all' if dropped overshoots planned", () => {
    // The two are counted at different moments. If a count ever drifts, "all of them
    // failed" must not soften into the milder "some of them".
    expect(degradeCode(13, 12)).toBe("avatar_all");
  });

  it("reports nothing for a faceless run — no avatar was asked for, so none is missing", () => {
    // planned=0 with dropped=0 must stay NULL, not divide-by-zero into a warning on
    // every faceless run.
    expect(degradeCode(0, 0)).toBeNull();
  });

  /**
   * NULL is a real outcome, not just an initial state: the pipeline writes the result of
   * this on EVERY completion, so a Resume that finally renders the avatar clears an
   * earlier degrade instead of warning about a problem the run no longer has.
   */
  it("clears back to null once a resumed run renders the avatar", () => {
    expect(degradeCode(5, 10)).toBe("avatar_partial"); // first attempt
    expect(degradeCode(0, 10)).toBeNull(); // resumed, all beats rendered
  });
});
