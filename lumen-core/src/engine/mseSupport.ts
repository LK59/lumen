// What this browser will actually take, asked rather than assumed.
//
// Every answer here is a question put to the platform at runtime. None of it can be answered from
// a list: an iPhone takes AC-3 inside a MediaSource and Chrome takes none at all, Firefox plays
// AAC and cannot encode a byte of it, and a browser that accepts an API call is not the same as
// one that does something useful with it.
//
// There used to be one more probe here — will this browser let the audio buffer be swapped
// mid-playback? Safari said yes and then played silence, so the answer was measured and ignored.
// Removed on 2026-09-22 with the in-buffer track change it served: every track change now
// rebuilds the player.

import type { ErrorCode } from "./errorCode";
import type { RemuxPlan } from "./remuxer";

export type MediaSourceCtor = typeof MediaSource | typeof ManagedMediaSource;

export function sourceConstructor(): MediaSourceCtor | null {
  if (typeof window === "undefined") return null;
  // Preferred on iPhone: plain MediaSource is absent there, and the managed one lets the system
  // evict buffered media under pressure instead of the tab being killed.
  return window.ManagedMediaSource ?? (typeof MediaSource !== "undefined" ? MediaSource : null);
}

/**
 * Les tampons de ce navigateur changent-ils de codec en cours de route ? Sans `changeType`, passer à une version allégée fige l'image
 * puis perd la source (WebKit sous Linux, 28/12/2026). Le tampon demandé est celui qui servira : sur iPhone, `SourceBuffer` répond
 * non et `ManagedSourceBuffer` oui (labo du 27/12/2026). Ni l'un ni l'autre exposé : on ne sait pas, donc on n'interdit rien.
 */
export function buffersChangeType(): boolean {
  const globals = globalThis as { ManagedSourceBuffer?: { prototype: object }; SourceBuffer?: { prototype: object } };
  const known = [globals.ManagedSourceBuffer, globals.SourceBuffer].filter((buffer) => buffer !== undefined);
  return known.length === 0 || known.some((buffer) => "changeType" in buffer.prototype);
}

/** Whether the player will take this codec inside a MediaSource, which is not the same question
 * as whether it can decode the codec at all: Chrome plays AC-3 nowhere, Safari plays it in both. */
export function containerAccepts(mimeType: string): boolean {
  const Source = sourceConstructor();
  if (!Source) return false;
  try {
    return Source.isTypeSupported(mimeType);
  } catch {
    return false;
  }
}

/** Whether this browser can play what the remuxer would produce, checked before any work starts. */
export function playabilityOf(plan: RemuxPlan): { ok: true } | { ok: false; reason: string; code: ErrorCode } {
  const Source = sourceConstructor();
  if (!Source) return { ok: false, reason: "Ce navigateur ne propose pas MediaSource.", code: "media-source-missing" };
  if (!Source.isTypeSupported(plan.videoMimeType)) {
    return { ok: false, reason: `Vidéo non prise en charge par ce navigateur : ${plan.videoMimeType}`, code: "video-unsupported" };
  }
  if (plan.audioMimeType && !Source.isTypeSupported(plan.audioMimeType)) {
    return { ok: false, reason: `Audio non pris en charge par ce navigateur : ${plan.audioMimeType}`, code: "audio-unsupported" };
  }
  return { ok: true };
}

/** La famille d'un codec (`mp4a`, `ec-3`, `ac-3`, `flac`…) : ce qu'un tampon de WebKit ne peut pas changer en route. */
export function codecFamily(mimeType: string | null | undefined): string {
  return (/codecs="([a-z0-9-]+)/i.exec(mimeType ?? "")?.[1] ?? "").toLowerCase();
}
