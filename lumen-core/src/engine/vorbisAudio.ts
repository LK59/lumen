// Le Vorbis des vieux WebM et MKV : décodé par l'AudioDecoder du navigateur, puis ré-encodé comme le MP3.
//
// MediaSource ne prend le Vorbis que dans un WebM, et ce moteur écrit du MP4 : la piste ne se copie donc jamais. Aucun décodeur
// n'est livré pour lui ; un navigateur qui ne le décode pas garde le refus d'avant. Tout ce que le Vorbis a de particulier est ici :
// le décodeur commun (`webCodecsOpener`, ownAudio.ts) n'en sait rien.
import type { DemuxedAudioPacket, PacketDecoder, RawFrame } from "./audioDemux";
import type { MatroskaTrack } from "./matroska";
import { isWebKit } from "../support/webkitEngine";

/**
 * La réponse du navigateur, par en-tête de piste. Le choix des pistes est synchrone et la question ne l'est pas : elle est posée
 * avant lui (`primeAudioDelivery`). Sans cette réponse, un Vorbis illisible serait choisi à la place d'un AAC du même fichier, et
 * toute l'ouverture échouerait.
 */
const answers = new WeakMap<Uint8Array, boolean>();

export async function askVorbis(track: MatroskaTrack): Promise<void> {
  const description = track.codecPrivate;
  if (track.codecId !== "A_VORBIS" || !description || answers.has(description)) return;
  const Decoder = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder;
  const config = { codec: "vorbis", description, sampleRate: track.audio?.sampleRate ?? 48000, numberOfChannels: track.audio?.channels ?? 2 };
  const answer = await Decoder?.isConfigSupported(config).catch(() => null);
  answers.set(description, answer?.supported === true);
}

/**
 * Mono et stéréo partout ; le 3.0 et le 5.1 hors WebKit seulement. Leur ordre de sortie est le standard (L R C LFE Ls Rs) sur Chromium
 * 161 et Firefox 162, mesuré contre ffmpeg avec un ton par canal (29/12/2026) ; rien ne l'a mesuré sur Safari.
 */
export function vorbisTranscodable(track: MatroskaTrack): boolean {
  if (!track.codecPrivate || answers.get(track.codecPrivate) !== true) return false;
  const channels = track.audio?.channels ?? 2;
  return channels <= 2 || ((channels === 3 || channels === 6) && !isWebKit());
}

/**
 * De combien commencer avant l'instant voulu, en secondes. Chaque bloc Vorbis se recouvre avec le précédent : le premier paquet
 * donné à un décodeur ne rend rien, et sans cette avance un saut perdait jusqu'à un bloc (8192 échantillons au plus, 186 ms à 44,1 kHz).
 */
export const VORBIS_LEAD_S = 0.2;

/** L'écart le plus long entre deux paquets qui se suivent : la moitié du plus grand bloc, en échantillons. Au-delà, un trou. */
const MAX_STEP = 4096;

type Opener = (onFrame: (frame: RawFrame) => void, onError: (error: unknown) => void) => Promise<PacketDecoder>;

/**
 * Le décodeur commun, nourri comme le Vorbis le demande.
 *
 * - **Le premier paquet ne rend aucun son**, et Chromium donne son instant au suivant : le son partait en avance d'un bloc, 21 ms à
 *   48 kHz. Il est donc retenu jusqu'au deuxième, dont il porte l'instant : celui du premier son.
 * - **Un trou dans la piste** : Chromium compte ses échantillons sans relire l'instant des paquets, et le son restait en avance de la
 *   durée du trou (808 ms mesurées). Un décodeur neuf repart de l'instant du paquet qui suit.
 */
export function vorbisOpener(open: Opener, sampleRate: number): Opener {
  return async (onFrame, onError) => {
    let decoder = await open(onFrame, onError);
    let first: DemuxedAudioPacket | null = null;
    let previous: number | null = null;
    const restart = async () => {
      await decoder.flush();
      decoder.close();
      decoder = await open(onFrame, onError);
      previous = null;
      first = null;
    };
    return {
      decode: async (packet) => {
        if (previous !== null && packet.timestamp - previous > MAX_STEP / sampleRate + 0.01) await restart();
        const starts = previous === null;
        previous = packet.timestamp;
        if (starts) {
          first = packet;
          return;
        }
        if (first) {
          await decoder.decode({ ...first, timestamp: packet.timestamp });
          first = null;
        }
        await decoder.decode(packet);
      },
      // Un silence dans la piste, ou sa fin : ce qui suit recommence.
      flush: restart,
      close: () => decoder.close(),
    };
  };
}
