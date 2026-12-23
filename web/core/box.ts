// Copied verbatim from herdr-app src/core/box.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// The agent's input box as it is now: a fresh watch-only attach over the current link (screen.ts, so the dim placeholder
// and ghost text are told apart, which terminal.read cannot), never the chat's live screen, which may be behind what was
// just typed (2026-12-22, a weak link: a draft was typed again over itself and went out garbled). Nothing here counts as
// typed until this screen shows it.
import { HcError, type HcClient } from "./hc";
import { utf8Encode } from "./bytes";
import { clearKeys } from "./input";
import { ScreenStream } from "./screen";

/** the box counts once it stood still this long (a first paint comes in pieces) */
const STILL_MS = 250;
/** a first paint, or keys typed, show up within this */
const SEEN_MS = 5_000;
const STEP_MS = 50;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Box {
  private constructor(
    private hc: HcClient,
    private address: string,
    private stream: ScreenStream,
  ) {}

  /** Throws ("box") when the screen cannot be followed: then nobody knows what the box holds. */
  static async open(hc: HcClient, address: string, size?: { cols?: number; rows?: number }): Promise<Box> {
    let stream: ScreenStream | null;
    try {
      stream = await ScreenStream.open(hc, address, size, () => {});
    } catch (e) {
      if (e instanceof HcError && (e.kind === "timeout" || e.kind === "closed")) throw e;
      throw new HcError("box", `the agent's screen cannot be read (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!stream) throw new HcError("box", "the agent's screen cannot be read");
    return new Box(hc, address, stream);
  }

  /** the screen as text */
  get text() {
    return this.stream.text;
  }

  /** What the box holds (images and folded pastes as drawn), standing still; null = no box on screen. */
  async read(): Promise<string | null> {
    const end = Date.now() + SEEN_MS;
    let last = this.stream.boxDrawn;
    let since = Date.now();
    while (Date.now() < end && !this.stream.ended) {
      await wait(STEP_MS);
      const now = this.stream.boxDrawn;
      if (now !== last) {
        last = now;
        since = Date.now();
      } else if (now !== null && Date.now() - since >= STILL_MS) return now;
    }
    if (this.stream.ended) throw new HcError("closed", "the link went while the agent's box was read");
    return null;
  }

  /** Does the box come to hold this? false = not seen in time: what it holds is not known. */
  async shows(ok: (held: string) => boolean): Promise<boolean> {
    for (const end = Date.now() + SEEN_MS; Date.now() < end && !this.stream.ended; await wait(STEP_MS)) {
      const held = this.stream.boxDrawn;
      if (held !== null && ok(held)) return true;
    }
    return false;
  }

  /**
   * Keys into the box: a normal attach at the terminal's own size, so typing on it changes nothing for the other
   * viewers; pieces a moment apart (one burst would be taken for a paste).
   */
  async type(writes: string[]): Promise<void> {
    const { channel } = await this.hc.open("terminal.attach", { terminal: this.address, ...this.stream.size, history: 0 }, { onData: () => {}, onClose: () => {} });
    try {
      for (const [i, w] of writes.entries()) {
        if (i) await wait(40);
        channel.write(utf8Encode(w));
      }
      // the last piece reaches the terminal before the attach goes
      await wait(60);
    } finally {
      channel.close();
    }
  }

  /** Empties the box and sees it empty; throws ("box") when it does not get there. */
  async empty(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const held = await this.read();
      if (held === null) throw new HcError("box", "the agent's input box is not on its screen");
      if (!held.trim()) return;
      await this.type([clearKeys(held)]);
      if (await this.shows((h) => !h.trim())) return;
    }
    throw new HcError("box", "the agent's input box could not be emptied");
  }

  close() {
    this.stream.close();
  }
}
