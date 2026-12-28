// La position que jellyfin-web lit et déplace : son compte rendu de lecture, sa barre et ses sauts relatifs partent tous d'elle.

/** Ce que le pont demande au moteur pour cela. */
export interface EngineClock {
  readonly position: number;
  readonly lost: boolean;
  readonly seekPending: boolean;
  seek(seconds: number): Promise<void>;
}

/** Ce que le pont en retient. */
export interface FollowedClock {
  /** La cible d'un saut pas encore arrivé. */
  seekTarget: number | null;
  /** La dernière position jouée. */
  lastPosition: number;
}

/**
 * Où en est le film, en secondes. Jamais l'horloge de l'élément : elle lit 0 pendant que le moteur change sa source, et
 * jellyfin-web enregistrait alors le début du film, ou sautait de dix secondes à partir de lui.
 */
export function positionOf(followed: FollowedClock, playback: EngineClock): number {
  // Le moteur dit quand le saut est fini : il peut avoir posé la tête ailleurs que sur la cible.
  if (followed.seekTarget !== null && !playback.seekPending) followed.seekTarget = null;
  // Une source perdue a pu remettre l'horloge de l'élément à zéro : jellyfin-web, à qui la main
  // est rendue, reprendrait alors au début (constaté au banc : 602 s au lieu de 619 s).
  const position = playback.lost && playback.position === 0 ? followed.lastPosition : playback.position;
  return followed.seekTarget ?? position;
}

/**
 * Où rouvrir le film : la cible d'un saut encore en chargement compte. Une piste changée pendant ce temps rouvrait à
 * l'endroit quitté (chasse aux défauts de Laterna, 24/12/2026).
 */
export function reopenAt(followed: FollowedClock, playback: EngineClock): number {
  const at = positionOf(followed, playback);
  return at > 0 || followed.seekTarget !== null ? at : followed.lastPosition;
}

/** La marge gardée avant la fin d'une zone chargée : y poser la tête la laisserait aussitôt à sec. */
const LOADED_MARGIN_S = 1;

/** L'élément a-t-il déjà cette position en mémoire, avec de quoi jouer derrière ? */
function loadedAt(element: HTMLVideoElement, seconds: number): boolean {
  const spans = element.buffered;
  for (let i = 0; i < spans.length; i += 1) {
    if (seconds >= spans.start(i) && seconds <= spans.end(i) - LOADED_MARGIN_S) return true;
  }
  return false;
}

/**
 * Un saut. Une cible déjà chargée : poser la tête suffit, et le moteur sert ce geste sans rien relire
 * (`onSeeking`, chemin « mémoire » — c'est par là que passent les commandes de Laterna). Son
 * `seek()`, lui, vide les tampons et recharge, même pour dix secondes déjà là. Seulement hors
 * d'un saut en cours : celui-ci va vider les tampons, et le dernier geste doit l'emporter.
 */
export function moveTo(followed: FollowedClock, playback: EngineClock, element: HTMLVideoElement | null, seconds: number): void {
  if (element && !playback.seekPending && !element.seeking && loadedAt(element, seconds)) {
    followed.seekTarget = null;
    element.currentTime = seconds;
    return;
  }
  followed.seekTarget = seconds;
  void playback.seek(seconds);
}
