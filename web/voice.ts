// Voice input on desktop: the browser's own speech recognition (Chrome: Google's service, Safari:
// Apple's). Each finished phrase is pasted into the terminal (no Enter). Phones use their
// keyboard's dictation instead. Needs a secure page: localhost or HTTPS.
import { useEffect, useRef, useState } from "react";

const Recognition: any = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
const KEY = "herdr-web.voice-lang";
export const LANGS: [string, string][] = [["", "Auto"], ["en-US", "English"], ["es-MX", "Español"]];

export function voiceLang(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}
export function setVoiceLang(l: string) {
  try {
    localStorage.setItem(KEY, l);
  } catch {}
}

/** Shown where the browser can recognize speech, except touch screens (they dictate with the keyboard). */
export const voiceAvailable = () => !!Recognition && !window.matchMedia("(pointer: coarse)").matches;

/** Start/stop listening; `onText` gets each finished phrase. `heard` is what is being said now. */
export function useVoice(onText: (text: string) => void) {
  const [on, setOn] = useState(false);
  const [heard, setHeard] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<any>(null);
  const send = useRef(onText);
  send.current = onText;

  const stop = () => rec.current?.stop();
  const start = () => {
    if (!Recognition || rec.current) return;
    const r = new Recognition();
    r.continuous = true;
    r.interimResults = true;
    const lang = voiceLang();
    if (lang) r.lang = lang;
    r.onresult = (e: any) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) {
          const text = t.trim();
          if (text) send.current(text + " ");
        } else interim += t;
      }
      setHeard(interim);
    };
    r.onerror = (e: any) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      setError(e.error === "not-allowed" ? "The browser blocked the microphone for this page." : `Voice: ${e.error}`);
      setTimeout(() => setError(null), 6000);
    };
    r.onend = () => {
      rec.current = null;
      setOn(false);
      setHeard("");
    };
    rec.current = r;
    setError(null);
    setOn(true);
    r.start();
  };

  useEffect(() => () => rec.current?.abort(), []);
  return { on, heard, error, toggle: () => (on ? stop() : start()) };
}
