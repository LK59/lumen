// Le son qui commence après l'image — et le silence qui comble l'écart (DECISIONS.md §148).
//
// Un film, iPhone, 12/11/2026 : l'image tamponnée dès 1,4 s, le son seulement dès 30,2 s. La
// piste AC-3 du fichier n'a aucun bloc avant 30 s (ffprobe : premier paquet à 30,000 s, alors que
// le conteneur annonce un début à 0). Or une MediaSource ne joue un instant que si *tous* ses
// tampons l'ont — l'élément ne voit que l'intersection — : rien de lisible sous la tête, une reprise
// au même endroit, le tampon audio de WebKit qui déborde à force d'avance, le lecteur serveur, qui
// échoue à son tour. Sous quinze secondes d'écart, l'atterrissage (`landingFor`) posait la tête au
// début du son : le film démarrait, mais sautait ses premières secondes d'image. 44 films ici au
// recensement du 12/11/2026, presque toujours une VF plus courte en tête que la VO (un film :
// VF à 24 s, VO à 0,02 s ; un film : VF à 11,8 s, VO à −0,005 s).
//
// La réponse est celle d'un lecteur de fichier : jouer l'image, muette, jusqu'au premier son. Le
// silence passe par le ré-encodage existant (`audioTranscode.ts`), parce que c'est le seul endroit
// où l'on sait en fabriquer dans n'importe quel codec : du PCM nul donné à l'encodeur avant le
// premier bloc décodé. Des trames silencieuses écrites à la main dans le codec copié — une trame
// AAC-LC se fabrique, une trame AC-3 ou E-AC-3 beaucoup moins, et aucun navigateur n'en encode —
// auraient été un pari sur le décodeur de quelqu'un d'autre, invérifiable ici.

import type { MatroskaFile } from "./matroska";
import type { DecodedAudio } from "./softwareAudio";

/**
 * L'écart, en secondes, au-delà duquel le son « commence après l'image ».
 *
 * En dessous, rien ne change : l'atterrissage pose la tête sur le premier instant commun, ce qui
 * saute au pire une demi-seconde d'image — d'ordinaire du noir —, et les écarts ordinaires vivent
 * là : une VO à 20 ms de l'image (un film), une trame audio de 21 ou 32 ms, les 200 ms de
 * présentation d'une image réordonnée. Au-dessus, le recensement du 12/11/2026 (931 films) trouve 63
 * pistes de 0,59 à 30 s, dont une quinzaine à 1,00 s tout rond (un film) : la moitié de ces pistes
 * ne perdaient qu'une ou deux secondes d'ouverture, et paient désormais un ré-encodage pour les
 * rendre — DECISIONS.md §148 dit le compte, et que ce nombre est le seul réglage à toucher.
 *
 * **Deux secondes** (choix du 12/11/2026, à la relecture) : sous ce seuil, l'atterrissage n'enjambe qu'une ou
 * deux secondes d'ouverture — presque toujours du noir —, et ré-encoder tout le film pour les rendre coûtait
 * plus (une génération de perte, le décodeur sur l'appareil) que ce qu'il rendait. Au-dessus, le film ne
 * démarrait plus du tout (un film, 30 s) ou sautait ses premières secondes d'image (un film, 11,8 s).
 */
export const AUDIO_LEAD_GAP_SECONDS = 2;

/** Ce que le lecteur a fait d'un son en retard : comblé, ou enjambé comme avant (piste qu'on ne sait pas décoder). */
export type AudioGapAction = "silence" | "enjambé";

export interface AudioLeadGap {
  /** L'écart mesuré, en secondes — ou retenu par la page (`rememberLeadGap`) quand ce pipeline s'ouvre au-delà. */
  gapS: number;
  action: AudioGapAction;
}

/**
 * **La décision** : l'écart entre le premier instant de l'image et le premier son de la piste, s'il
 * dépasse le seuil — sinon `null`, et rien ne change. Une seule fonction, appelée à l'ouverture
 * (`Remuxer.open`, sonde de la piste copiée), par le transcodeur à chaque saut (`withLeadSilence`)
 * et pour le journal : jamais une seconde copie de la règle.
 *
 * Un son qui arrive *avant* l'image (le bloc audio rangé devant l'image clé, le cas courant) n'est
 * pas un trou.
 */
export function audioLeadGapSeconds(videoStartSeconds: number, firstAudioSeconds: number): number | null {
  const gap = firstAudioSeconds - videoStartSeconds;
  return gap > AUDIO_LEAD_GAP_SECONDS ? gap : null;
}

/**
 * Les pistes de ce fichier dont on a vu, sur cette page, que le son commence tard.
 *
 * Une reprise ou un changement de piste au-delà du trou ouvre un pipeline qui n'en voit rien — la
 * sonde ne lit que là où la lecture commence, jamais la tête du fichier (des mégaoctets sur un
 * téléphone en itinérance). Copiée, la piste ne pourrait plus combler le trou si le spectateur
 * revenait au début. Retenue ici dès qu'un pipeline l'a vu, elle reste ré-encodée pour toute la
 * page. L'en-tête analysé est gardé et rendu tel quel d'une ouverture à l'autre
 * (`rememberedHeaders`) : la clé est cet objet, et l'entrée part avec lui.
 */
const lateTracks = new WeakMap<MatroskaFile, Map<number, number>>();

export function rememberLeadGap(file: MatroskaFile, trackNumber: number, gapS: number): void {
  let tracks = lateTracks.get(file);
  if (!tracks) lateTracks.set(file, (tracks = new Map()));
  // Le plus grand vu : mesuré depuis une image clé plus proche du début, il dit mieux le trou de tête.
  tracks.set(trackNumber, Math.max(gapS, tracks.get(trackNumber) ?? 0));
}

/** L'écart retenu pour cette piste, ou `undefined` si aucun pipeline de la page ne l'a vu. */
export function rememberedLeadGap(file: MatroskaFile, trackNumber: number): number | undefined {
  return lateTracks.get(file)?.get(trackNumber);
}

/**
 * Les pistes **copiées** dont on a vu, sur cette page, que le son s'arrête bien avant l'image
 * (24/12/2026) : le pipeline suivant les ré-encode, seul moyen de remplir la fin muette. Même clé et
 * même durée de vie que `lateTracks`, tenue à part : elle ne dit rien d'un son en retard, que la
 * ligne `start` rapporte.
 */
const shortTracks = new WeakMap<MatroskaFile, Set<number>>();

export function rememberShortTrack(file: MatroskaFile, trackNumber: number): void {
  let tracks = shortTracks.get(file);
  if (!tracks) shortTracks.set(file, (tracks = new Set()));
  tracks.add(trackNumber);
}

export function rememberedShortTrack(file: MatroskaFile, trackNumber: number): boolean {
  return shortTracks.get(file)?.has(trackNumber) === true;
}

/** Combien d'images de silence par bloc : ~85 ms à 48 kHz, la taille d'un bloc décodé ordinaire. */
const SILENCE_BLOCK_FRAMES = 4096;

/**
 * Le retard d'un bloc sur le son déjà remis au-delà duquel il y a un trou à combler (24/12/2026).
 *
 * Sous la plus courte trame des codecs décodés ici (DTS, 10,7 ms), pour qu'une seule trame perdue
 * soit vue ; au-dessus de l'arrondi à la milliseconde des instants Matroska et des 2 ms que
 * `contiguousAudio` tolère, pour qu'une piste continue ne reçoive jamais un échantillon de silence.
 */
const HOLE_TOLERANCE_S = 0.008;

/** Du silence de `from` à `until`, arrondi une fois sur le total ; rend l'instant où il finit. */
async function* silence(from: number, until: number, channels: number, rate: number): AsyncGenerator<DecodedAudio, number> {
  const total = Math.round((until - from) * rate);
  // Des plans nuls partagés par tous les blocs pleins : l'encodeur ne fait que les lire.
  const full = Array.from({ length: channels }, () => new Float32Array(SILENCE_BLOCK_FRAMES));
  for (let done = 0; done < total; done += SILENCE_BLOCK_FRAMES) {
    const frames = Math.min(SILENCE_BLOCK_FRAMES, total - done);
    yield {
      planes: frames === SILENCE_BLOCK_FRAMES ? full : full.map(() => new Float32Array(frames)),
      sampleRate: rate,
      timestampSeconds: from + done / rate,
    };
  }
  return from + total / rate;
}

/**
 * Le décodé à partir de `fromSeconds`, le silence qui manque mis à sa place — devant le premier son
 * quand il arrive plus tard que le seuil, et dans chaque trou de la piste — ; sinon le flux du
 * décodeur, bloc pour bloc, les mêmes objets.
 *
 * Le silence de tête va de `fromSeconds` (le début de l'image du segment, que le remultiplexeur donne
 * au transcodeur à chaque saut) jusqu'au premier bloc réel, au nombre d'images près : arrondi une fois
 * sur le total, il finit à moins d'un demi-échantillon de ce bloc, et l'encodeur, qui compte ses
 * échantillons, enchaîne le vrai son sans trou ni recouvrement. Mêmes plans et même fréquence que
 * ce premier bloc — ce que le décodeur rend vraiment, pas ce que l'en-tête annonçait. Produit au
 * fil de la demande : trente secondes de 5.1 d'un coup, ce seraient 35 Mo de zéros.
 *
 * **Les trous du milieu** (24/12/2026) : montage de doublage, bloc perdu ou refusé. Ils passaient tels
 * quels, et l'encodeur, qui compte ses échantillons, rendait tout le son d'après en avance de la
 * durée du trou, jusqu'au saut suivant. Mesurés de la même façon que lui : contre le compte de ce qui
 * lui a été remis (`clock`), jamais d'un bloc au suivant — un horodatage bousculé qui recule puis
 * revient ne s'additionne pas.
 *
 * **La fin d'une piste plus courte que l'image** : le lecteur de paquets rend alors un bloc sans une
 * image, « rien jusqu'ici » (`silentUntil`, `SilenceWatch`), changé ici en silence. Un vrai bloc
 * arrivé après coup, sous ce silence-là, n'est gardé que pour ce qui en dépasse.
 *
 * Au début du fichier, le premier bloc réel se fait attendre le temps de lire le trou (8 Mo pour
 * un film) : ces octets sont ceux que l'image lira juste après (cache de `HttpByteSource`).
 */
export async function* withLeadSilence(
  decoded: AsyncGenerator<DecodedAudio>,
  fromSeconds: number,
  onGap?: (gapS: number) => void,
  /** Un trou du milieu, comblé : son début et sa durée. */
  onHole?: (atSeconds: number, holeS: number) => void
): AsyncGenerator<DecodedAudio> {
  /** Où finit ce qui a été remis, en comptant ses échantillons ; null avant le premier. */
  let clock: number | null = null;
  /** Aucun vrai son encore : le silence remis est celui de la tête. */
  let leading = true;
  /** Le silence vient d'une annonce (`silentUntil`) : un bloc en retard peut tomber dessous. */
  let announced = false;
  // Fermé quoi qu'il arrive : un saut ferme ce générateur (`AudioTranscoder.seekTo`) pendant qu'il
  // rend du silence, et le flux du décodeur, suspendu derrière, serait resté ouvert.
  try {
    for (;;) {
      const next = await decoded.next();
      if (next.done) return;
      let block = next.value;
      const rate = block.sampleRate;
      let frames = block.planes[0]?.length ?? 0;
      const at = block.timestampSeconds;

      if (frames === 0) {
        const start: number = Math.max(clock ?? fromSeconds, fromSeconds);
        if (at <= start) continue;
        clock = yield* silence(start, at, block.planes.length, rate);
        announced = true;
        continue;
      }

      if (leading) {
        leading = false;
        const gap = audioLeadGapSeconds(fromSeconds, at);
        if (gap !== null) onGap?.(gap);
        if (clock === null) clock = gap !== null ? yield* silence(fromSeconds, at, block.planes.length, rate) : at;
      }

      const hole: number = at - clock!;
      if (hole > HOLE_TOLERANCE_S) {
        if (!announced) onHole?.(clock!, hole);
        clock = yield* silence(clock!, at, block.planes.length, rate);
      } else if (announced && hole < -HOLE_TOLERANCE_S) {
        const covered = Math.round(-hole * rate);
        if (covered >= frames) continue;
        block = { ...block, planes: block.planes.map((plane) => plane.subarray(covered)), timestampSeconds: clock! };
        frames -= covered;
      }
      announced = false;
      yield block;
      clock = clock! + frames / rate;
    }
  } finally {
    await decoded.return?.(undefined);
  }
}

/** Les champs de la ligne `start` pour un fichier à trou — rien pour les autres, dont la ligne ne change pas. */
export function audioLeadGapFields(gap: AudioLeadGap | null | undefined): Record<string, unknown> {
  if (!gap) return {};
  return { audioLeadGapS: Math.round(gap.gapS * 10) / 10, audioGap: gap.action };
}
