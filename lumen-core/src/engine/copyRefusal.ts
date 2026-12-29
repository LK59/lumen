/**
 * Une piste son copiée telle quelle parce que le navigateur dit la prendre, et qu'il refuse pour de vrai.
 *
 * `isTypeSupported` ment parfois : Chromium dit oui à l'AAC et refuse un PCE (DECISIONS.md §62), et rien ne garantit mieux un AC-3,
 * un E-AC-3 ou un FLAC. Le refus tombe avant la première image. L'hôte demande alors `takeCopyRefusal` : vrai une seule fois, le refus
 * est gardé pour cette piste-là et ce build, et la réouverture la décode ici. Un seul mécanisme pour tous les codecs ; ce que chacun a
 * de propre (sa clé, ce qui l'accuse) vient avec la copie annoncée. `aacPceProbe.ts` y inscrit le PCE.
 */
import { hostBuild } from "../host";

/** Une copie en cours d'essai, de l'ouverture du pipeline à sa première image. */
export interface CopyOnTrial {
  /** Ce que le refus condamne ; `null` : rien à retenir. */
  key: string | null;
  /** La panne désigne-t-elle cette copie ? */
  blames: (message: string | undefined) => boolean;
  refused?: () => void;
  worked?: () => void;
}

/** Le nom date du seul PCE : le changer oublierait les refus déjà constatés. */
const REFUSALS_KEY = "lumen-aac-pce-refus:v1";

let onTrial: CopyOnTrial | null = null;
/** Le navigateur a refusé le tampon audio, ou ce qu'on y mettait — voir `noteAudioRefused`. */
let audioRefused = false;

export function noteCopy(copy: CopyOnTrial): void {
  onTrial = copy;
  audioRefused = false;
}

/** Un nouveau pipeline s'ouvre : l'état de la copie précédente ne le concerne plus. */
export function forgetCopy(): void {
  onTrial = null;
  audioRefused = false;
}

/**
 * Le tampon audio vient d'être refusé, à sa création ou à un envoi. Dit par `MseSource`, qui sait de quel
 * tampon il s'agit : la phrase de l'erreur ne le nomme pas, et ne change pas.
 */
export function noteAudioRefused(): void {
  audioRefused = true;
}

/**
 * Le navigateur vient-il de refuser, avant la première image, une piste copiée telle quelle ? Vrai une seule fois : rouvrir au même
 * endroit la décodera. `message`, la panne — une panne d'image ou de réseau n'accuse pas le son.
 */
export function takeCopyRefusal(message?: string): boolean {
  const copy = onTrial;
  const blamed = copy?.blames(message) ?? false;
  forgetCopy();
  if (!copy || !blamed) return false;
  if (copy.key) rememberRefusal(copy.key);
  copy.refused?.();
  return true;
}

/** La première image est là : la copie marche. */
export function noteCopyWorked(): void {
  const copy = onTrial;
  forgetCopy();
  copy?.worked?.();
}

// --- les refus retenus ----------------------------------------------------------------------------

/**
 * Les refus de cette page, en mémoire : lus avant le stockage, et seuls à compter quand il refuse
 * d'écrire (navigation privée, quota) — sans eux, la reconstruction recopiait la forme qu'on venait
 * de voir refusée (chasse du 11/10/2026, B1).
 */
const refusedHere = new Set<string>();
/** Ceux des pages précédentes, lus une fois : la question est posée à chaque classement de pistes. */
let stored: string[] | null = null;

function readRefusals(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(REFUSALS_KEY);
    if (!raw) return [];
    const kept = JSON.parse(raw) as { build?: string; shapes?: unknown };
    // Un refus vaut pour ce build : une mise à jour du lecteur (ou du navigateur) peut le lever.
    if (kept.build !== hostBuild() || !Array.isArray(kept.shapes)) return [];
    return kept.shapes.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

export function copyRefused(key: string): boolean {
  return refusedHere.has(key) || (stored ??= readRefusals()).includes(key);
}

function rememberRefusal(key: string): void {
  refusedHere.add(key);
  try {
    const shapes = readRefusals();
    if (!shapes.includes(key)) shapes.push(key);
    localStorage.setItem(REFUSALS_KEY, JSON.stringify({ build: hostBuild(), shapes: shapes.slice(-32) }));
  } catch {
    // Stockage refusé : la copie sera retentée, puis décodée à nouveau — rien de pire qu'avant.
  }
}

// --- AC-3, E-AC-3, FLAC ----------------------------------------------------------------------------

/** Les codecs copiés que la chaîne sait décoder. L'AAC ordinaire et l'Opus n'en sont pas : rien ici ne les décode à la place. */
const CODEC_COPIES = new Set(["A_AC3", "A_EAC3", "A_FLAC"]);
type CopiedTrack = { codecId: string; audio?: { channels: number; sampleRate: number } };
const codecKey = (track: CopiedTrack) => `${track.codecId}/${track.audio?.channels ?? 0}/${track.audio?.sampleRate ?? 0}`;

/** Cette piste, que le navigateur dit prendre, a-t-elle déjà été refusée ici (même codec, canaux, fréquence, même build) ? */
export function codecCopyRefused(track: CopiedTrack): boolean {
  return CODEC_COPIES.has(track.codecId) && copyRefused(codecKey(track));
}

/** Le pipeline qui s'ouvre copie cette piste. Sans effet pour un codec que rien ne décoderait à la place. */
export function noteCodecCopy(track: CopiedTrack): void {
  if (CODEC_COPIES.has(track.codecId)) noteCopy({ key: codecKey(track), blames: blamesAudio });
}

/**
 * La panne désigne-t-elle le son ? Le tampon audio refusé, ou le message que l'élément cite « … » quand il
 * nomme le décodeur audio (Chrome, Firefox). Le « Media failed to decode » de Safari ne nomme personne :
 * rien n'est alors reproché au son, et un message qui parle de vidéo l'innocente toujours.
 */
function blamesAudio(message: string | undefined): boolean {
  const said = /élément code \d+ « ([^»]*)/.exec(message ?? "")?.[1] ?? "";
  if (/video/i.test(said)) return false;
  return audioRefused || /audio/i.test(said);
}

export const __testing = {
  reset: () => {
    forgetCopy();
    refusedHere.clear();
    stored = null;
  },
  REFUSALS_KEY,
};
