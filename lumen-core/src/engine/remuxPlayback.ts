// The remux path, assembled: file in, a playing <video> element out.
//
// Track lists, subtitle selection and lookup live here, next to the element they drive. A change
// of audio track rebuilds the player (see `requestAudioTrack`). This was once shaped like the
// public surface of a second player — a WebCodecs engine painting a canvas — so the component
// could branch once between the two; that engine was removed on 2026-09-24 (docs/lecteur-canvas.md).

import { errorCode, withCode, type ErrorCode } from "./errorCode";
import { probeDecodingInfo } from "./decodingInfo";
import type { DialogueMode } from "./dialogueEnhance";
import { takeLumenFacts } from "./lumenFacts";
import { displayIsHdr, hdrLightCap } from "./hdrDisplay";
import { NO_INDEX_REACH_SECONDS, reachable } from "./seekArrival";
import { playerWarning, type PlayerWarning } from "./playerWarning";
import { HttpByteSource, isNetworkFailure, isReadAbandoned, readZones, type ByteSource, type DiskChunks, type HeldBytes } from "./byteSource";
import { fromMatroskaTrack, type PlayerTrack } from "./playerTrack";
import { cueTimeAtOrBefore, keptRangeAt, type MatroskaFile, type MatroskaTrack } from "./matroska";
import { forgetMediaHeader, listenToImageBlocks, mediaHeaderKey, openMediaFile } from "./mediaFile";
import { MseSource, type RecoveryFacts, type UnreadableZoneEvent } from "./mseSource";
import { buffersChangeType, codecFamily } from "./mseSupport";
import { isWebKit } from "../support/webkitEngine";
import { choosePlaybackPath, NATIVE_PATH, type ChosenPath } from "./pathSelector";
import type { AudioLeadGap } from "./audioLeadGap";
import type { SeekServed } from "./mseTypes";
import { Remuxer, playableAudio, plannedMimeTypes, deliveredAudio, primeAudioDelivery, audioDelivery, dialogueCanShape, type RemuxPlan, type TrackedCue } from "./remuxer";
import { chooseAudioTrack, isAudioDescription, isCommentary, type TrackPreferences } from "../support/trackPreferences";
import { trace, traceReset } from "./trace";
import { diagMedia } from "./playbackDiagnosis";
import { DualReader } from "./dualReader";
import type { LightSession } from "./lightSession";
import type { JoinReport } from "./mseJoin";
import type { SoundNow } from "./fluidSwitch";
import { isImageSubtitleCodec, simultaneousText } from "./subtitleMarkup";
import type { ImageSubtitles } from "./imageSubtitles";
import { ThriftySource } from "./thriftySource";
import { forEachChild, readElementAt } from "./ebml";
import { isStyledCodec, MAX_STYLED_HEADER_BYTES, type StyledBlock, type StyledSubtitleFeed } from "./styledSubtitles";
import type { StyledStore } from "./styledStore";

/** L'attente maximale des octets gardés sur l'appareil, à l'ouverture — voir `RemuxPlaybackOptions.disk`. */
const DISK_WAIT_MS = 150;

/** Cues more than this far behind the playhead are dropped: a three-hour film is a lot of lines. */
const CUE_HISTORY_SECONDS = 60;
/** Blocs ASS gardés avant que le magasin soit demandé, et leur poids en caractères : les plafonds du magasin (styledStore.ts). */
const MAX_EARLY_STYLED = 20_000;
const MAX_EARLY_STYLED_CHARS = 8 << 20;

/**
 * And this far ahead of it.
 *
 * Keeping only a window behind is not enough once seeking is involved: jump backwards and every
 * line gathered further along the film is still "ahead", so nothing is ever dropped and the list
 * grows with each seek. A window on both sides bounds it whatever the viewer does.
 */
const CUE_FUTURE_SECONDS = 120;

export interface RemuxPlaybackOptions {
  streamUrl: string;
  /**
   * La taille du fichier, quand la description du fichier la porte (`DirectPlayInfo.sizeBytes`).
   * Épargne le HEAD de l'ouverture — un aller-retour entier avant les premiers octets. Voir
   * `HttpByteSource.open`.
   */
  knownSize?: number | null;
  /**
   * La version du fichier selon Jellyfin (`DirectPlayInfo.fileVersion`, l'ETag de sa MediaSource).
   * Nomme l'en-tête gardé en mémoire avec l'adresse : voir `mediaHeaderKey`.
   */
  fileVersion?: string | null;
  /**
   * Les morceaux de ce fichier gardés sur l'appareil pour une reprise instantanée, s'il y en a
   * (`src/lib/resumeCache/`). Une promesse : l'ouverture ne l'attend que `DISK_WAIT_MS` au plus.
   */
  disk?: Promise<DiskChunks | null> | null;
  startSeconds: number;
  /**
   * « Améliorer les dialogues » pour cette ouverture (`RemuxOptions.dialogue`) — absent : « off »,
   * le chemin d'avant. Lu ici une fois et passé au remultiplexeur de cette ouverture seulement.
   */
  dialogue?: DialogueMode;
  /** Cette lecture pourra changer de source en route (`FluidPort`). Absent : le lecteur d'avant. */
  fluid?: boolean;
  /** `facts` : ce que le relais emporte d'une zone illisible (`facts.unreadableZone`, §93). */
  onError: (message: string, kind?: "network" | "playback", facts?: Record<string, unknown>, code?: ErrorCode) => void;
  /** Une zone illisible tient la lecture, ou un saut l'a quittée — voir `MseCallbacks.onUnreadableZone`. */
  onUnreadableZone?: (event: UnreadableZoneEvent) => void;
  onWarning?: (warning: PlayerWarning) => void;
  /** Play pressed and the clock not yet moving, or null once it is. See MseCallbacks. */
  onStarting?: (startedAt: number | null) => void;
  /** A playing clock that has stood still for seconds, once per stall. See MseCallbacks. */
  onStall?: (facts: Record<string, unknown>) => void;
  /**
   * Ce que le serveur sait de la plage dynamique — `"DOVI"`, `"DOVIWithHDR10"`, `"HDR10"`, `"SDR"`…
   *
   * Descendu jusqu'ici pour une seule décision, mais elle est décisive : un Dolby Vision refusé
   * par le navigateur se rattrape sur sa couche de base **quand il y en a une**, et n'a nulle part
   * où aller quand il n'y en a pas. Le conteneur seul ne suffit pas à trancher — un fichier peut
   * être en Dolby Vision sans porter d'enregistrement dans son en-tête —, alors que cette valeur
   * vient de l'analyse du flux par le serveur et ne se trompe pas.
   */
  videoRangeType?: string | null;
  /**
   * Ce que ce compte veut entendre — pour **ouvrir** dessus, et non pour y basculer ensuite.
   *
   * Le pipeline se construisait sur la piste par défaut du *fichier*, le film démarrait, puis le
   * lecteur appliquait la préférence du compte en défaisant ce qu'il venait de faire. Mesuré le
   * 20/09/2026 sur quatre films : ça arrivait à chacun d'eux, donc c'était le cas normal et non
   * l'exception. Le coût de ce geste inutile allait de 429 ms sur un fichier copié tel quel à
   * 1 784 ms sur du DTS — et jusqu'à 7,9 s sur l'appareil le plus lent du foyer.
   *
   * Absentes, tout se passe comme avant : c'est le repli quand la préférence n'est pas encore
   * chargée.
   */
  audioPreferences?: TrackPreferences | null;
  /**
   * La piste que le spectateur a choisie, quand ce pipeline en remplace un autre.
   *
   * Un pipeline reconstruit ouvrait sur la préférence du compte puis basculait vers le choix du
   * spectateur — une seconde attente après la première. Depuis la livraison par piste, c'est pire
   * qu'une attente : la reconstruction a lieu *parce que* la piste choisie n'a pas le format de
   * l'autre, et basculer ensuite serait refaire la transition qu'elle évite. On ouvre donc dessus.
   */
  audioTrackNumber?: number | null;
  /**
   * Ce qui dessine les sous-titres en images du fichier (PGS, VobSub). Le même objet pour toutes les ouvertures d'un film : le choix
   * du spectateur et les images déjà vues y restent. Absent, ces pistes sont sautées, comme avant.
   */
  imageSubtitles?: ImageSubtitles;
  /**
   * La piste son sur laquelle ouvrir, choisie par l'hôte une fois les pistes du fichier connues — pour un
   * hôte qui ne peut pas donner `audioTrackNumber` d'avance parce qu'il ne connaît la piste que par son
   * rang (Jellyfin : le n-ième flux son). Appelée une fois, après la lecture de l'en-tête, avec les
   * pistes son dans l'ordre du fichier ; `null` laisse le moteur choisir. `audioTrackNumber` l'emporte.
   *
   * Sans elle, une vérification ouvrait sur la piste que le moteur préfère, et l'ouverture qui suivait,
   * sur celle du serveur : deux amorçages d'encodeur pour un seul film dès que les deux différaient
   * (une VF par défaut du fichier, un compte réglé sur l'anglais).
   */
  pickAudioTrack?: (tracks: PlayerTrack[]) => number | null;
  /**
   * Ce chemin portera le fichier, pour autant qu'on puisse le dire sans rien ouvrir : le conteneur est
   * lu, et le navigateur a accepté l'image et le son tels qu'ils lui seront livrés. Appelée une fois,
   * avant l'ouverture du remultiplexeur — qui lit les premières trames et amorce un encodeur, soit la
   * plus grande part du temps d'une sonde (300 ms sur 450 en local, 1,4 s sur 2,0 s à 40 ms de latence,
   * banc du 24/11/2026). Un hôte qui doit répondre vite à « ce fichier est-il pour vous ? » répond ici
   * et laisse la sonde finir pendant qu'il prépare la suite.
   *
   * Ce n'est pas une promesse : la sonde peut encore rejeter (un décodeur qui ne se charge pas, une
   * première trame illisible). L'hôte qui a répondu d'avance doit savoir revenir en arrière.
   */
  onViable?: () => void;
  /**
   * Ouvrir sans lancer la lecture : un pipeline reconstruit pour un changement de piste pendant
   * une pause. Sans cela, la garde de démarrage prenait l'élément resté à l'arrêt pour un
   * démarrage raté et le relançait d'elle-même — relevé sur iPhone le 21/09/2026.
   */
  startPaused?: boolean;
  /**
   * Une ouverture préparée : le film joue encore ailleurs, et `start` ne viendra que dans quelques secondes. Les octets
   * de `startSeconds` sont alors lus d'avance (`PREPARED_ZONE_S`), voir `PathProbe.readShare`. Le signal coupe tout
   * aussitôt, requêtes en cours comprises, tant que `start` n'a pas été appelé : sur un lien qui rechute, attendre la fin
   * de la sonde pour la refermer lui laisserait le lien. Absent d'une ouverture ordinaire, qui lit au plus court vers sa
   * première image.
   */
  prepare?: AbortSignal;
}

/**
 * Le film lu d'avance après la position d'une ouverture préparée : de quoi montrer l'image, puis tenir pendant que le
 * lecteur prend son avance. Sans lui, 3,5 à 9 s sans image au retour du lecteur ordinaire de l'hôte (film à 12,5 Mb/s sur
 * un lien à 30, 28/12/2026) : une vingtaine de mégaoctets séparent l'image clé de départ de la première image montrée, et
 * seuls trois étaient demandés d'avance.
 */
const PREPARED_ZONE_S = 8;
/** Un original très lourd ne remplit pas la mémoire d'un téléphone. */
const PREPARED_MAX_CHUNKS = 24;
/** Deux morceaux à la fois : le lecteur qui joue encore garde sa part du lien. */
const PREPARED_LANES = 2;

/**
 * Le chemin natif, ouvert et prêt à démarrer sur un élément vidéo — ou, si l'appelant change
 * d'avis, à rendre ce qu'il tient (`discard`).
 *
 * Un fichier que ce chemin ne porte pas ne donne pas de sonde : `probePlaybackPath` rejette avec
 * le motif, et l'hôte passe la main au lecteur serveur. (Il y avait une variante « webcodecs », le
 * lecteur canevas, retirée le 24/09/2026 — voir docs/lecteur-canvas.md.)
 */
export type PathProbe = {
  path: "remux";
  start: (video: HTMLVideoElement) => Promise<RemuxPlayback>;
  chosen: ChosenPath;
  /**
   * Les pistes son du fichier, dans l'ordre du fichier, et celle sur laquelle cette sonde a ouvert —
   * connues avant `start`. Un hôte dont le serveur désigne une piste par son rang (Jellyfin : le n-ième
   * flux son) a besoin de ses numéros pour rouvrir sur elle (`audioTrackNumber`) sans démarrer d'abord
   * sur une autre.
   */
  audioTracks: PlayerTrack[];
  audioTrack: number | null;
  /** La part déjà lue de ce qu'une ouverture préparée lit d'avance, de 0 à 1 ; 1 pour toute autre ouverture. */
  readShare: () => number;
  discard: () => void;
  /*
   * Il y avait aussi un chemin « direct » : un MP4 remis tel quel à `<video>`. Retiré le
   * 22/09/2026 — un bon conteneur ne dit pas que tout se lit nativement. Sur les MP4 de la
   * bibliothèque, il jouait l'E-AC3 muet sur Chrome et Firefox sans erreur ni repli, n'offrait ni
   * menu de pistes ni langue du compte, n'affichait aucun sous-titre intégré, et un HEVC refusé
   * finissait en écran d'erreur. Tout fichier passe désormais par le même traitement, qui ne fait
   * rien (ou presque) quand rien n'est à faire : voir mediaFile.ts et mp4Demux.ts.
   */
};

/**
 * The audio track to open on.
 *
 * A track this path can carry comes before the file's own default, because those two disagree
 * more often than one would think: a release marks its highest-quality track as default, and
 * that is regularly DTS — which no browser decodes. Every DTS file in this library carries an
 * AC-3 or AAC track beside it, so preferring the default would refuse, on a technicality, a file
 * that plays perfectly on the track next to it. The default still decides among the ones that
 * work, and if none do the default is returned anyway so the refusal names the real codec.
 */
/** Tous les combien de secondes de lecture la zone gardée suit la tête. */
const KEEP_EVERY_SECONDS = 2;

export function preferredAudio(file: MatroskaFile, preferences?: TrackPreferences | null): MatroskaTrack | null {
  const audio = file.tracks.filter((t) => t.type === "audio");
  const playable = audio.filter(playableAudio);

  /**
   * La langue du compte d'abord, quand elle désigne une piste que ce chemin sait porter.
   *
   * Posé **avant** la règle du défaut, et seulement sur les pistes jouables : une préférence qui
   * désignerait une piste TrueHD ferait refuser le fichier entier alors qu'il joue très bien sur
   * celle d'à côté. `chooseAudioTrack` rend `null` dès que rien ne correspond — le compte réglé
   * sur « piste par défaut » compris —, et on retombe alors exactement sur ce qui suit.
   *
   * **C'est `chooseAudioTrack` et rien d'autre**, et ce n'est pas un détail d'implémentation :
   * l'écran applique la même fonction dès que le film démarre, et bascule si la piste ouverte
   * n'est pas la sienne. Ouvrir sur un autre choix — fût-il meilleur — ne supprimerait pas le
   * changement qu'on cherche à éviter, il le rendrait seulement invisible dans le code.
   *
   * `rank` départage depuis le 20/09 les pistes d'une même langue par le nombre de canaux, avant
   * le drapeau du fichier : entre une stéréo et une 5.1 anglaises, c'est la 5.1 — ici comme à
   * l'écran, puisque c'est la même fonction. (Ce paragraphe disait l'inverse, écrit avant ce
   * changement ; la règle « la plus riche » vaut aussi juste en dessous, sans préférence.)
   */
  if (preferences && playable.length > 0) {
    /**
     * Parmi les pistes jouables, et le prédicat sert à départager celles de la même langue.
     *
     * Deux règles se superposent, et elles ne disent pas la même chose :
     *
     *  * **ici**, on ouvre sur quelque chose qui joue — le film doit démarrer ;
     *  * **à l'écran**, `chooseAudioTrack` voit toutes les pistes, et si la langue demandée
     *    n'existe qu'en TrueHD il cède la place au lecteur serveur. C'est voulu : le spectateur
     *    qui demande la VO obtient la VO, fût-ce par un autre lecteur.
     *
     * Les deux tombent d'accord dans le cas qui nous occupe — deux pistes de la même langue dont
     * une seule joue, un film — et c'est là que le changement de piste disparaît.
     */
    // Et les canaux *livrés*, puis la copie, pour départager (29/09/2026, audit P5) — la même
    // question que l'écran pose par `RemuxPlayback.deliveredAudio`.
    const wanted = chooseAudioTrack(playable, preferences, playableAudio, deliveredAudio);
    if (wanted) return wanted;
  }
  // Nothing here works: the file's own default is returned so the refusal names its real codec.
  if (playable.length === 0) return audio.find((t) => t.isDefault) ?? audio[0] ?? null;

  const preferred = audio.find((t) => t.isDefault) ?? audio[0];
  const language = preferred?.language ?? null;
  // Language first, then channel count. On this library the default track is regularly DTS in one
  // language with only a stereo track beside it in another — silently switching language is a
  // worse surprise than dropping from surround to stereo, so the language is held onto and the
  // richest track in it wins. The menu still offers everything.
  // « La plus riche » au sens de `rank` : les canaux livrés, puis la copie (29/09/2026, audit P5).
  const sameLanguage = playable.filter((t) => t.language === language);
  const pool = sameLanguage.length > 0 ? sameLanguage : playable;
  // Ni commentaire ni audiodescription tant qu'il reste autre chose dans cette langue (24/12/2026) :
  // `rank` les pénalise, ce repli ne le faisait pas, et un film mono ou stéréo s'ouvrait sur le
  // commentaire du réalisateur dès que celui-ci avait plus de canaux, ou se copiait quand la piste
  // du film se ré-encodait. À richesse et copie égales, le drapeau du fichier, puis son ordre —
  // l'ordre de `rank`.
  const film = pool.filter((t) => !isCommentary(t) && !isAudioDescription(t));
  const candidates = film.length > 0 ? film : pool;
  return candidates.reduce((best, t) => {
    const [a, b] = [deliveredAudio(t), deliveredAudio(best)];
    if (a.channels !== b.channels) return a.channels > b.channels ? t : best;
    if (a.copied !== b.copied) return a.copied ? t : best;
    return t.isDefault && !best.isDefault ? t : best;
  }, candidates[0]);
}

/**
 * La piste sur laquelle ouvrir : celle que le spectateur a choisie si ce pipeline en remplace un
 * autre et qu'elle joue par ce chemin, sinon celle que le compte préfère (`preferredAudio`).
 */
export function openingAudio(
  file: MatroskaFile,
  preferences?: TrackPreferences | null,
  chosen?: number | null
): MatroskaTrack | null {
  if (chosen !== null && chosen !== undefined) {
    const track = file.tracks.find((t) => t.type === "audio" && t.number === chosen);
    if (track && playableAudio(track)) return track;
  }
  return preferredAudio(file, preferences);
}

/**
 * Works out whether this file can be played here, without committing to it.
 *
 * Resolves with the remux path ready to start, or rejects with the reason it cannot carry the
 * file — which the player hands to the server player (`fallToStable`).
 */
export async function probePlaybackPath(options: RemuxPlaybackOptions): Promise<PathProbe> {
  traceReset();
  // Avant tout remultiplexage : le plafond de lumière HDR choisi sur cet appareil, s'il y en a
  // un — voir `hdrDisplay.ts`.
  const displayHdr = displayIsHdr();
  // Lu une fois ici et passé au remultiplexeur de cette ouverture seulement (`RemuxOptions`) : une
  // variable de module, posée à chaque ouverture, était lue par toutes les chaînes vivantes.
  const lightCap = hdrLightCap();
  trace("ouverture du flux");
  trace(
    `écran HDR : ${displayHdr === null ? "inconnu" : displayHdr ? "oui" : "non"}` +
      (lightCap !== null ? ` — lumière HDR annoncée plafonnée à ${lightCap} nits (choix de l'appareil)` : "")
  );
  // Les octets gardés sur l'appareil, s'il y en a — jamais plus de `DISK_WAIT_MS` d'attente : un
  // stockage lent ne doit pas coûter plus que le réseau qu'il est censé épargner.
  const disk = options.disk
    ? await Promise.race([options.disk.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), DISK_WAIT_MS))])
    : null;
  // Sous le nom de la version du fichier, ce qu'une préparation a pu laisser (`headerWarmup.ts`).
  const source = await HttpByteSource.open(options.streamUrl, options.knownSize, disk, options.fileVersion ? mediaHeaderKey(options.streamUrl, options.fileVersion) : null);
  if (options.fluid) source.openWarily();
  trace(`flux ouvert — ${source.size} octets`);
  try {
    return await probeOpened(source, options, lightCap);
  } catch (error) {
    // Rien de ce qui lève ici ne rend la source à personne : elle est fermée, et sa lecture en
    // avance avec elle. Seule l'erreur d'en-tête le faisait ; un choix de chemin qui levait —
    // réseau coupé, refus au profit du lecteur serveur — ou un fichier sans image la laissaient
    // ouverte pour un film que plus personne ne lisait (chasse aux défauts du 22/09/2026).
    // L'erreur, elle, remonte telle quelle : un en-tête illisible part au lecteur serveur par
    // l'appelant (`fallToStable`), une panne réseau à l'écran « connexion perdue ».
    source.close();
    if (!source.fileReplaced) throw error;
  }
  // Le début lu sur l'appareil était celui d'un fichier remplacé depuis (24/12/2026) : le nouveau se
  // lit normalement, il suffit de le reprendre sans l'appareil. Une fois : sans lui, plus rien ne le dit.
  trace("fichier remplacé depuis sa copie sur l'appareil — rouvert par le réseau");
  const fresh = await HttpByteSource.open(options.streamUrl, options.knownSize);
  try {
    return await probeOpened(fresh, options, lightCap);
  } catch (error) {
    fresh.close();
    throw error;
  }
}

/**
 * Ce qu'une ouverture préparée lit d'avance, dans l'ordre : le groupe d'images de départ et la suite, puis, s'il reste de la
 * place, le groupe d'avant quand le son est ré-encodé. Il se lit depuis un peu avant l'image clé, donc depuis le point
 * d'index précédent. Pas l'inverse : l'amorçage du son lit déjà le groupe de départ, et abandonne au bout de huit secondes ;
 * servi en dernier sur un lien à 30 Mb/s, il refusait l'ouverture, donc le retour (banc du 28/12/2026).
 */
function preparedZones(file: MatroskaFile, startSeconds: number, video: number, reencoded: boolean): { from: number; to: number }[] {
  const zone = keptRangeAt(file, startSeconds, video, PREPARED_ZONE_S);
  if (!zone) return [];
  const keyUs = reencoded ? cueTimeAtOrBefore(file, startSeconds * 1e6, video) : null;
  const sound = keyUs === null ? null : keptRangeAt(file, keyUs / 1e6, video, 0);
  return sound && sound.from < zone.from ? [zone, { from: sound.from, to: zone.from }] : [zone];
}

/** Ce qui ouvre un remultiplexeur sur cette piste : à l'ouverture, et pour l'original qui suit un changement de piste. */
function pathInput(
  source: ByteSource,
  file: MatroskaFile,
  videoTrack: MatroskaTrack,
  audioTrack: MatroskaTrack | null,
  options: RemuxPlaybackOptions,
  lightCap: number | null,
  startSeconds: number
): Parameters<typeof choosePlaybackPath>[0] {
  return {
    source,
    file,
    videoTrack,
    audioTrack,
    dimensions: { width: videoTrack.video?.width ?? 1920, height: videoTrack.video?.height ?? 1080 },
    videoRangeType: options.videoRangeType,
    startSeconds,
    remux: {
      lightCapNits: lightCap,
      ...dialogueOption(options),
    },
  };
}
const dialogueOption = ({ dialogue }: RemuxPlaybackOptions) => (dialogue && dialogue !== "off" ? { dialogue } : {});

async function probeOpened(source: ByteSource, options: RemuxPlaybackOptions, lightCap: number | null): Promise<PathProbe> {
  // Named by its URL, so opening the same file again — or rebuilding after the platform closed
  // the source — does not pay for its header and index a second time. Matroska or MP4, told
  // apart by the file's own first bytes.
  //
  // En reprise, sans lecture en avance : elle partirait du morceau 0, vers le début du film, qu'une
  // ouverture à cette position ne lit pas — voir `HttpByteSource.holdReadahead`. Le même seuil que
  // celui où `MseSource.open` positionne le lecteur : en deçà, la lecture part bien du début.
  const { prepare } = options;
  // `close(false)` : rien ne rouvrira ce fichier dans la seconde, ses octets ne prennent pas la place du relais.
  const abandon = () => (source as HttpByteSource).close(false);
  if (prepare) {
    prepare.addEventListener("abort", abandon, { once: true });
    if (prepare.aborted) abandon();
  }
  const headerAt = Date.now();
  const resuming = options.startSeconds > NO_INDEX_REACH_SECONDS;
  if (resuming) source.holdReadahead?.(true);
  // Un en-tête rendu de mémoire ne lit rien : c'est la première réponse de la lecture qui dit la
  // vraie taille. Si elle en corrige une périmée, le fichier a changé sous cette adresse, et
  // l'en-tête gardé ne doit pas servir à la prochaine ouverture — une reconstruction, un changement
  // de piste (audit B3).
  const headerKey = mediaHeaderKey(options.streamUrl, options.fileVersion);
  source.whenSizeCorrected?.(() => forgetMediaHeader(headerKey));
  let file: MatroskaFile;
  try {
    file = await openMediaFile(source, headerKey);
  } finally {
    // Une ouverture préparée lit sa zone et rien d'autre : la lecture en avance reste suspendue jusqu'à `start`.
    if (resuming && !prepare) source.holdReadahead?.(false);
  }
  // En reprise, les octets de la position de départ sont demandés dès que l'index dit où ils sont. Ils
  // ne l'étaient qu'à la première lecture du remultiplexeur, après le choix de la piste et le chargement
  // du décodeur du son : à 40 ms de latence, 0,7 s séparaient l'en-tête lu de cette première requête, lien
  // inoccupé (banc du 24/11/2026). Sans conséquence si la position est fausse : ce sont des morceaux gardés
  // en mémoire, qu'une lecture aurait demandés.
  if (resuming && !prepare && source instanceof HttpByteSource) {
    const from = keptRangeAt(file, options.startSeconds, file.tracks.find((t) => t.type === "video")?.number)?.from;
    if (from !== undefined) {
      source.focusOpening();
      source.warm(from);
    }
  }
  const headerMs = Date.now() - headerAt;
  trace(
    `en-tête ${headerMs < 15 ? "déjà connu" : "lu"} en ${headerMs} ms — ` +
      `${file.tracks.length} pistes, ${file.cues.length} points d'index, ` +
      file.tracks.map((t) => `${t.number}:${t.type}:${t.codecId}${t.language ? `/${t.language}` : ""}`).join(" ")
  );

  const videoTrack = file.tracks.find((t) => t.type === "video");
  if (!videoTrack) throw withCode("no-video", new Error("Ce fichier ne contient aucune piste vidéo."));
  // Ce que le navigateur produira de chaque piste à ré-encoder, demandé avant le choix : le
  // classement compte les canaux livrés (audit P5), et l'écran relira les mêmes réponses.
  await primeAudioDelivery(file);
  const picked =
    options.audioTrackNumber ?? options.pickAudioTrack?.(file.tracks.filter((t) => t.type === "audio").map((t) => ({ ...fromMatroskaTrack(t), delivered: deliveredAudio(t) }))) ?? null;
  const audioTrack = openingAudio(file, options.audioPreferences, picked);
  trace(`piste audio retenue : ${audioTrack ? `${audioTrack.codecId} ${audioTrack.audio?.channels ?? "?"}ch ${audioTrack.language ?? "?"}` : "aucune"}`);
  let readShare = 1;
  const zones = prepare && resuming ? preparedZones(file, options.startSeconds, videoTrack.number, audioTrack !== null && !deliveredAudio(audioTrack).copied) : [];
  if (zones.length > 0) {
    readShare = 0;
    const zoneAt = Date.now();
    // Pas attendue : le décodeur du son se charge et s'amorce en même temps, sur les mêmes morceaux.
    void readZones(source, zones, PREPARED_MAX_CHUNKS, PREPARED_LANES, (share) => (readShare = share)).then(
      () => trace(`ouverture préparée : zone de départ lue en ${Date.now() - zoneAt} ms`),
      () => {
        // Lire d'avance n'est pas lire : l'ouverture redemandera ce qui manque.
      }
    );
  }
  if (options.dialogue && options.dialogue !== "off") trace(`dialogues améliorés demandés (${options.dialogue === "strong" ? "encore plus fort" : "normal"})`);

  // Avant le remultiplexeur : la première réplique passe dans ce qu'il lit à l'ouverture.
  const { imageSubtitles } = options;
  if (imageSubtitles) {
    const images = imageTracksOf(file);
    if (images.length > 0) listenToImageBlocks(source, new Set(images.map((t) => t.number)), imageSubtitles.push);
  }

  // Ce que « Son par Lumen » a noté pour un pipeline précédent (un saut y rouvre le décodeur après sa
  // ligne `start`) ne doit pas se lire comme celui de cette ouverture : la ligne d'une série annonçait le
  // DTS de l'épisode d'avant (19/11/2026). Oublié ici, juste avant d'ouvrir.
  takeLumenFacts();
  const chosen = await choosePlaybackPath({ ...pathInput(source, file, videoTrack, audioTrack, options, lightCap, options.startSeconds), onViable: options.onViable });

  trace(`chemin choisi : ${NATIVE_PATH}`);

  return {
    path: "remux",
    chosen,
    audioTracks: chosen.remuxer.audioTracks().map((t) => ({ ...fromMatroskaTrack(t), delivered: deliveredAudio(t) })),
    audioTrack: audioTrack?.number ?? null,
    readShare: () => readShare,
    start: (video) => {
      if (prepare) {
        prepare.removeEventListener("abort", abandon);
        source.holdReadahead?.(false);
      }
      return RemuxPlayback.start(video, source, file, videoTrack, audioTrack, chosen, options);
    },
    // For a caller that asked and then changed its mind: the remuxer holds the software decoder
    // and the encoder, and the source holds the connection.
    discard: () => {
      chosen.remuxer.close();
      source.close();
    },
  };
}

/** Les pistes que `ImageSubtitles` sait dessiner. Sans `DecompressionStream`, leurs blocs ne se lisent pas : aucune n'est proposée. */
function imageTracksOf(file: MatroskaFile): MatroskaTrack[] {
  if (typeof DecompressionStream === "undefined") return [];
  return file.tracks.filter((t) => t.type === "subtitle" && t.isEnabled && isImageSubtitleCodec(t.codecId));
}

/** Une réplique, reconnue à sa piste, son début et son texte. */
function cueKey(cue: TrackedCue): string {
  return `${cue.track}:${cue.startSeconds.toFixed(3)}:${cue.text}`;
}

/**
 * Changer la source du film sans changer de lecteur — ce que `FluidSwitch` voit de cette lecture.
 * Absent d'une lecture ouverte sans `fluid` : le lecteur est alors, octet pour octet, celui d'avant.
 */
export interface RebuildMore {
  /** La version porte cette autre piste du fichier. L'original la suivra à son prochain essai (`stage`), qui l'ouvre alors. */
  track?: number;
  /** Voir `FluidPort.toLight`. */
  cancelled?: () => boolean;
}

export interface FluidPort {
  /** L'avance sous la tête, et où une version allégée commencerait (horloge du fichier). */
  readonly leadS: number;
  readonly joinTargetS: number;
  /** L'avance que le tampon vise : trente secondes, ou ce que son plafond en permet — huit sur un film de 80 Mb/s. */
  readonly fullLeadS: number;
  /** Le poids de ce qui se charge, au bout de l'avance ; `null` : pas encore mesuré. */
  readonly sceneBps: number | null;
  readonly sound: SoundNow;
  readonly joins: number;
  readonly lastJoin: JoinReport | null;
  /** La version allégée à l'écran en ce moment, ou `null` : l'original (`DualReader.sessionAt`). */
  readonly onScreen: LightSession | null;
  /** Le lecteur est détruit, ou sa source perdue. */
  readonly gone: boolean;
  /** L'original préparé est encore devant la tête. */
  readonly stageAhead: boolean;
  /** L'original se lit un morceau à la fois, et laisse le reste du lien à une autre demande — tout de suite avec `now`. */
  yieldLink(yielded: boolean, now?: boolean): void;
  /**
   * Suspend l'original, morceau en route compris, ou le reprend où il en était. Rend s'il est suspendu : jamais
   * dans un fichier sans index. Passer à une version allégée le remplace.
   */
  suspendOriginal(suspended: boolean): boolean;
  /** Depuis combien de temps l'original attend un morceau, ou qu'on le laisse lire. Zéro : il ne demande rien. */
  readonly awaitedMs: number;
  joinIndex(session: LightSession): number | null;
  /** Charge d'avance ce qu'un rechargement de la position demandera. */
  warmReload(session: LightSession): void;
  /** `cancelled` : relu au dernier instant, la lecture en cours arrêtée ; vrai, rien ne change. */
  toLight(session: LightSession, reload: boolean, cancelled?: () => boolean): Promise<boolean>;
  stage(enough: (seconds: number, bytes: number) => boolean): Promise<boolean>;
  cancelStage(): void;
  toOriginal(): Promise<boolean>;
  /** Passer à cette version (`null` : l'original) changerait le codec du son dans le tampon, là où cela casse la lecture (WebKit). */
  needsRebuild(session: LightSession | null): boolean;
  /**
   * Refait la source du `<video>` à la position courante, sur cette version (`null` : l'original), avec le son de celle-ci : la seule
   * façon de changer de codec sur WebKit. Une coupure courte et visible, sans passer au lecteur ordinaire de l'hôte.
   * Même contrat que `toLight` : `true` dès que c'est accepté, puis `joins` avance quand le premier segment est posé.
   *
   * Le film continue pendant que le premier segment se charge ; `rebuild(null)` attend même que la tête arrive à l'original préparé
   * par `stage`. `false` ou une erreur : l'ancienne source joue toujours. Une fois accepté, un échec passe par `onError`, sans
   * `lost` : l'hôte prend le lecteur serveur.
   *
   * Voir `RebuildMore`.
   */
  rebuild(session: LightSession | null, more?: RebuildMore): Promise<boolean>;
  /** Où le film en est, ou va être après un saut (horloge du fichier). */
  readonly headS: number;
  /** Le son que l'original donnerait de cette piste ; `null` : pas une piste de ce fichier. */
  soundOf(track: number): SoundNow | null;
  /** La piste du fichier dont le son est dans le tampon. */
  readonly track: number | null;
  /** Suspend la version allégée qui joue, ou la reprend : celle qui la remplace prend tout le lien. Le film continue sur son avance. */
  suspendLight(suspended: boolean): boolean;
}

/**
 * L'original se prépare loin devant la tête, dans l'avance allégée : la tête ne doit pas le dépasser pendant qu'il se lit.
 * À sept secondes, un lien juste suffisant le lisait en six, et le retour était manqué (28/12/2026).
 */
const stageAheadS = (leadS: number) => Math.max(9, Math.min(18, leadS - 4));

export class RemuxPlayback {
  private mse: MseSource | null = null;
  private dual: DualReader | null = null;
  /** Voir `FluidPort`. `null` quand cette lecture ne sait pas changer de source. */
  readonly fluid: FluidPort | null;
  private cues: TrackedCue[] = [];
  /**
   * Les blocs ASS/SSA entiers, pour `styledSubtitles`. Le magasin est un morceau chargé à la première demande
   * (styledStore.ts) : un hôte qui ne dessine pas le style ne le télécharge jamais. D'ici là les blocs attendent dans
   * `styledEarly`, bornés comme le magasin le fera (les plus anciens partent d'abord).
   */
  private styled: StyledStore | null = null;
  private styledEarly: StyledBlock[] = [];
  private styledEarlyChars = 0;
  private styledLoading: Promise<StyledStore> | null = null;
  private currentSubtitle: number | null = null;
  private destroyed = false;

  private constructor(
    private readonly video: HTMLVideoElement,
    private readonly source: ByteSource,
    private readonly file: MatroskaFile,
    private readonly videoTrack: MatroskaTrack,
    private audioTrack: MatroskaTrack | null,
    private remuxer: Remuxer,
    private readonly options: RemuxPlaybackOptions
  ) {
    // Sans index, aucun instant de l'original ne se rejoint : rien ne s'y prépare à côté. Sans `changeType`, rien ne se raccorde.
    this.originalTrack = audioTrack?.number ?? null;
    this.fluid = options.fluid && file.cues.length > 0 && source instanceof HttpByteSource && buffersChangeType() ? this.fluidPort() : null;
  }

  static async start(
    video: HTMLVideoElement,
    source: ByteSource,
    file: MatroskaFile,
    videoTrack: MatroskaTrack,
    audioTrack: MatroskaTrack | null,
    chosen: ChosenPath,
    options: RemuxPlaybackOptions
  ): Promise<RemuxPlayback> {
    const playback = new RemuxPlayback(video, source, file, videoTrack, audioTrack, chosen.remuxer, options);
    // The instance is only handed back once it is attached, so a rejection here leaves an object
    // nobody can free: it holds the remuxer — hence an AudioDecoder and an AudioEncoder, of which
    // the browser allows a fixed number at a time — the byte source and its connection. Firefox on
    // Windows reaches this path for real: `MediaSource.isTypeSupported` claims a codec it then
    // refuses as a SourceBuffer (see codecSupport.ts), and `addSourceBuffer` throws inside attach.
    // Releasing it here rather than in the caller: nothing else ever held a reference to it.
    try {
      await playback.attach(chosen.plan, options.startSeconds);
    } catch (error) {
      // `destroy()` tolerates a half-built instance — `mse` is still null, `Remuxer.close()` and
      // `AudioTranscoder.close()` are both guarded and idempotent — so it cannot replace the
      // error that names the real reason on screen and in the technical report.
      playback.destroy();
      // Le navigateur a refusé un tampon qu'il disait accepter : son erreur à lui ne porte pas de code.
      throw withCode(errorCode(error, "media-refused"), error);
    }
    playback.showImageSubtitles();
    return playback;
  }

  /**
   * De quoi faire tourner la réserve d'avance en mémoire (`MemoryReserve`) à côté de ce lecteur : sa
   * source, l'index du fichier, l'élément et l'avance du tampon. Null pour une source qui ne lit pas
   * le réseau.
   */
  reserveContext(): { source: HttpByteSource; file: MatroskaFile; video: HTMLVideoElement; lead: () => number; delay: () => number } | null {
    if (this.destroyed || !(this.source instanceof HttpByteSource)) return null;
    return {
      source: this.source,
      file: this.file,
      video: this.video,
      lead: () => this.mse?.bufferedLead ?? 0,
      delay: () => this.mse?.presentationDelay ?? 0,
    };
  }

  /** Ce que la source tient en mémoire — voir `ByteSource.held`. Ne lève jamais. */
  heldBytes(): HeldBytes | null {
    try {
      return this.source.held?.() ?? null;
    } catch {
      return null;
    }
  }

  /** Où la zone gardée a été posée pour la dernière fois, en secondes du lecteur. */
  private keptAt = -Infinity;

  /**
   * Garde en mémoire les octets autour de la tête de lecture — voir `MAX_KEPT_CHUNKS` dans
   * byteSource.ts. C'est ce qu'un changement de piste relit, et ce que la lecture en avance
   * chassait du cache. Toutes les deux secondes de lecture, et à chaque saut : un calcul sur
   * l'index déjà en mémoire, rien de plus.
   */
  private readonly keepAroundHead = (event?: Event) => {
    if (this.destroyed || !this.source.keep) return;
    const now = this.video.currentTime;
    if (event?.type === "timeupdate" && Math.abs(now - this.keptAt) < KEEP_EVERY_SECONDS) return;
    this.keptAt = now;
    const range = keptRangeAt(this.file, Math.max(0, now - (this.mse?.presentationDelay ?? 0)), this.videoTrack.number);
    if (range) this.source.keep(range.from, range.to);
  };

  private async attach(plan: Parameters<typeof MseSource.attach>[2], startSeconds: number): Promise<void> {
    trace(`attachement de MediaSource — ${plan.videoMimeType} + ${plan.audioMimeType ?? "aucun audio"}`);
    // Le débit que ce fichier demande, et l'élément dont on compte les images — voir playbackDiagnosis.ts.
    diagMedia(this.source.size, plan.durationSeconds, this.video);
    // Mesuré seulement : ce que le navigateur prédit (fluide, économe) entre dans la trace de l'ouverture.
    probeDecodingInfo(plan.videoMimeType, this.videoTrack, this.source.size, plan.durationSeconds);
    this.dual = this.fluid ? new DualReader(this.remuxer, plan) : null;
    this.plan = plan;
    this.buffered = plan;
    this.mse = await MseSource.attach(
      this.video,
      this.dual ?? this.remuxer,
      plan,
      {
        onError: this.options.onError,
        onUnreadableZone: this.options.onUnreadableZone,
        onWarning: this.options.onWarning,
        onStarting: this.options.onStarting,
        onStall: this.options.onStall,
        onSubtitles: (cues) => this.collect(cues),
        onStyledSubtitles: (blocks) => this.takeStyled(blocks),
        ...(this.fluid ? { boundOpening: true } : {}),
      },
      // Handed in rather than seeked to afterwards, so the first read happens where the viewer
      // is resuming instead of at the beginning of the file.
      startSeconds,
      this.options.startPaused ?? false
    );
    if (this.fluid && this.source instanceof HttpByteSource) this.source.countArrivals = true;
    this.video.addEventListener("timeupdate", this.keepAroundHead);
    this.video.addEventListener("seeked", this.keepAroundHead);
  }

  private collect(cues: TrackedCue[]): void {
    // Une relecture — un saut en arrière, une reprise, une coupure réseau — renvoie les répliques
    // du passage relu, déjà là. Gardées deux fois, elles s'affichaient deux fois depuis que les
    // répliques simultanées sont réunies (relu le 24/09/2026) ; la première trouvée les masquait.
    const known = new Set(this.cues.map(cueKey));
    for (const cue of cues) {
      const key = cueKey(cue);
      if (known.has(key)) continue;
      known.add(key);
      this.cues.push(cue);
    }
    if (this.cues.length <= 600) return;
    const now = this.video.currentTime;
    this.cues = this.cues.filter(
      (cue) => cue.endSeconds >= now - CUE_HISTORY_SECONDS && cue.startSeconds <= now + CUE_FUTURE_SECONDS
    );
  }

  get audioTracks(): PlayerTrack[] {
    // Avec ce que ce chemin en livrerait — canaux reçus, copie —, pour que l'écran départage comme
    // l'ouverture (`deliveredAudio`, DECISIONS §3, audit P5).
    return this.remuxer.audioTracks().map((t) => ({ ...fromMatroskaTrack(t), delivered: deliveredAudio(t) }));
  }

  get subtitleTracks(): PlayerTrack[] {
    return this.remuxer.subtitleTracks().map(fromMatroskaTrack);
  }

  /**
   * Les sous-titres en images (PGS, VobSub), à part de `subtitleTracks` : `subtitleAt` n'a pas de texte à en donner, et un hôte qui
   * ne dessine que du texte aurait une piste muette à son menu. Les montrer demande l'option `imageSubtitles`.
   */
  get imageSubtitleTracks(): PlayerTrack[] {
    return imageTracksOf(this.file).map(fromMatroskaTrack);
  }

  /** De quoi savoir où en est le film, et relire seul un bloc de sous-titre que l'index désigne. */
  private showImageSubtitles(): void {
    const { source } = this;
    this.options.imageSubtitles?.attach({
      owner: this,
      file: this.file,
      // Le bloc se lit seul : par la lecture ordinaire, un kilo-octet derrière la tête en faisait venir sept millions (29/12/2026).
      source: source instanceof HttpByteSource ? new ThriftySource(source) : source,
      fileSeconds: () => this.position - this.presentationDelay,
    });
  }

  private plan: RemuxPlan | null = null;
  /** Le plan de la source que l'élément tient : celui de l'original, ou celui d'une version allégée (`rebuildOn`). */
  private buffered: RemuxPlan | null = null;
  /** Une reconstruction se prépare : une seule à la fois. */
  private rebuilding = false;
  /** L'ouverture de la source refaite, tant qu'elle dure : un saut demandé pendant ce temps l'attend. */
  private reopening: Promise<void> | null = null;
  /**
   * Où le film en est quand aucune source ne peut le dire : le saut qui attend `reopening`, ou la place d'une réouverture
   * échouée. Sans elle, un second « +10 s » pendant la coupure repartait de l'ancienne position, et l'hôte à qui la main
   * est rendue lisait 0.
   */
  private heldAt: number | null = null;

  /**
   * La piste que lit l'original. Une autre que `audioTrack` : elle a été choisie pendant une version allégée. L'ouvrir tout de suite
   * prendrait à celle-ci un mégaoctet ou plus sur un lien qui ne porte pas l'original ; elle attend l'essai du retour.
   */
  private originalTrack: number | null;
  private get trackBehind(): boolean {
    return this.audioTrack !== null && this.audioTrack.number !== this.originalTrack;
  }

  private soundOf(track: MatroskaTrack): SoundNow {
    const options = dialogueOption(this.options);
    return { mime: plannedMimeTypes(this.videoTrack, track, this.file, options).audio, copied: audioDelivery(track, this.file, options) === "copy" };
  }
  /** Le son que l'original apportera. */
  private get ownSound(): SoundNow {
    if (this.trackBehind && this.audioTrack) return this.soundOf(this.audioTrack);
    return { mime: this.plan?.audioMimeType ?? null, copied: !this.remuxer.diagnostics().transcodedAudio };
  }

  /** L'original passe à la piste choisie pendant la version allégée. Faux : interrompu, ou une autre piste est demandée. */
  private async followTrack(seconds: number): Promise<boolean> {
    const { dual, audioTrack } = this;
    if (!dual || !audioTrack) return false;
    let chosen: ChosenPath;
    try {
      chosen = await choosePlaybackPath(pathInput(this.source, this.file, this.videoTrack, audioTrack, this.options, hdrLightCap(), seconds));
    } catch (error) {
      if (this.destroyed || isReadAbandoned(error) || isNetworkFailure(error)) return false;
      // Personne ici n'ouvrira cette piste : sans le dire, le film restait en version allégée jusqu'au bout.
      this.options.onError(`piste ${audioTrack.number} : ${error instanceof Error ? error.message : String(error)}`, "playback", undefined, errorCode(error));
      return false;
    }
    const before = this.destroyed || this.audioTrack !== audioTrack ? null : dual.replaceOriginal(chosen.remuxer, chosen.plan);
    if (!before) {
      chosen.remuxer.close();
      return false;
    }
    before.close();
    this.remuxer = chosen.remuxer;
    this.plan = chosen.plan;
    this.originalTrack = audioTrack.number;
    trace(`original : piste ${audioTrack.number} (${audioTrack.codecId}) à la place de l'ancienne`);
    return true;
  }

  /** Voir `FluidPort.rebuild`. */
  private async rebuildOn(session: LightSession | null, { track, cancelled }: RebuildMore = {}): Promise<boolean> {
    const { mse, dual } = this;
    if (!mse || !dual || this.rebuilding || this.reopening) return false;
    this.rebuilding = true;
    const stopped = () => this.destroyed || this.mse !== mse || mse.lost;
    const head = () => mse.wantedHead;
    // Ce que l'original télécharge d'avance prendrait le lien que la version allégée attend — ou l'inverse.
    this.source.holdReadahead?.(session !== null);
    let done = false;
    try {
      // Tant que ce n'est pas chargé, l'élément garde sa source et le film continue.
      if (!session && this.trackBehind && !(await this.followTrack(Math.max(0, head() - mse.presentationDelay)))) return false;
      const loaded = await (session ? dual.loadLight(session, head, stopped) : dual.loadOriginal(head, stopped));
      if (!loaded || stopped()) return false;
      done = await mse.reopen(
        (at) => {
          const plan = cancelled?.() ? null : dual.reopenAt(session, at);
          if (plan) this.buffered = plan;
          return plan;
        },
        (next, opened) => {
          this.mse = next;
          const chosen = track === undefined ? undefined : this.file.tracks.find((t) => t.number === track && t.type === "audio");
          if (chosen) this.audioTrack = chosen;
          this.reopening = opened
            .catch((error: unknown) => {
              // L'élément n'a plus de source, et plus rien ici ne lui en rendra une : la main passe au lecteur serveur.
              if (this.destroyed) return;
              this.heldAt ??= next.wantedHead;
              this.mse = null;
              this.options.onError(`reconstruction impossible : ${error instanceof Error ? error.message : String(error)}`, "playback", undefined, errorCode(error, "media-refused"));
            })
            .finally(() => (this.reopening = null));
        }
      );
      return done;
    } catch (error) {
      if (this.destroyed || isReadAbandoned(error)) return false;
      throw error;
    } finally {
      this.rebuilding = false;
      if (!done && !this.destroyed) this.source.holdReadahead?.(dual.active === "light");
    }
  }

  private fluidPort(): FluidPort {
    // Le port lit l'instance au moment où on l'interroge : la source n'existe pas encore quand il est créé.
    const self = this;
    const ends = () => self.mse?.ends ?? { head: 0, image: 0, sound: null };
    const delay = () => self.mse?.presentationDelay ?? 0;
    return {
      get leadS() {
        return self.mse?.bufferedLead ?? 0;
      },
      get fullLeadS() {
        return self.mse?.aheadTarget ?? Infinity;
      },
      get sceneBps() {
        return self.mse?.sceneBps ?? null;
      },
      get joinTargetS() {
        const { head, image, sound } = ends();
        // Un segment plus tôt : le raccord se prend au dernier qui commence dans ce qui est déjà là.
        return Math.max(0, Math.max(head, Math.min(image, sound ?? Infinity) - 3) - delay());
      },
      get sound() {
        const mime = self.buffered?.audioMimeType ?? null;
        // D'une autre famille que celui de l'original, il vient d'une version allégée : Jellyfin l'a ré-encodé.
        const own = self.ownSound;
        return { mime, copied: codecFamily(mime) === codecFamily(own.mime) && own.copied };
      },
      get joins() {
        return self.mse?.joins ?? 0;
      },
      get lastJoin() {
        return self.mse?.lastJoin ?? null;
      },
      get onScreen() {
        return self.dual?.sessionAt(ends().head - delay()) ?? null;
      },
      get gone() {
        return self.destroyed || (self.mse?.lost ?? true);
      },
      get stageAhead() {
        const at = self.dual?.stagedAt ?? null;
        return at !== null && at + delay() > ends().head + 0.75;
      },
      get awaitedMs() {
        return self.mse?.readingHeldMs || (self.source.networkSilentMs?.() ?? 0);
      },
      yieldLink: (yielded, now) => {
        self.source.holdReadahead?.(yielded);
        if (now && self.source instanceof HttpByteSource) self.source.dropReadahead();
      },
      suspendOriginal: (suspended) => (self.dual?.active === "original" && self.mse?.holdReading(suspended)) || false,
      joinIndex: (session) => self.dual?.joinIndex(session, ends()) ?? null,
      warmReload: (session) => self.dual?.warmReload(session, ends()),
      toLight: async (session, reload, cancelled) => {
        const { mse, dual } = self;
        if (!mse || !dual) return false;
        const done = await mse.changeSource((at) => (cancelled?.() ? null : dual.toLight(session, at, reload)), reload);
        // Ce que l'original téléchargeait d'avance prendrait le lien que la version allégée attend.
        if (done) self.source.holdReadahead?.(true);
        return done;
      },
      stage: async (enough) => {
        const { dual } = self;
        if (!dual || !self.mse) return false;
        self.source.holdReadahead?.(false);
        if (self.trackBehind && !(await self.followTrack(ends().head - delay() + stageAheadS(self.mse.bufferedLead)))) return false;
        if (!self.mse) return false;
        const done = await dual.stage(ends().head - delay() + stageAheadS(self.mse.bufferedLead), enough);
        return done;
      },
      cancelStage: () => {
        self.dual?.cancelStage();
        if (self.dual?.active === "light") self.source.holdReadahead?.(true);
      },
      needsRebuild: (session) => {
        const now = codecFamily(self.buffered?.audioMimeType);
        const next = codecFamily(session ? session.audio?.mime : self.ownSound.mime);
        // Un son absent d'un côté n'est pas un codec qui change : c'est à qui choisit la version de la refuser.
        return isWebKit() && now !== "" && next !== "" && now !== next;
      },
      rebuild: (session, more) => self.rebuildOn(session, more),
      get headS() {
        return Math.max(0, (self.mse?.wantedHead ?? 0) - delay());
      },
      get track() {
        return self.audioTrack?.number ?? null;
      },
      soundOf: (number) => {
        const track = self.file.tracks.find((t) => t.number === number && t.type === "audio");
        return track ? self.soundOf(track) : null;
      },
      suspendLight: (suspended) => {
        if (suspended && self.dual?.active !== "light") return false;
        return self.mse?.holdReading(suspended) ?? false;
      },
      toOriginal: async () => {
        const { mse, dual } = self;
        // Tant que la version allégée n'est pas arrivée à l'image clé préparée, sa lecture n'est pas interrompue.
        if (!mse || !dual || !dual.originalFits(mse.ends)) return false;
        const done = await mse.changeSource((at) => dual.toOriginal(at));
        if (done) self.source.holdReadahead?.(false);
        return done;
      },
    };
  }

  get currentAudioTrack(): number | null {
    return this.audioTrack?.number ?? null;
  }

  /**
   * Ce que demande le passage à cette piste : `"rebuild"`, `"refused"`, ou `null` s'il n'y a rien
   * à faire (piste inconnue, déjà jouée, lecteur détruit).
   *
   * **Il n'y a plus qu'une façon de changer de piste : reconstruire le lecteur**, à la même
   * position, directement sur la nouvelle piste — l'appelant s'en charge. Il y en avait une
   * seconde jusqu'au 22/09/2026, « dans le tampon » : vider le son et le relire en gardant
   * l'image. Mesurée sur les trois moteurs, elle était plus lente (0,4 à 3,1 s en médiane, avec
   * des queues de plusieurs secondes, contre 0,05 à 0,35 s pour la reconstruction) et laissait sur
   * WebKit un décalage durable entre le son et l'image ; elle a été retirée.
   *
   * Refusé — un avertissement, la piste d'avant continue — sur un fichier sans index en cours de
   * film : voir `switchNeedsIndex`. Une demande, et non une question : c'est ici que le refus
   * est dit au spectateur, comme un saut refusé l'est par la source.
   */
  requestAudioTrack(trackNumber: number): "rebuild" | "refused" | null {
    const track = this.file.tracks.find((t) => t.number === trackNumber && t.type === "audio");
    if (!track || this.destroyed || track.number === this.audioTrack?.number) return null;
    // Jamais une reconstruction vers une piste que ce chemin ne porte pas : elle rouvrirait sur la
    // piste d'avant, et l'appelant la redemanderait — une boucle (23/09/2026). À lui de passer la
    // main (voir `canCarryAudio`).
    if (!playableAudio(track)) return "refused";
    if (this.switchNeedsIndex) {
      this.options.onWarning?.(playerWarning("noIndexAudio"));
      return "refused";
    }
    return "rebuild";
  }

  /**
   * Un changement de piste ici relirait le fichier depuis son début.
   *
   * La reconstruction rouvre à la position courante *par l'index*. Un fichier sans index n'a pas
   * de grappe à désigner — `clusterOffsetForTime` retombe sur la première —, et le film
   * reprendrait à zéro. Au tout début du film, en revanche, lire depuis le début *est* la bonne
   * réponse : même seuil qu'un saut refusé.
   */
  private get switchNeedsIndex(): boolean {
    return !reachable(this.remuxer.seekable, this.video.currentTime);
  }

  /**
   * Whether this path could carry that track's sound at all — asked *before* anything is touched.
   *
   * A codec this path cannot carry will not be carried on the next attempt either, so the caller
   * steps aside to a player that *can* carry it instead of rebuilding this one onto a refusal, or
   * telling the viewer their language is unavailable.
   */
  /**
   * « Améliorer les dialogues » aurait-il prise sur cette piste ? Oui si elle est déjà ré-encodée
   * (DTS, TrueHD… là où le navigateur ne les prend pas), ou si notre chaîne sait la décoder pour la
   * ré-encoder (`dialogueCanShape`). Non pour un Opus 5.1 copié : le menu le dit.
   */
  canShapeDialogue(trackNumber: number): boolean {
    const track = this.file.tracks.find((t) => t.number === trackNumber && t.type === "audio");
    if (!track) return true;
    return audioDelivery(track) === "transcode" || dialogueCanShape(track);
  }

  canCarryAudio(trackNumber: number): boolean {
    const track = this.file.tracks.find((t) => t.number === trackNumber && t.type === "audio");
    // An unknown number is not a codec refusal: let the usual path answer it.
    return track ? playableAudio(track) : true;
  }

  get currentSubtitleTrack(): number | null {
    return this.currentSubtitle;
  }

  /**
   * Scanned in place, on purpose.
   *
   * This is asked several times a second while a film plays. Filtering to the chosen track first
   * allocated a fresh array of every line held, every time — and handed it to a helper that
   * prunes its argument as it goes, so the pruning was thrown away with the copy. A direct scan
   * allocates nothing and does not care that seeking leaves the lines out of order.
   */
  /**
   * Où l'horloge du lecteur se tient par rapport à celle du fichier.
   *
   * Les lignes du conteneur sont déjà posées sur l'horloge du lecteur ; un fichier de sous-titres
   * à côté du film, lui, est daté sur celle du fichier, et lu tel quel il arrivait d'autant en
   * avance — un quart de seconde sur un film HEVC (23/09/2026).
   */
  get presentationDelay(): number {
    return this.mse?.presentationDelay ?? 0;
  }

  /** La tête de lecture sur l'horloge du fichier, en ms : là où le magasin recentre ce qu'il garde. */
  private get fileMs(): number {
    return (this.video.currentTime - this.presentationDelay) * 1000;
  }

  private takeStyled(blocks: StyledBlock[]): void {
    if (this.styled) return this.styled.add(blocks, this.fileMs);
    this.styledEarly.push(...blocks);
    for (const block of blocks) this.styledEarlyChars += block.data.length;
    while (this.styledEarly.length > MAX_EARLY_STYLED || this.styledEarlyChars > MAX_EARLY_STYLED_CHARS) this.styledEarlyChars -= this.styledEarly.shift()!.data.length;
  }

  private styledStore(): Promise<StyledStore> {
    this.styledLoading ??= import("./styledStore").then(({ StyledStore }) => {
      const store = new StyledStore();
      store.add(this.styledEarly, this.fileMs);
      this.styledEarly = [];
      this.styledEarlyChars = 0;
      if (!this.destroyed) this.styled = store;
      return store;
    });
    return this.styledLoading;
  }

  /**
   * Une piste ASS/SSA telle que le fichier l'écrit — en-tête, blocs entiers, polices jointes — pour un moteur qui dessine
   * son style (l'entrée `@lk59/lumen-core/ass`). `null` : piste absente, pas en ASS/SSA, ou en-tête vide ou démesuré ;
   * l'hôte garde alors le texte de `subtitleAt`. Ne change ni la piste choisie ni ce que `subtitleAt` rend.
   */
  async styledSubtitles(track: number): Promise<StyledSubtitleFeed | null> {
    const entry = this.remuxer.subtitleTracks().find((t) => t.number === track);
    const header = entry?.codecPrivate;
    if (this.destroyed || !entry || !isStyledCodec(entry.codecId) || !header || header.length === 0 || header.length > MAX_STYLED_HEADER_BYTES) return null;
    const store = await this.styledStore();
    if (this.destroyed) return null;
    return store.feed(track, entry.codecId, new TextDecoder().decode(header), () => this.presentationDelay, async (limits, signal) => {
      if (this.destroyed) throw new Error("lecture détruite");
      // Un morceau à part lui aussi : qui ne dessine pas le style ne le télécharge pas.
      const { DEFAULT_FONT_LIMITS, readAttachedFonts } = await import("./attachedFonts");
      return readAttachedFonts(this.source, this.file, { forEachChild, readElementAt }, { ...DEFAULT_FONT_LIMITS, ...limits }, signal);
    });
  }

  /**
   * `track` absent : la piste choisie. Donnée : une autre piste du fichier — le second sous-titre
   * (DECISIONS.md §87), lu dans les mêmes lignes déjà en mémoire (toutes les pistes texte sont
   * recueillies d'un seul passage), sans rien changer au filtre de la piste choisie.
   */
  subtitleAt(seconds: number, track: number | null = this.currentSubtitle): string | null {
    if (track === null) return null;
    return simultaneousText(
      this.cues.filter((cue) => cue.track === track && cue.startSeconds <= seconds && seconds <= cue.endSeconds)
    );
  }

  /**
   * Changing subtitles is a change of filter and nothing else.
   *
   * Every text track's lines are already in hand, so there is nothing to fetch and nothing to
   * disturb. Re-reading the file for the newly chosen track — which is what this did first —
   * meant re-appending media the browser had already played, and it catches that up at speed:
   * choosing a subtitle came with a second of fast-forward before playback settled.
   */
  selectSubtitleTrack(trackNumber: number | null): void {
    this.currentSubtitle = trackNumber;
  }

  /**
   * Voir `MseSource.openingHold` : ce que l'hôte attend avant `play()` à une ouverture depuis le
   * début (26/10/2026), ou `null` — sans source aussi : il n'y a alors rien à retenir.
   */
  openingHold(): Promise<void> | null {
    return this.mse?.openingHold() ?? null;
  }

  /** See MseSource.lost: the platform took the source, and only a rebuild brings it back. */
  /** Voir `MseSource.seekPending`. Faux sans source : il n'y a alors rien en cours. */
  get seekPending(): boolean {
    return this.reopening !== null && this.heldAt !== null ? true : (this.mse?.seekPending ?? false);
  }

  get lost(): boolean {
    return this.mse?.lost ?? false;
  }

  /** Voir `MseSource.reclaimed` : perdue sans échec de décodage. */
  get reclaimed(): boolean {
    return this.mse?.reclaimed ?? false;
  }

  /** Voir `MseSource.seekPathFor` : comment le saut vers cette cible a été servi, pour la ligne `seek`. */
  seekPathFor(target: number): SeekServed | null {
    return this.mse?.seekPathFor(target) ?? null;
  }

  /** Voir `MseSource.nextKeyframeAfter` : où rouvrir au-delà d'un passage qui a tué la source deux fois. */
  nextKeyframeAfter(playerSeconds: number): number | null {
    return this.mse?.nextKeyframeAfter(playerSeconds) ?? null;
  }

  /** Voir `MseSource.lossReport` : ce que la ligne `rebuild` dit de la perte. */
  lossReport(): Record<string, unknown> {
    return this.mse?.lossReport() ?? {};
  }

  get position(): number {
    return this.heldAt ?? this.mse?.position ?? 0;
  }

  seek(seconds: number): Promise<void> {
    // Une source en train de s'ouvrir n'a pas encore ses tampons : ce qu'un saut y lirait serait perdu.
    // Le dernier demandé l'emporte ; si la réouverture échoue, l'hôte reprend à cette place.
    if (this.reopening) {
      this.heldAt = seconds;
      return this.reopening.then(() => {
        const target = this.heldAt;
        if (!this.mse || target === null) return;
        this.heldAt = null;
        return this.mse.seekFromHost(target);
      });
    }
    return this.mse?.seekFromHost(seconds) ?? Promise.resolve();
  }

  /** Le pire écart d'horloge du son ré-encodé, `null` quand le son est copié — voir `Remuxer.audioTiming`. */
  /** Reprises, poussées, barreaux gravis et évictions sur la séance, pour la ligne `stop` — voir `MseSource.recoveryFacts`. */
  recoveryFacts(): RecoveryFacts | null {
    return this.mse?.recoveryFacts ?? null;
  }

  audioTiming(): { sourceMs: number; encoderMs: number } | null {
    return this.remuxer.audioTiming();
  }

  /** Le son qui commence après l'image, et ce que ce pipeline en a fait — voir `Remuxer.audioLeadGap` (§148). */
  audioLeadGap(): AudioLeadGap | null {
    return this.remuxer.audioLeadGap();
  }

  get diagnostics(): Record<string, string> {
    const remux = this.remuxer.diagnostics();
    return {
      Chemin: NATIVE_PATH,
      Décodage: "matériel, par le navigateur",
      Vidéo: `${this.videoTrack.codecId} ${this.videoTrack.video?.width ?? "?"}×${this.videoTrack.video?.height ?? "?"}`,
      Audio: this.audioTrack ? `${this.audioTrack.codecId} ${this.audioTrack.audio?.channels ?? "?"} canaux` : "aucune",
      // Worth stating plainly: on this path the sound is the one thing that may not be the
      // file's own bytes, and knowing which of the two is happening explains everything else.
      // A codec string is what the container says; a name is what a reader needs.
      "Traitement audio": remux.transcodedCodec
        ? `décodé puis ré-encodé en ${remux.transcodedCodec.startsWith("mp4a") ? "AAC" : remux.transcodedCodec === "opus" ? "Opus" : remux.transcodedCodec}`
        : "copié tel quel",
      "Décalage de présentation": `${(remux.presentationDelaySeconds * 1000).toFixed(0)} ms`,
      "Images recalées": String(remux.clampedSamples),
      Index: `${this.remuxer.videoCuePoints} points vidéo / ${this.file.cues.length}`,
      // The spans themselves, not one number derived from them. A single figure hid which range
      // it was measured against, and read as a large negative number while the player was in
      // fact working correctly on a range it had not been told about.
      ...(this.mse?.debug ?? {}),
      "Sous-titres en mémoire": String(this.cues.length),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.options.imageSubtitles?.detach(this);
    this.styled?.clear();
    this.styled = null;
    this.styledEarly = [];
    this.video.removeEventListener("timeupdate", this.keepAroundHead);
    this.video.removeEventListener("seeked", this.keepAroundHead);
    this.mse?.destroy();
    this.mse = null;
    this.dual?.close();
    // Releases the software decoder and the encoder, when the sound was going through both.
    this.remuxer.close();
    this.source.close();
  }
}
