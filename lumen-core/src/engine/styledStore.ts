// Le magasin des blocs ASS/SSA d'une lecture, et ce qu'il rend à un moteur de sous-titres stylés. Un morceau à part
// (chargé au premier bloc ASS d'un film, voir `RemuxPlayback.takeStyled`) : `lumen-core.js` n'en porte rien.

import type { AttachedFont, AttachedFontLimits } from "./attachedFonts";
import type { StyledBlock, StyledEvent, StyledSubtitleFeed } from "./styledSubtitles";

/** Blocs gardés pour toutes les pistes ASS, et leur poids en caractères, avant de recentrer sur la tête de lecture. */
const MAX_HELD_BLOCKS = 20_000;
const MAX_HELD_CHARS = 8 << 20;
/** La fenêtre gardée une fois le plafond atteint, comme les répliques texte (`CUE_HISTORY_SECONDS`, remuxPlayback.ts). */
const HISTORY_MS = 60_000;
const FUTURE_MS = 120_000;

/** Les champs d'un bloc ; `null` s'il n'en a pas huit avant le texte. */
export function parseStyledBlock(block: Pick<StyledBlock, "data" | "startMs" | "durationMs">): StyledEvent | null {
  const fields: string[] = [];
  let at = 0;
  for (let i = 0; i < 8; i++) {
    const comma = block.data.indexOf(",", at);
    if (comma < 0) return null;
    fields.push(block.data.slice(at, comma));
    at = comma + 1;
  }
  const int = (value: string) => {
    const n = Number.parseInt(value.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    readOrder: int(fields[0]),
    layer: int(fields[1]),
    style: fields[2],
    name: fields[3],
    marginL: int(fields[4]),
    marginR: int(fields[5]),
    marginV: int(fields[6]),
    effect: fields[7],
    text: block.data.slice(at),
    startMs: block.startMs,
    durationMs: block.durationMs,
  };
}

/** Le ReadOrder d'un bloc, sa clé : c'est par lui que libass reconnaît un bloc déjà reçu. */
const readOrderOf = (data: string): string => data.slice(0, Math.max(0, data.indexOf(",")));

/**
 * Les blocs ASS gardés d'une lecture, toutes pistes confondues : une relecture (saut en arrière, reprise) redonne les
 * mêmes, gardés une fois ; au-delà des plafonds, seuls restent ceux qui entourent la tête de lecture.
 */
export class StyledStore {
  /** Ce que la lecture prête au magasin pour faire un `StyledSubtitleFeed` ; voir `RemuxPlayback.styledSubtitles`. */
  feed(track: number, codecId: string, header: string, presentationDelay: () => number, fonts: (limits?: Partial<AttachedFontLimits>, signal?: AbortSignal) => Promise<AttachedFont[]>): StyledSubtitleFeed {
    return {
      track,
      format: codecId === "S_TEXT/SSA" ? "ssa" : "ass",
      header,
      blocks: () => this.blocks(track),
      listen: (push) => this.listen(track, push),
      fonts,
      get presentationDelay() {
        return presentationDelay();
      },
    };
  }

  private readonly held = new Map<string, StyledBlock>();
  private chars = 0;
  private readonly listeners = new Map<number, Set<(blocks: StyledBlock[]) => void>>();

  /** `nowMs` : la tête de lecture sur l'horloge du fichier, pour recentrer quand les plafonds sont atteints. */
  add(blocks: readonly StyledBlock[], nowMs: number): void {
    const fresh = new Map<number, StyledBlock[]>();
    for (const block of blocks) {
      const key = `${block.track}:${block.startMs}:${readOrderOf(block.data)}`;
      if (this.held.has(key)) continue;
      this.held.set(key, block);
      this.chars += block.data.length;
      let list = fresh.get(block.track);
      if (!list) fresh.set(block.track, (list = []));
      list.push(block);
    }
    if (this.held.size > MAX_HELD_BLOCKS || this.chars > MAX_HELD_CHARS) this.recenter(nowMs);
    for (const [track, list] of fresh) for (const push of this.listeners.get(track) ?? []) push(list);
  }

  blocks(track: number): StyledBlock[] {
    return [...this.held.values()].filter((block) => block.track === track).sort((a, b) => a.startMs - b.startMs);
  }

  listen(track: number, push: (blocks: StyledBlock[]) => void): () => void {
    let set = this.listeners.get(track);
    if (!set) this.listeners.set(track, (set = new Set()));
    set.add(push);
    return () => set.delete(push);
  }

  clear(): void {
    this.held.clear();
    this.listeners.clear();
    this.chars = 0;
  }

  private recenter(nowMs: number): void {
    for (const [key, block] of this.held) {
      const end = block.startMs + (block.durationMs ?? 0);
      if (end >= nowMs - HISTORY_MS && block.startMs <= nowMs + FUTURE_MS) continue;
      this.held.delete(key);
      this.chars -= block.data.length;
    }
    // La fenêtre elle-même déborde (un karaoké de milliers de syllabes par minute) : les plus anciens reçus partent.
    for (const [key, block] of this.held) {
      if (this.held.size <= MAX_HELD_BLOCKS && this.chars <= MAX_HELD_CHARS) break;
      this.held.delete(key);
      this.chars -= block.data.length;
    }
  }
}
