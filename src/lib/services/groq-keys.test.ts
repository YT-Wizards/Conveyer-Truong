import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The Groq key POOL: parsing GROQ_API_KEY into a rotate-able list, and the simple
 * rotation helper the two secondary Groq paths (transcribe.ts / tts-align.ts) use.
 *
 * settings is mocked to a plain store and fetch is stubbed, so these are pure unit
 * tests of the pool logic — no DB, no network, no ffmpeg.
 */

const store = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("../settings", () => ({ getSetting: (k: string) => store.values[k] ?? "" }));

import { groqApiKeys, groqTranscribe } from "./groq-keys";

beforeEach(() => {
  store.values = {};
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("groqApiKeys — parsing the pool", () => {
  it("returns [] when unset or blank", () => {
    expect(groqApiKeys()).toEqual([]);
    store.values.GROQ_API_KEY = "   \n  \n";
    expect(groqApiKeys()).toEqual([]);
  });

  it("returns a single key trimmed", () => {
    store.values.GROQ_API_KEY = "  gsk_one  ";
    expect(groqApiKeys()).toEqual(["gsk_one"]);
  });

  it("splits a newline-separated pool, trimming and dropping blanks", () => {
    store.values.GROQ_API_KEY = "gsk_a\n gsk_b \n\n\tgsk_c\n";
    expect(groqApiKeys()).toEqual(["gsk_a", "gsk_b", "gsk_c"]);
  });

  it("also accepts comma / semicolon separators (mirrors PEXELS_API_KEY)", () => {
    store.values.GROQ_API_KEY = "gsk_a, gsk_b ; gsk_c";
    expect(groqApiKeys()).toEqual(["gsk_a", "gsk_b", "gsk_c"]);
  });

  it("de-duplicates repeated keys, preserving first-seen order", () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b\ngsk_a";
    expect(groqApiKeys()).toEqual(["gsk_a", "gsk_b"]);
  });
});

/** The Authorization header sent on the i-th fetch call (bypasses the no-arg mock tuple typing). */
function authHeader(mock: ReturnType<typeof vi.fn>, i: number): string {
  const [, init] = mock.mock.calls[i] as unknown as [unknown, { headers: Record<string, string> }];
  return init.headers.Authorization;
}

/** A minimal Response-like stub for the fetch mock. */
function res(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    headers: new Headers(),
  } as unknown as Response;
}

describe("groqTranscribe — key rotation", () => {
  it("throws (without fetching) when the pool is empty", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(groqTranscribe(() => new FormData())).rejects.toThrow(/GROQ_API_KEY is not set/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the first key and does not touch the rest on success", async () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b\ngsk_c";
    const fetchMock = vi.fn(async () => res(200, { words: [{ word: "hi", start: 0, end: 1 }] }));
    vi.stubGlobal("fetch", fetchMock);

    const out = (await groqTranscribe(() => new FormData())) as { words: unknown[] };
    expect(out.words).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authHeader(fetchMock, 0)).toBe("Bearer gsk_a");
  });

  it("rotates to the next key on a 429 rate limit", async () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(res(429, "rate limited"))
      .mockResolvedValueOnce(res(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await groqTranscribe(() => new FormData());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authHeader(fetchMock, 0)).toBe("Bearer gsk_a");
    expect(authHeader(fetchMock, 1)).toBe("Bearer gsk_b");
  });

  it("rotates past a dead key (401) to a working one", async () => {
    store.values.GROQ_API_KEY = "gsk_dead\ngsk_live";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(res(401, "invalid api key"))
      .mockResolvedValueOnce(res(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await groqTranscribe(() => new FormData());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops immediately on a non-retryable 400 (same bad request on every key)", async () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b";
    const fetchMock = vi.fn(async () => res(400, "bad request"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(groqTranscribe(() => new FormData())).rejects.toThrow(/Groq Whisper 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws the last error when every key is exhausted", async () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b";
    const fetchMock = vi.fn(async () => res(429, "rate limited"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(groqTranscribe(() => new FormData())).rejects.toThrow(/Groq Whisper 429/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the form for each attempt (a FormData body is consumed once by fetch)", async () => {
    store.values.GROQ_API_KEY = "gsk_a\ngsk_b";
    const build = vi.fn(() => new FormData());
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(res(500, "server error"))
      .mockResolvedValueOnce(res(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await groqTranscribe(build);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
