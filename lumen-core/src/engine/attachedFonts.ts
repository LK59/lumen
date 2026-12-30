// Les polices jointes à un Matroska (`Attachments`), lues seulement quand un moteur de sous-titres ASS les demande.
//
// Elles ne servent qu'à dessiner une piste ASS avec son style — une option éteinte par défaut — et pèsent de quelques
// centaines de kilo-octets à vingt mégaoctets chacune (une police CJK) : rien n'en est lu à l'ouverture, seule la place
// de l'élément est relevée (`MatroskaFile.attachmentsAt`). Tout ce qui suit vient du fichier, donc d'ailleurs : le
// nombre de pièces, la taille de chacune et leur somme sont bornés avant la moindre lecture de contenu. Une pièce
// refusée (trop grosse, pas une police, illisible) est sautée : le moteur de rendu dessinera avec sa police de repli.

import type { ByteSource } from "./byteSource";
import type { forEachChild, readElementAt } from "./ebml";
import type { MatroskaFile } from "./matroska";

/**
 * Les lectures EBML, prêtées par l'appelant (`RemuxPlayback.styledSubtitles`) plutôt qu'importées : ce fichier est un
 * morceau chargé à la demande, et l'importer y aurait tiré `ebml.ts` dans un morceau partagé que `lumen-core.js` aurait
 * dû télécharger à chaque ouverture (mesuré à la construction, 30/12/2026).
 */
export interface EbmlReaders {
  forEachChild: typeof forEachChild;
  readElementAt: typeof readElementAt;
}

/** Les identifiants d'un `AttachedFile`, lus ici seulement (`Attachments` est dans matroskaIds.ts, relevé à l'ouverture). */
const ATTACHMENTS = 0x1941a469;
const ATTACHED_FILE = 0x61a7;
const FILE_NAME = 0x466e;
const FILE_MIME_TYPE = 0x4660;
const FILE_DATA = 0x465c;

export interface AttachedFont {
  /** Le nom du fichier joint, tel que le multiplexeur l'a écrit (souvent celui de la police). */
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface AttachedFontLimits {
  /** Pièces retenues, au plus. */
  maxFonts: number;
  /** Une police plus grosse que cela est sautée. */
  maxFontBytes: number;
  /** La somme des polices retenues ; la première qui la ferait dépasser est sautée, les suivantes plus petites restent possibles. */
  maxTotalBytes: number;
}

/**
 * Les bornes par défaut. Relevé sur des sorties d'animés courantes : une à quarante polices, de 30 Ko à 20 Mo (une police
 * japonaise complète), rarement plus de 60 Mo en tout. Chaque police est ensuite recopiée dans le tas du moteur de rendu :
 * ces octets comptent deux fois tant que la piste est affichée.
 */
export const DEFAULT_FONT_LIMITS: AttachedFontLimits = { maxFonts: 64, maxFontBytes: 24 << 20, maxTotalBytes: 80 << 20 };

/** Au-delà, un nom ou un type n'est pas lu : ce sont des chaînes de quelques dizaines d'octets. */
const MAX_NAME_BYTES = 1024;
/** Les pièces décrites, au plus, avant tout tri : un `Attachments` forgé de millions d'entrées vides ne fait pas tourner la boucle. */
const MAX_DESCRIBED = 1024;

/**
 * Ce qu'un multiplexeur écrit pour une police. mkvmerge : `application/x-truetype-font`, `application/vnd.ms-opentype` ;
 * ffmpeg et les outils récents : `font/ttf`, `font/otf`, `font/sfnt`, `application/font-sfnt`… Faute de type connu,
 * l'extension du nom décide (des fichiers joints en `application/octet-stream`).
 */
const FONT_TYPE = /^(font\/|application\/(x-truetype-font|x-font-ttf|x-font-otf|x-font-opentype|vnd\.ms-opentype|font-sfnt|x-font|font-woff))/i;
const FONT_NAME = /\.(ttf|otf|ttc|otc|woff2?)$/i;

export const isFontAttachment = (name: string, mimeType: string): boolean => FONT_TYPE.test(mimeType) || FONT_NAME.test(name);

interface Described {
  name: string;
  mimeType: string;
  offset: number;
  size: number;
}

/** Les pièces jointes, décrites sans lire leur contenu : nom, type, place et taille. */
export async function describeAttachments(source: ByteSource, file: MatroskaFile, { forEachChild, readElementAt }: EbmlReaders): Promise<Described[]> {
  if (file.attachmentsAt === undefined) return [];
  const element = await readElementAt(source, file.attachmentsAt);
  if (!element || element.id !== ATTACHMENTS || element.size === null) return [];
  const end = Math.min(element.offset + element.size, file.segmentEnd, source.size);
  const described: Described[] = [];
  const text = async (offset: number, size: number | null) => (size === null || size > MAX_NAME_BYTES ? "" : new TextDecoder().decode(await source.read(offset, size)));
  await forEachChild(source, element.offset, end, async (entry) => {
    if (described.length >= MAX_DESCRIBED) return "stop";
    if (entry.id !== ATTACHED_FILE || entry.size === null) return "continue";
    const piece: Described = { name: "", mimeType: "", offset: -1, size: 0 };
    await forEachChild(source, entry.offset, entry.offset + entry.size, async (field) => {
      if (field.id === FILE_NAME) piece.name = await text(field.offset, field.size);
      else if (field.id === FILE_MIME_TYPE) piece.mimeType = await text(field.offset, field.size);
      else if (field.id === FILE_DATA && field.size !== null) [piece.offset, piece.size] = [field.offset, field.size];
      return "continue";
    });
    if (piece.offset >= 0 && piece.offset + piece.size <= end) described.push(piece);
    return "continue";
  });
  return described;
}

/**
 * Les polices jointes au fichier, dans l'ordre du fichier et dans les bornes. Lues une à une, hors du cache de blocs
 * quand la source le permet (`readExactly`) : vingt mégaoctets de police ne chassent pas du cache les images qui jouent.
 * `signal` abandonné : la promesse rejette avec sa raison, rien de plus n'est lu.
 */
export async function readAttachedFonts(
  source: ByteSource & { readExactly?: (start: number, end: number) => Promise<Uint8Array> },
  file: MatroskaFile,
  ebml: EbmlReaders,
  limits: AttachedFontLimits = DEFAULT_FONT_LIMITS,
  signal?: AbortSignal
): Promise<AttachedFont[]> {
  const fonts: AttachedFont[] = [];
  let total = 0;
  for (const piece of await describeAttachments(source, file, ebml)) {
    signal?.throwIfAborted();
    if (fonts.length >= limits.maxFonts) break;
    if (!isFontAttachment(piece.name, piece.mimeType) || piece.size === 0 || piece.size > limits.maxFontBytes || total + piece.size > limits.maxTotalBytes) continue;
    const data = source.readExactly ? await source.readExactly(piece.offset, piece.offset + piece.size - 1) : (await source.read(piece.offset, piece.size)).slice();
    // Une lecture courte (fin de fichier, réponse tronquée) n'est pas une police : sautée, comme une pièce refusée.
    if (data.length !== piece.size) continue;
    total += piece.size;
    fonts.push({ name: piece.name, mimeType: piece.mimeType, data });
  }
  return fonts;
}
