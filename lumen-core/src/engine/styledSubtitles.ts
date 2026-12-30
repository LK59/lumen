// Les sous-titres ASS/SSA tels que le fichier les écrit, pour un moteur qui dessine leur style (l'entrée
// `@lk59/lumen-core/ass`). Le chemin ordinaire n'en garde que le texte (`subtitleText`, subtitleMarkup.ts) ; celui-ci
// garde, à côté et sans rien y changer, chaque bloc entier : ReadOrder, Layer, Style, Name, marges, Effect, Text, et
// son instant et sa durée sur l'horloge du fichier — ce que ffmpeg passe à libass (`ass_process_chunk`), mot pour mot.
//
// Le contenu vient du fichier, donc d'ailleurs : un bloc, l'en-tête et l'ensemble gardé sont bornés.

import type { AttachedFont, AttachedFontLimits } from "./attachedFonts";

// Ce fichier reste dans `lumen-core.js` et n'y porte que des types et deux constantes : le magasin des blocs
// (styledStore.ts) et la lecture des polices (attachedFonts.ts) sont des morceaux chargés au premier bloc ASS ou à la
// première demande — un film sans piste ASS, ou un hôte qui n'en dessine pas le style, ne les télécharge pas.

/** Un bloc ASS/SSA d'une piste Matroska, sur l'horloge du fichier (sans le décalage de présentation). */
export interface StyledBlock {
  track: number;
  startMs: number;
  /** `null` : le fichier ne dit pas de durée (un bloc sans `BlockDuration` ni suivant connu). */
  durationMs: number | null;
  /** Le bloc tel quel : `ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text` (SSA : `Marked` à la place de `Layer`). */
  data: string;
}

/** Un bloc découpé en ses champs, pour qui ne le passe pas tel quel à libass. */
export interface StyledEvent {
  readOrder: number;
  /** `Layer` en ASS ; en SSA, le champ `Marked`, sans effet sur le rendu. */
  layer: number;
  style: string;
  name: string;
  marginL: number;
  marginR: number;
  marginV: number;
  effect: string;
  text: string;
  startMs: number;
  durationMs: number | null;
}

/** Ce qu'une lecture rend à un moteur de sous-titres stylés : `await RemuxPlayback.styledSubtitles(piste)`. */
export interface StyledSubtitleFeed {
  readonly track: number;
  readonly format: "ass" | "ssa";
  /** L'en-tête de la piste (`CodecPrivate`) : `[Script Info]`, styles, ligne `Format` des événements. */
  readonly header: string;
  /** Les blocs de cette piste déjà lus et encore gardés, par instant croissant. */
  blocks(): StyledBlock[];
  /** Prévenu des blocs de cette piste à mesure que le film est lu (une relecture les redonne : à dédoublonner par ReadOrder). */
  listen(push: (blocks: StyledBlock[]) => void): () => void;
  /** Les polices jointes au fichier, lues à cet appel seulement, dans les bornes (`DEFAULT_FONT_LIMITS`). */
  fonts(limits?: Partial<AttachedFontLimits>, signal?: AbortSignal): Promise<AttachedFont[]>;
  /** Le décalage de l'image sur l'horloge du fichier, en secondes : l'instant ASS est `video.currentTime - presentationDelay`. */
  readonly presentationDelay: number;
}

export const isStyledCodec = (codecId: string): boolean => codecId === "S_TEXT/ASS" || codecId === "S_TEXT/SSA";

/** Un bloc plus long n'est pas gardé : une réplique, même un panneau dessiné en `\p`, tient en quelques kilo-octets. */
export const MAX_STYLED_BLOCK_BYTES = 64 << 10;
/** Un en-tête plus long refuse la piste : des styles se comptent en kilo-octets ; au-delà, c'est une section `[Fonts]` encodée ou un fichier abîmé. */
export const MAX_STYLED_HEADER_BYTES = 4 << 20;
