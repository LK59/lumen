/**
 * Où et à quelle taille poser un sous-titre en images.
 *
 * Le cadre du disque est en 16:9, l'image d'un film souvent bien plus large : le texte est prévu dans la bande
 * noire du bas. Superposer le cadre à l'image le ferait donc sortir de l'écran sur un téléphone couché, où il
 * n'y a pas de bande. Chaque texte est découpé et posé sur la ligne de nos sous-titres (`subtitleRowStyle`).
 */

import type { SubtitleFrame, SubtitlePicture } from "./decode";

/**
 * La taille d'une ligne de sous-titre dans une zone, celle de Laterna : la plus petite de deux mesures, sur la hauteur et sur la
 * largeur, chacune avec une part fixe. Un petit écran a ainsi des lettres plus grandes en proportion, et un téléphone tenu debout ne
 * reçoit pas des lignes de quinze caractères. `size` est un facteur, plancher et plafond compris.
 */
export function subtitleFontPx(size: number, width: number, height: number): number {
  const byHeight = size * (6.45 + 0.028275 * height);
  const byWidth = size * (7.35 + 0.0171 * width);
  return Math.min(Math.round(48 * size), Math.max(8, Math.round(9.75 * size), Math.min(byHeight, byWidth)));
}

export type SubtitleEdge = "top" | "middle" | "bottom";

export interface SubtitleGroup {
  edge: SubtitleEdge;
  x: number;
  y: number;
  width: number;
  height: number;
  pictures: SubtitlePicture[];
}

/** La police des disques, en part de la hauteur du cadre : 57 px sur 1080 (mesurée sur sept films, de 42 à 60). */
const DISC_FONT = 0.053;
/** Ce qu'un sous-titre peut prendre de l'écran, au plus. */
const MAX_WIDTH = 0.92;
const MAX_HEIGHT = 0.42;

/** Les images d'un même bord ensemble : deux lignes envoyées en deux objets gardent leur disposition. */
export function groupPictures(frame: SubtitleFrame): SubtitleGroup[] {
  const groups: SubtitleGroup[] = [];
  for (const picture of frame.pictures) {
    const centre = (picture.y + picture.height / 2) / frame.height;
    const edge: SubtitleEdge = centre < 0.4 ? "top" : centre > 0.6 ? "bottom" : "middle";
    const group = groups.find((g) => g.edge === edge);
    if (!group) {
      groups.push({ edge, x: picture.x, y: picture.y, width: picture.width, height: picture.height, pictures: [picture] });
      continue;
    }
    const right = Math.max(group.x + group.width, picture.x + picture.width);
    const bottom = Math.max(group.y + group.height, picture.y + picture.height);
    group.x = Math.min(group.x, picture.x);
    group.y = Math.min(group.y, picture.y);
    group.width = right - group.x;
    group.height = bottom - group.y;
    group.pictures.push(picture);
  }
  return groups;
}

export interface Size {
  width: number;
  height: number;
}

/**
 * Les pixels d'un DVD ne sont pas carrés : 720 de large pour une image en 16:9 ou en 4:3. Sans cela le texte paraît tassé
 * d'un tiers. L'image du film dit laquelle des deux — un film plus large encore est en 16:9 sur le disque.
 */
function pixelAspect(frame: Size, shape: Size): number {
  if (frame.width > 720 || frame.height > 576) return 1;
  const aspect = shape === frame || shape.width / shape.height > 1.5 ? 16 / 9 : 4 / 3;
  return (aspect * frame.height) / frame.width;
}

export interface Placement extends Size {
  left: number;
  /** Au milieu seulement : ailleurs, la ligne de nos sous-titres décide. */
  top: number | null;
}

/**
 * `video` : les pixels de l'image, pour savoir la place qu'elle prend à l'écran. `size` : le réglage de taille.
 *
 * La taille est celle de nos lignes de texte, pas celle du disque. Le disque écrit pour un téléviseur : gardée telle
 * quelle, sa taille dépassait de moitié notre « Normale » sur un téléphone couché comme sur un ordinateur, et passer
 * d'une piste de texte à une piste en images faisait grossir les sous-titres (28/12/2026).
 */
export function placeGroup(group: SubtitleGroup, frame: Size, zone: Size, video: Size | null, size: number): Placement {
  const shape = video && video.width > 0 && video.height > 0 ? video : frame;
  const pixel = pixelAspect(frame, shape);
  if (pixel !== 1) {
    group = { ...group, x: group.x * pixel, width: group.width * pixel };
    frame = { width: frame.width * pixel, height: frame.height };
  }
  const fit = Math.min(zone.width / shape.width, zone.height / shape.height);
  // Le cadre du disque touche l'image par son côté le plus serré : elle en a été rognée, jamais agrandie.
  const natural = Math.max((shape.width * fit) / frame.width, (shape.height * fit) / frame.height);
  const asText = subtitleFontPx(size, zone.width, zone.height) / (DISC_FONT * frame.height);
  const scale = Math.min(asText, (zone.width * MAX_WIDTH) / group.width, (zone.height * MAX_HEIGHT) / group.height);
  const width = group.width * scale;
  const height = group.height * scale;
  const margin = (zone.width * (1 - MAX_WIDTH)) / 2;
  const centre = zone.width / 2 + (group.x + group.width / 2 - frame.width / 2) * natural;
  const left = Math.max(margin, Math.min(zone.width - margin - width, centre - width / 2));
  const middle = zone.height / 2 + (group.y + group.height / 2 - frame.height / 2) * natural - height / 2;
  return { width, height, left, top: group.edge === "middle" ? Math.max(0, Math.min(zone.height - height, middle)) : null };
}
