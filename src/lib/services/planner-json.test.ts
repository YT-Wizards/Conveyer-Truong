import { describe, it, expect } from "vitest";
import { parsePlannerJson } from "./studio-plan";

/**
 * Planner JSON salvage. Run 3aebde5e lost 12 beats to responses that died
 * mid-array ("Expected ',' or ']' after array element in JSON at position
 * 2984") — parsePlannerJson must recover every intact leading row from such a
 * tail instead of throwing the whole chunk to the keyword fallback.
 */
describe("parsePlannerJson", () => {
  const row = (i: number) =>
    `{"index": ${i}, "visual_query": "q${i}", "youtube_query": "y${i}", "ai_prompt": "p${i}", "ai_media": "image", "query_type": "generic", "footage_kind": "contemporary"}`;

  it("parses a clean array", () => {
    const rows = parsePlannerJson(`[${row(0)},${row(1)}]`);
    expect(rows).toHaveLength(2);
    expect(rows[1].visual_query).toBe("q1");
  });

  it("parses an array wrapped in prose/markdown", () => {
    expect(parsePlannerJson("Here you go:\n```json\n[" + row(3) + "]\n```")).toHaveLength(1);
  });

  it("salvages complete leading rows from a truncated tail", () => {
    const truncated = `[${row(0)},${row(1)},{"index": 2, "visual_query": "cut off mid str`;
    const rows = parsePlannerJson(truncated);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.index)).toEqual([0, 1]);
  });

  it("salvages rows before a corrupt (non-truncated) element", () => {
    // An unescaped quote breaks parsing mid-array even though the text goes on.
    const corrupt = `[${row(0)},{"index": 1, "visual_query": "bad "quote" here", "ai_prompt": "x"}, ${row(2)}]`;
    const rows = parsePlannerJson(corrupt);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].index).toBe(0);
  });

  it("throws when nothing is salvageable", () => {
    expect(() => parsePlannerJson("total garbage")).toThrow(/unparseable/);
    expect(() => parsePlannerJson("[")).toThrow(/unparseable/);
  });
});
