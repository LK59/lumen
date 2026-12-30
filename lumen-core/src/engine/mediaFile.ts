// Un fichier, quel que soit son conteneur : la seule porte d'entrée du lecteur.
//
// Tout le lecteur parle Matroska — `MatroskaFile`, `MatroskaTrack`, les identifiants de codec
// `V_MPEGH/ISO/HEVC`, `A_EAC3`… —, et c'est voulu : un MP4 est décrit dans cette même forme
// (mp4Demux.ts), si bien que le choix du chemin, les pistes, le transcodage, les sous-titres et
// les sauts ne font qu'une chose, pour les deux. Ce qui diffère tient ici : qui lit l'en-tête, et
// qui sort les échantillons.
//
// Chaque appelant passe par ces deux fonctions plutôt que par `parseMatroska` et `SampleReader` :
// un seul endroit décide du conteneur, et aucun ne peut l'oublier — c'est ainsi que le MP4 avait
// fini lu par un chemin à part, qui ne savait rien des pistes ni des sous-titres.

import { isFileReplaced, isNetworkFailure, isReadAbandoned, type ByteSource } from "./byteSource";
import { forgetMatroskaHeader, parseMatroska, type MatroskaFile, type MediaSample } from "./matroska";
import { forgetMp4Header, isIsoBaseMedia, Mp4SampleReader, parseMp4 } from "./mp4Demux";
import { SampleReader, type SampleReaderOptions } from "./sampleReader";
import { hevcParameterSets, hevcRecordHasParameterSets, hevcRecordWithParameterSets, nalLengthSize } from "./codecConfig";
import { isVp9Record, parseVp9KeyFrame, vp9CodecString, vp9Record, type Vp9KeyFrame } from "./vp9Config";
import { trace } from "./trace";

/** Ce que tout lecteur d'échantillons offre, quel que soit le conteneur. */
export interface MediaSampleReader {
  next(): Promise<MediaSample | null>;
  /** Repart d'une position donnée par l'index (`clusterOffsetForTime`) ou du début du fichier. */
  seekTo(offset: number): void;
  readonly exhausted: boolean;
}

/**
 * Lit l'en-tête d'un fichier, Matroska ou MP4 — reconnu à ses octets, jamais à son nom.
 *
 * @param key nomme le fichier pour que le rouvrir ne relise rien (voir `parseMatroska`).
 */
export async function openMediaFile(source: ByteSource, key?: string): Promise<MatroskaFile> {
  const known = key === undefined ? undefined : containers.get(key);
  const mp4 = known !== undefined ? known === "mp4" : isIsoBaseMedia(await source.read(0, 12));
  if (key !== undefined) {
    containers.delete(key);
    containers.set(key, mp4 ? "mp4" : "matroska");
    while (containers.size > REMEMBERED_CONTAINERS) containers.delete(containers.keys().next().value!);
  }
  const file = mp4 ? await parseMp4(source, key) : await parseMatroska(source, key);
  await completeParameterSets(source, file);
  await completeVp9Config(source, file);
  return file;
}

/**
 * Le nom sous lequel l'en-tête d'un fichier est gardé : son adresse, et sa version quand on la connaît.
 *
 * L'adresse seule ne nomme pas un fichier. Remplacé au même chemin par son gestionnaire (mise à
 * niveau, réencodage), il garde son itemId et son mediaSourceId, donc la même adresse : la
 * réouverture dans la même page recevait l'en-tête de l'ancien dès qu'il tenait dans la taille du
 * nouveau, et démultiplexait le film avec l'index et les pistes d'un autre (audit B3). La version
 * est l'ETag de la MediaSource Jellyfin (`DirectPlayInfo.fileVersion`), celle qui valide déjà les
 * morceaux gardés sur l'appareil. Sans elle, l'adresse seule, comme avant — et `forgetMediaHeader`
 * quand le serveur annonce une autre taille.
 *
 * Tout ce qui garde un en-tête pour l'ouverture passe par ici — l'ouverture elle-même, et la
 * préparation de l'épisode suivant, qui ne servirait à rien sous un autre nom.
 */
export function mediaHeaderKey(streamUrl: string, fileVersion?: string | null): string {
  return fileVersion ? `${streamUrl}#${fileVersion}` : streamUrl;
}

/** Oublie l'en-tête et le conteneur gardés sous `key` — pour qui a des raisons de croire le fichier changé. */
export function forgetMediaHeader(key: string): void {
  containers.delete(key);
  forgetMatroskaHeader(key);
  forgetMp4Header(key);
}

/** Combien d'échantillons lire au plus pour trouver la première image clé vidéo. */
const PARAMETER_SET_SEARCH = 400;

/**
 * Remplit un `hvcC` vide avec les jeux de paramètres de la première image clé.
 *
 * Voir `hevcRecordHasParameterSets` : un fichier peut ne porter ses VPS/SPS/PPS que dans le flux,
 * et Safari ne démarre alors jamais — sans erreur, sans image. Fait ici, une fois, pour que tout
 * ce qui lit la piste — le remultiplexeur, la chaîne de codec — voie le même en-tête.
 * Écrit dans la description de la piste, qui est gardée en mémoire avec l'en-tête du fichier : une
 * réouverture ne relit rien. Rien ne change pour un fichier dont l'en-tête est complet, c'est-à-dire
 * presque tous : la vérification ne lit pas un octet de plus.
 */
async function completeParameterSets(source: ByteSource, file: MatroskaFile): Promise<void> {
  for (const track of file.tracks) {
    if (track.type !== "video" || track.codecId !== "V_MPEGH/ISO/HEVC" || !track.codecPrivate) continue;
    if (track.codecPrivate.length < 23 || hevcRecordHasParameterSets(track.codecPrivate)) continue;
    try {
      const lengthSize = nalLengthSize(track.codecId, track.codecPrivate);
      const reader = createSampleReader(source, file, file.firstClusterOffset ?? file.segmentDataStart);
      let found = false;
      for (let n = 0; n < PARAMETER_SET_SEARCH && !found; n++) {
        const sample = await reader.next();
        if (!sample) break;
        if (sample.trackNumber !== track.number) continue;
        const units = hevcParameterSets(sample.data, lengthSize);
        if (!units) continue;
        track.codecPrivate = hevcRecordWithParameterSets(track.codecPrivate, units);
        trace(`en-tête HEVC sans jeux de paramètres : complété depuis la première image clé (${units.length} unités)`);
        found = true;
      }
      // Écrit dans les deux cas d'échec : sans cela, un fichier retombé dans « pas d'image » ne
      // disait nulle part pourquoi.
      if (!found) trace(`en-tête HEVC sans jeux de paramètres : aucun trouvé dans les ${PARAMETER_SET_SEARCH} premiers échantillons`);
    } catch (error) {
      // Laissé tel quel : le fichier se comportera comme avant, et non pire.
      trace(`en-tête HEVC sans jeux de paramètres : lecture impossible (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** Combien d'images regarder pour la cadence d'un VP9 dont le conteneur ne la dit pas. */
const CADENCE_PICTURES = 12;

/**
 * Donne à une piste VP9 la description qu'un MP4 exige, lue dans sa première image clé — voir
 * vp9Config.ts. Au même endroit que le `hvcC` vide, et pour la même raison : tout ce qui lit la piste
 * ensuite, sans attendre, voit le même en-tête (`plannedMimeTypes` est synchrone). Rien n'est lu pour
 * un autre codec, ni pour un MP4 dont le `vpcC` est complet.
 */
async function completeVp9Config(source: ByteSource, file: MatroskaFile): Promise<void> {
  for (const track of file.tracks) {
    if (track.type !== "video" || track.codecId !== "V_VP9" || isVp9Record(track.codecPrivate)) continue;
    try {
      const reader = createSampleReader(source, file, file.firstClusterOffset ?? file.segmentDataStart);
      let key: Vp9KeyFrame | null = null;
      const times: number[] = [];
      for (let n = 0; n < PARAMETER_SET_SEARCH; n++) {
        const sample = await reader.next();
        if (!sample) break;
        if (sample.trackNumber !== track.number) continue;
        key ??= parseVp9KeyFrame(sample.data);
        if (key) times.push(sample.timestampUs);
        if (key && (track.defaultDurationNs || times.length >= CADENCE_PICTURES)) break;
      }
      const span = times.length > 1 ? times[times.length - 1] - times[0] : 0;
      const cadence = track.defaultDurationNs ? 1e9 / track.defaultDurationNs : span > 0 ? ((times.length - 1) * 1e6) / span : 24;
      const record = key && vp9Record(key, cadence, track.video?.colour, track.codecPrivate);
      if (record) track.codecPrivate = record;
      trace(record ? `VP9 : ${vp9CodecString(record)}, lu dans la première image clé` : `VP9 : ${key ? "aucun niveau pour cette taille" : "aucune image clé lisible"}`);
    } catch (error) {
      // Le réseau ne dit rien du fichier : tu ici, il deviendrait « vidéo non remultiplexable ».
      if (isNetworkFailure(error) || isReadAbandoned(error) || isFileReplaced(error)) throw error;
      trace(`VP9 : première image clé illisible (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/**
 * Le conteneur de chaque fichier déjà ouvert, retenu comme son en-tête l'est.
 *
 * Reconnaître un MP4 lit les douze premiers octets du fichier — ce qu'on fait depuis que le MP4
 * passe par le même traitement que le Matroska. Après un saut loin dans le film, ces octets ne
 * sont plus dans le cache : un changement de piste, qui rouvre le fichier, repayait alors un
 * aller-retour réseau pour une réponse déjà connue — 0,4 à 0,7 s sur un réseau lent, alors que
 * l'en-tête, lui, était en mémoire (22/09/2026, les trois changements lents de la journée).
 */
const containers = new Map<string, "mp4" | "matroska">();
const REMEMBERED_CONTAINERS = 16;

/**
 * Le lecteur d'échantillons qui va avec ce fichier, parti de `startOffset`. Un MP4 fragmenté apporte
 * le sien (`Mp4Index.fragments`), chargé seulement quand un tel fichier s'ouvre.
 *
 * `options` ne concerne que le Matroska (`SampleReaderOptions`, la zone illisible, §93) : un MP4
 * est lu par son index d'échantillons, sans en-tête à analyser en chemin — des octets abîmés dans
 * son `mdat` n'y ont pas d'équivalent détectable.
 */
export function createSampleReader(source: ByteSource, file: MatroskaFile, startOffset: number, options?: SampleReaderOptions): MediaSampleReader {
  if (file.mp4) return file.mp4.fragments?.(source, startOffset) ?? new Mp4SampleReader(source, file, startOffset);
  const reader = new SampleReader(source, file, startOffset, options);
  const listener = options?.unreadable === "throw" ? imageListeners.get(source) : undefined;
  if (listener) {
    const next = reader.next.bind(reader);
    reader.next = async () => {
      const sample = await next();
      if (sample && listener.tracks.has(sample.trackNumber)) listener.push(sample);
      return sample;
    };
  }
  return reader;
}

/**
 * Tend au passage les blocs des sous-titres en images de ce fichier : la lecture du film les a déjà sous les yeux, rien n'est lu de
 * plus. Seul le lecteur principal est écouté, celui qui demande `unreadable: "throw"` ; les autres ne lisent qu'un bout de fichier,
 * pour le son. Sans appel ici, les lecteurs sont ceux d'avant.
 */
export function listenToImageBlocks(source: ByteSource, tracks: ReadonlySet<number>, push: (sample: MediaSample) => void): void {
  imageListeners.set(source, { tracks, push });
}
const imageListeners = new WeakMap<ByteSource, { tracks: ReadonlySet<number>; push: (sample: MediaSample) => void }>();
