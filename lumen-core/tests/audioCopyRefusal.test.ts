// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteAudioRefused, noteCodecCopy, noteCopyWorked, takeCopyRefusal, __testing } from "@lumen/engine/copyRefusal";
import { audioDelivery } from "@lumen/engine/remuxer";
import type { MatroskaTrack } from "@lumen/engine/matroska";

// Le navigateur dit prendre un AC-3, un E-AC-3 ou un FLAC, puis le refuse : une seule reprise, décodée ici — et
// seulement quand la panne désigne le son (29/12/2026).
const track = (codecId: string, channels = 6) => ({ number: 2, type: "audio", codecId, codecPrivate: null, audio: { channels, sampleRate: 48000 } }) as unknown as MatroskaTrack;
const REFUSED = "Error: Le navigateur a refusé une opération sur le tampon. (MediaSource ended, élément code 4, readyState 0, réseau 3)";
const failed = (said: string) => `source perdue (MediaSource closed, élément code 3 « ${said} », readyState 1, réseau 2)`;

beforeEach(() => vi.stubGlobal("ManagedMediaSource", { isTypeSupported: () => true }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  __testing.reset();
});

describe("une copie refusée malgré isTypeSupported", () => {
  it.each(["A_AC3", "A_EAC3", "A_FLAC"])("%s : tampon audio refusé, une seule reprise, la piste se décode", (codec) => {
    expect(audioDelivery(track(codec))).toBe("copy");
    noteCodecCopy(track(codec));
    noteAudioRefused();
    expect(takeCopyRefusal(REFUSED)).toBe(true);
    expect(takeCopyRefusal(REFUSED)).toBe(false);
    expect(audioDelivery(track(codec))).toBe("transcode");
    expect(audioDelivery(track(codec, 2))).toBe("copy");
    // Une page neuve du même build le sait encore ; un autre build redemande au navigateur.
    __testing.reset();
    expect(audioDelivery(track(codec))).toBe("transcode");
    const stored = JSON.parse(localStorage.getItem(__testing.REFUSALS_KEY)!);
    localStorage.setItem(__testing.REFUSALS_KEY, JSON.stringify({ ...stored, build: "un-autre" }));
    __testing.reset();
    expect(audioDelivery(track(codec))).toBe("copy");
  });

  it("le message du décodeur audio suffit à désigner le son", () => {
    noteCodecCopy(track("A_EAC3"));
    expect(takeCopyRefusal(failed("PIPELINE_ERROR_DECODE: Failed to send audio packet for decoding"))).toBe(true);
  });

  it("une panne vidéo, réseau, ou qui ne nomme personne n'entraîne rien", () => {
    for (const message of [failed("video decode error!"), failed("Media failed to decode"), REFUSED, "Failed to fetch", undefined]) {
      noteCodecCopy(track("A_EAC3"));
      expect(takeCopyRefusal(message)).toBe(false);
    }
    expect(audioDelivery(track("A_EAC3"))).toBe("copy");
  });

  it("après la première image, ou pour un AAC ordinaire et un Opus, rien n'est repris", () => {
    noteCodecCopy(track("A_AC3"));
    noteCopyWorked();
    noteAudioRefused();
    expect(takeCopyRefusal(REFUSED)).toBe(false);
    for (const codec of ["A_AAC", "A_OPUS"]) {
      noteCodecCopy(track(codec));
      noteAudioRefused();
      expect(takeCopyRefusal(REFUSED)).toBe(false);
    }
  });

  it("rien n'échoue : le stockage est lu une fois par page, jamais écrit", () => {
    const get = vi.spyOn(Storage.prototype, "getItem");
    const set = vi.spyOn(Storage.prototype, "setItem");
    for (let i = 0; i < 5; i++) audioDelivery(track("A_EAC3"));
    noteCodecCopy(track("A_EAC3"));
    noteCopyWorked();
    expect(get).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
  });
});
