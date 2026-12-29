// Ce qu'un MP4 doit dire d'une piste VP9, et que le conteneur ne dit presque jamais.
//
// Le VP9 porte tout en bande : un Matroska laisse le plus souvent son CodecPrivate vide, et quand il y
// en a un, ce n'est pas la boîte d'un MP4. Profil, profondeur, sous-échantillonnage et matrice se
// lisent dans l'en-tête non compressé d'une image clé ; le niveau, que le flux ne porte pas, se déduit
// de la taille et de la cadence. Le tout est rangé une fois dans la forme d'un `vpcC`
// (`completeVp9Config`, mediaFile.ts), dont la boîte et la chaîne de codec sont ensuite tirées toutes
// les deux : elles ne peuvent pas se contredire.

import type { TrackColour } from "./matroska";

export interface Vp9KeyFrame {
  profile: number;
  bitDepth: 8 | 10 | 12;
  /** Le code du `vpcC` : 1 = 4:2:0, 2 = 4:2:2, 3 = 4:4:4. */
  chroma: 1 | 2 | 3;
  /** Matrice au sens d'ISO/IEC 23091-2 ; 2 = non précisée. */
  matrix: number;
  fullRange: boolean;
  width: number;
  height: number;
}

/** `color_space` du flux → matrice ISO/IEC 23091-2 : inconnu, BT.601, BT.709, SMPTE 170M, SMPTE 240M, BT.2020, réservé, RGB. */
const MATRIX_OF_COLOR_SPACE = [2, 6, 1, 6, 7, 9, 2, 0] as const;

/**
 * La nature d'une image, lue à son premier octet : clé, ou non ; `null` si ce n'est pas du VP9 lisible.
 *
 * Une superframe (une image cachée et une visible dans le même bloc) commence par sa première image et
 * range son index à la fin : le même octet répond pour elle, et le bloc part entier, sans être ouvert.
 */
export function vp9IsKeyFrame(data: Uint8Array): boolean | null {
  if (data.length < 1 || data[0] >> 6 !== 2) return null;
  const profile = ((data[0] >> 5) & 1) | ((data[0] >> 3) & 2);
  // Le profil 3 a un bit réservé de plus avant `show_existing_frame` et `frame_type`.
  const at = profile === 3 ? 2 : 3;
  const showExisting = (data[0] >> at) & 1;
  return showExisting === 0 && ((data[0] >> (at - 1)) & 1) === 0;
}

/** L'en-tête non compressé d'une image clé (spécification VP9, 6.2), ou `null` si ce n'en est pas une. */
export function parseVp9KeyFrame(data: Uint8Array): Vp9KeyFrame | null {
  if (data.length < 10 || vp9IsKeyFrame(data) !== true) return null;
  let at = 0;
  const read = (count: number) => {
    let value = 0;
    for (; count > 0; count--, at++) value = value * 2 + (((data[at >> 3] ?? 0) >> (7 - (at & 7))) & 1);
    return value;
  };
  read(2); // frame_marker
  const low = read(1);
  const profile = read(1) * 2 + low;
  if (profile === 3 && read(1) !== 0) return null; // profil réservé
  read(4); // show_existing_frame, frame_type, show_frame, error_resilient_mode
  if (read(24) !== 0x498342) return null;

  const bitDepth = profile >= 2 ? (read(1) ? 12 : 10) : 8;
  const colorSpace = read(3);
  const subsampled = profile === 1 || profile === 3;
  let fullRange = true;
  let chroma: Vp9KeyFrame["chroma"] = 3;
  if (colorSpace !== 7) {
    fullRange = read(1) === 1;
    if (subsampled) {
      const [x, y] = [read(1), read(1)];
      read(1); // réservé
      // 4:4:0 : aucun code du `vpcC` ne le dit. 4:2:0 n'est pas permis dans ces profils.
      if (y) return null;
      chroma = x ? 2 : 3;
    } else {
      chroma = 1;
    }
  } else {
    // Du RGB n'existe qu'en profil 1 et 3.
    if (!subsampled) return null;
    read(1);
  }
  const width = read(16) + 1;
  const height = read(16) + 1;
  if (at > data.length * 8) return null;
  return { profile, bitDepth, chroma, matrix: MATRIX_OF_COLOR_SPACE[colorSpace], fullRange, width, height };
}

/** Niveau, échantillons de luminance par seconde, par image, et plus grand côté (VP9, annexe A). */
const LEVELS: readonly [level: number, rate: number, picture: number, side: number][] = [
  [10, 829_440, 36_864, 512],
  [11, 2_764_800, 73_728, 768],
  [20, 4_608_000, 122_880, 960],
  [21, 9_216_000, 245_760, 1344],
  [30, 20_736_000, 552_960, 2048],
  [31, 36_864_000, 983_040, 2752],
  [40, 83_558_400, 2_228_224, 4160],
  [41, 160_432_128, 2_228_224, 4160],
  [50, 311_951_360, 8_912_896, 8384],
  [51, 588_251_136, 8_912_896, 8384],
  [52, 1_176_502_272, 8_912_896, 8384],
  [60, 1_176_502_272, 35_651_584, 16_832],
  [61, 2_353_004_544, 35_651_584, 16_832],
  [62, 4_706_009_088, 35_651_584, 16_832],
];

const isLevel = (value: number) => LEVELS.some(([level]) => level === value);

/** Le plus petit niveau qui contient cette taille à cette cadence, ou `null` au-delà du dernier. */
export function vp9Level(width: number, height: number, framesPerSecond: number): number | null {
  const picture = width * height;
  const found = LEVELS.find(([, rate, size, side]) => picture * framesPerSecond <= rate && picture <= size && Math.max(width, height) <= side);
  return found ? found[0] : null;
}

/**
 * Le niveau que dit le CodecPrivate d'un Matroska, quand il y en a un : une suite de triplets
 * identifiant, longueur, valeur, où 2 est le niveau. Le multiplexeur a pu tenir compte du débit, que
 * nous ne mesurons pas : sa valeur passe avant la nôtre.
 */
function declaredLevel(codecPrivate: Uint8Array | null): number | null {
  if (!codecPrivate) return null;
  for (let at = 0; at + 2 < codecPrivate.length; at += 2 + codecPrivate[at + 1]) {
    if (codecPrivate[at] === 2 && codecPrivate[at + 1] === 1) return isLevel(codecPrivate[at + 2]) ? codecPrivate[at + 2] : null;
  }
  return null;
}

/** Le contenu d'un `vpcC` (version 1) pour cette piste, ou `null` si aucun niveau ne la contient. */
export function vp9Record(key: Vp9KeyFrame, framesPerSecond: number, colour: TrackColour | undefined, codecPrivate: Uint8Array | null): Uint8Array | null {
  const level = declaredLevel(codecPrivate) ?? vp9Level(key.width, key.height, framesPerSecond);
  if (level === null) return null;
  // Le conteneur d'abord : c'est de lui que vient `colr`, écrite à côté. Le flux ne connaît que la
  // matrice et la plage. Une valeur que personne ne dit reste « non précisée ».
  const code = (value: number | undefined, fallback: number) => (value !== undefined && value !== 2 && value <= 255 ? value : fallback);
  const range = colour?.range === 1 ? 0 : colour?.range === 2 ? 1 : Number(key.fullRange);
  return new Uint8Array([
    1, 0, 0, 0, // version, drapeaux
    key.profile,
    level,
    (key.bitDepth << 4) | (key.chroma << 1) | range,
    code(colour?.primaries, 2),
    code(colour?.transferCharacteristics, 2),
    code(colour?.matrixCoefficients, key.matrix),
    0, 0, // aucune donnée d'initialisation : le VP9 n'en a pas
  ]);
}

/**
 * Si ces octets sont un `vpcC` dont on peut tirer une chaîne de codec : le nôtre, ou celui d'un MP4.
 * Un niveau à zéro (« inconnu », ce qu'écrivent certains multiplexeurs) n'en est pas un, ni le
 * CodecPrivate d'un Matroska, dont le deuxième octet est une longueur et n'est jamais nul.
 */
export function isVp9Record(record: Uint8Array | null): record is Uint8Array {
  return record !== null && record.length >= 12 && record[0] === 1 && !record[1] && !record[2] && !record[3] && record[4] <= 3 && isLevel(record[5]);
}

/**
 * `vp09.PP.LL.DD`, et la suite — sous-échantillonnage, primaires, transfert, matrice, plage — quand elle
 * est connue. La forme courte veut dire 4:2:0, BT.709, plage limitée : assez pour un film ordinaire,
 * faux pour du HDR. Une description incomplète garde la forme courte plutôt que d'annoncer des « non
 * précisé » ; le `vpcC`, lui, les porte.
 */
export function vp9CodecString(record: Uint8Array): string | null {
  if (!isVp9Record(record)) return null;
  const [, , , , profile, level, packed, primaries, transfer, matrix] = record;
  const chroma = (packed >> 1) & 7;
  const range = packed & 1;
  const two = (value: number) => String(value).padStart(2, "0");
  const short = `vp09.${two(profile)}.${two(level)}.${two(packed >> 4)}`;
  const described = primaries !== 2 && transfer !== 2 && matrix !== 2;
  const usual = chroma <= 1 && range === 0 && primaries === 1 && transfer === 1 && matrix === 1;
  if (usual || (!described && chroma <= 1)) return short;
  return `${short}.${[chroma, primaries, transfer, matrix, range].map(two).join(".")}`;
}
