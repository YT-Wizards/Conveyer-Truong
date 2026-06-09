"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

/**
 * Tiny, dependency-free i18n. Strings live inline at the call site as
 * `tr("Texte français", "English text")` — no key dictionary to maintain.
 * The chosen language persists in localStorage; default is French (the app's
 * original language). A FR/EN toggle lives in the top nav.
 */

export type Lang = "fr" | "en";

const LangCtx = createContext<{ lang: Lang; setLang: (l: Lang) => void }>({
  lang: "fr",
  setLang: () => {},
});

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>("fr");

  // Read the saved choice after mount (avoids SSR/client hydration mismatch).
  useEffect(() => {
    try {
      const s = localStorage.getItem("lang");
      if (s === "en" || s === "fr") setLangState(s);
    } catch {}
  }, []);

  const setLang = (l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem("lang", l);
      document.documentElement.setAttribute("lang", l);
    } catch {}
  };

  return <LangCtx.Provider value={{ lang, setLang }}>{children}</LangCtx.Provider>;
}

export function useLang() {
  return useContext(LangCtx);
}

/** Returns a translator: `tr(fr, en)` → the string for the current language. */
export function useT(): (fr: string, en: string) => string {
  const { lang } = useContext(LangCtx);
  return (fr: string, en: string) => (lang === "en" ? en : fr);
}
