// Ce qu'un fichier venu d'ailleurs peut faire lire et garder d'un tenant au lecteur, échantillon par
// échantillon (audit de sécurité du 10/12/2026, proposition P8 — suite de F77).
//
// La taille d'un échantillon vient du fichier : le `stsz` d'un MP4, l'en-tête d'un bloc Matroska. Les
// deux lecteurs la croyaient sur parole — `Mp4SampleReader.next` lisait `sizes[i]` octets d'un coup,
// `SampleReader` lisait chaque bloc entier et gardait toute la grappe en file d'attente —, si bien
// qu'un fichier forgé (un fichier venu d'ailleurs entre dans une bibliothèque sans que personne ne l'ouvre) pouvait
// faire télécharger et garder des gigaoctets à l'onglet de quiconque le lançait : assez pour qu'iOS
// tue la page, ou qu'un ordinateur se mette à échanger. Les bornes de l'en-tête (`MAX_MOOV_BYTES`,
// `MAX_SAMPLES` — mp4Demux.ts ; `MAX_HELD_WHOLE`, `MAX_METADATA_PAYLOAD` — matroska.ts) ne disaient
// rien de la lecture elle-même.
//
// Au-delà, le fichier n'est pas lu par ce lecteur : un refus nommé, qui suit le chemin de tous les
// autres — à l'ouverture pour un MP4 (`Mp4Refusal`, tout est connu d'avance), en cours de lecture
// pour un Matroska (une zone illisible pour le lecteur principal, `OversizedSample` ailleurs). Le
// lecteur serveur prend la suite. Mesures sur la bibliothèque, valeurs et méthode : voir les
// constantes.
import { withCode } from "./errorCode";

/**
 * Le plus gros échantillon lu d'un tenant — une image, un bloc de son (avec son laçage), un
 * sous-titre image.
 *
 * Mesuré le 11/12/2026 sur toute la bibliothèque, en lecture seule : MP4 (19 fichiers), 0,84 Mio au
 * plus ; Matroska (11 642 fichiers, films et séries), 1,6 Mio au plus — chaque écart de plus de
 * 16 Mio entre deux points d'index parcouru bloc par bloc (13 491 écarts), les autres bornant leurs
 * blocs à 16 Mio. Quarante fois le plus gros mesuré, la borne de `MAX_HELD_WHOLE` (matroska.ts) et
 * de `MAX_MOOV_BYTES` (mp4Demux.ts) ; une image 8K intra de haut débit y tient encore.
 */
export const MAX_SAMPLE_BYTES = 64 * 1024 * 1024;

/**
 * Le plus d'octets de blocs qu'une grappe Matroska peut faire garder.
 *
 * `SampleReader` lit une grappe entière avant d'en rendre le premier échantillon : borner chaque bloc
 * ne bornait pas ce qu'il garde, puisqu'une grappe de quatre gigaoctets faite de blocs sous la borne
 * aurait été gardée tout entière. Mesuré le même jour sur les mêmes 11 642 fichiers : tout écart
 * entre deux points d'index tient sous 64 Mio, sauf sept, dont les grappes parcourues font 5,3 Mio
 * au plus. Quatre fois la borne prouvée, soit quatre blocs à la borne au plus.
 */
export const MAX_CLUSTER_BYTES = 256 * 1024 * 1024;

const MIB = 1024 * 1024;

/** « 4096 Mio » : la forme des autres refus du démultiplexeur. */
function mebibytes(bytes: number): string {
  return `${Math.round(bytes / MIB)} Mio`;
}

/** Le refus d'un MP4 dont un échantillon dépasse la borne (levé en `Mp4Refusal` par mp4Demux.ts). */
export function oversizedMp4SampleMessage(bytes: number): string {
  return `MP4 : échantillon démesuré (${mebibytes(bytes)}) — refusé par ce lecteur.`;
}

/**
 * Un bloc ou une grappe Matroska au-delà des bornes, rencontré en lisant.
 *
 * Le lecteur principal du remultiplexeur lève une zone illisible à la place
 * là où le fichier dit qu'il reste du film (`SampleReader`) ; tout autre lecteur — transcodeurs
 * audio, `completeParameterSets`, la reprise, les répliques — reçoit celle-ci, et son chemin
 * d'erreur habituel.
 */
export class OversizedSample extends Error {
  constructor(
    /** L'octet où commencent les données du bloc refusé. */
    readonly byteOffset: number,
    /** Ce que le fichier annonçait : la taille du bloc, ou celle de la grappe une fois ce bloc ajouté. */
    readonly bytes: number,
    readonly what: "bloc" | "grappe"
  ) {
    super(
      what === "bloc"
        ? `Matroska : bloc démesuré (${mebibytes(bytes)} à l'octet ${Math.round(byteOffset)}) — refusé par ce lecteur.`
        : `Matroska : grappe démesurée (plus de ${mebibytes(MAX_CLUSTER_BYTES)} de blocs à l'octet ${Math.round(byteOffset)}) — refusée par ce lecteur.`
    );
    this.name = "OversizedSample";
    withCode("container-invalid", this);
  }
}
