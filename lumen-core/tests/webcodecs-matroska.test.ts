import { describe, it, expect } from "vitest";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { parseMatroska, clusterOffsetForTime, parseBlock, parseTagDuration } from "@lumen/engine/matroska";
import { keptRangeAt } from "@lumen/engine/matroska";
import { SampleReader } from "@lumen/engine/sampleReader";
import { readElementId, readVarSize, readVarInt } from "@lumen/engine/ebml";

// ---------------------------------------------------------------------------
// A tiny Matroska writer, so the demuxer is tested against bytes laid out the
// way a real muxer lays them out rather than against a mock of itself.
// ---------------------------------------------------------------------------

function vint(value: number, width = 0): Uint8Array {
  let w = width;
  if (!w) {
    w = 1;
    while (value >= 2 ** (7 * w) - 1 && w < 8) w++;
  }
  const out = new Uint8Array(w);
  let v = value;
  for (let i = w - 1; i >= 0; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (w - 1);
  return out;
}

function idBytes(id: number): Uint8Array {
  const parts: number[] = [];
  let v = id;
  while (v > 0) {
    parts.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(parts);
}

function el(id: number, payload: Uint8Array): Uint8Array {
  const head = idBytes(id);
  const size = vint(payload.length);
  const out = new Uint8Array(head.length + size.length + payload.length);
  out.set(head, 0);
  out.set(size, head.length);
  out.set(payload, head.length + size.length);
  return out;
}

function uint(value: number, bytes = 1): Uint8Array {
  const out = new Uint8Array(bytes);
  let v = value;
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return out;
}

function f64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function simpleBlock(track: number, relative: number, isKey: boolean, data: Uint8Array): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = 0x80 | track;
  new DataView(header.buffer).setInt16(1, relative);
  header[3] = isKey ? 0x80 : 0x00;
  return el(0xa3, concat(header, data));
}

const CODEC_PRIVATE = new Uint8Array([1, 2, 3, 4]);

/** An element whose size is written as "unknown" — what a live muxer writes for a cluster. */
function elUnknownSize(id: number, payload: Uint8Array): Uint8Array {
  return concat(idBytes(id), new Uint8Array([0xff]), payload);
}

function buildFile(options: { video?: Uint8Array; unknownSizeClusters?: boolean; cueShift?: number; linkedSeekHead?: boolean; codecPrivate?: Uint8Array; cue1Raw?: Uint8Array } = {}): Uint8Array {
  const cluster = options.unknownSizeClusters ? elUnknownSize : el;
  const ebmlHeader = el(0x1a45dfa3, el(0x4286, uint(1)));

  const info = el(
    0x1549a966,
    concat(el(0x2ad7b1, uint(1_000_000, 4)), el(0x4489, f64(12_000))) // 1ms ticks x 12000 = 12s
  );

  const videoTrack = el(
    0xae,
    concat(
      el(0xd7, uint(1)),
      el(0x83, uint(1)),
      el(0x86, new TextEncoder().encode("V_MPEGH/ISO/HEVC")),
      el(0x63a2, options.codecPrivate ?? CODEC_PRIVATE),
      el(0x88, uint(1)),
      el(0xe0, concat(
        el(0xb0, uint(1920, 2)),
        el(0xba, uint(1080, 2)),
        options.video ?? new Uint8Array(0),
        el(0x55b0, concat(el(0x55ba, uint(16)), el(0x55bb, uint(9)), el(0x55b2, uint(10))))
      ))
    )
  );
  const audioTrack = el(
    0xae,
    concat(
      el(0xd7, uint(2)),
      el(0x83, uint(2)),
      el(0x86, new TextEncoder().encode("A_EAC3")),
      el(0x22b59c, new TextEncoder().encode("fra")),
      el(0x536e, new TextEncoder().encode("VFF")),
      el(0xe1, concat(el(0xb5, f64(48000)), el(0x9f, uint(6))))
    )
  );
  const tracks = el(0x1654ae6b, concat(videoTrack, audioTrack));

  const cluster0 = cluster(
    0x1f43b675,
    concat(
      el(0xe7, uint(0)),
      simpleBlock(1, 0, true, new Uint8Array([0xaa])),
      simpleBlock(2, 0, true, new Uint8Array([0xbb])),
      simpleBlock(1, 40, false, new Uint8Array([0xcc]))
    )
  );
  const cluster1 = cluster(
    0x1f43b675,
    concat(el(0xe7, uint(5000, 2)), simpleBlock(1, 0, true, new Uint8Array([0xdd])))
  );

  // Laid out the way a real muxer lays a file out: a SeekHead first, then the header elements,
  // then the media, then the cue index at the very end. That ordering is the whole reason the
  // parser needs the SeekHead — a forward walk stops at the first cluster and would otherwise
  // never reach the index, leaving the file unseekable.
  //
  // Positions are written at a fixed width so that filling in the real values below cannot
  // change any element's length, which would invalidate the very offsets being computed.
  const cuesFor = (cluster0Position: number, cluster1Position: number) =>
    el(
      0x1c53bb6b,
      concat(
        el(0xbb, concat(el(0xb3, uint(0)), el(0xb7, concat(el(0xf7, uint(1)), el(0xf1, uint(cluster0Position, 6)))))),
        el(0xbb, concat(el(0xb3, uint(5000, 2)), el(0xb7, concat(el(0xf7, uint(1)), el(0xf1, options.cue1Raw ?? uint(cluster1Position, 6))))))
      )
    );
  const seekHeadFor = (cuesPosition: number) =>
    el(
      0x114d9b74,
      el(0x4dbb, concat(el(0x53ab, idBytes(0x1c53bb6b)), el(0x53ac, uint(cuesPosition, 6))))
    );

  // Le cas des outils qui réécrivent un en-tête trop grand pour sa place : le SeekHead du début ne
  // renvoie qu'à un second, en fin de fichier ; les pistes sont réécrites à la fin et leur ancienne
  // place vidée (`Void`). Ainsi sont faits trois épisodes d'une série (25/10/2026).
  if (options.linkedSeekHead) {
    const seek = (id: number, position: number) => el(0x4dbb, concat(el(0x53ab, idBytes(id)), el(0x53ac, uint(position, 6))));
    const headLength = el(0x114d9b74, seek(0x114d9b74, 0)).length;
    const voided = el(0xec, new Uint8Array(tracks.length));
    const c0 = headLength + info.length + voided.length;
    const c1 = c0 + cluster0.length;
    const cues = cuesFor(c0, c1);
    const cuesAt = c1 + cluster1.length;
    const tracksAt = cuesAt + cues.length;
    const tailAt = tracksAt + tracks.length;
    const payload = concat(
      el(0x114d9b74, seek(0x114d9b74, tailAt)),
      info,
      voided,
      cluster0,
      cluster1,
      cues,
      tracks,
      el(0x114d9b74, concat(seek(0x1c53bb6b, cuesAt), seek(0x1654ae6b, tracksAt)))
    );
    return concat(ebmlHeader, el(0x18538067, payload));
  }

  const seekHeadLength = seekHeadFor(0).length;
  const cluster0Position = seekHeadLength + info.length + tracks.length;
  const cluster1Position = cluster0Position + cluster0.length;
  const cuesPosition = cluster1Position + cluster1.length;

  const segmentPayload = concat(
    seekHeadFor(cuesPosition),
    info,
    tracks,
    cluster0,
    cluster1,
    // Un index écrit avant qu'on ne modifie l'en-tête : décalé de quelques octets (voir cueShift).
    cuesFor(cluster0Position - (options.cueShift ?? 0), cluster1Position - (options.cueShift ?? 0))
  );
  return concat(ebmlHeader, el(0x18538067, segmentPayload));
}

describe("EBML primitives", () => {
  it("reads element ids keeping their marker bit", () => {
    expect(readElementId(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 0)).toEqual({ value: 0x1a45dfa3, width: 4 });
    expect(readElementId(new Uint8Array([0xae]), 0)).toEqual({ value: 0xae, width: 1 });
  });

  it("reads sizes dropping theirs, and reports the unknown-size encoding as null", () => {
    expect(readVarSize(new Uint8Array([0x84]), 0)).toEqual({ value: 4, width: 1 });
    expect(readVarSize(new Uint8Array([0x40, 0x7f]), 0)).toEqual({ value: 127, width: 2 });
    expect(readVarSize(new Uint8Array([0xff]), 0)).toEqual({ value: null, width: 1 });
    expect(readVarSize(new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 0)?.value).toBeNull();
  });

  // Revue externe du 30/11/2026 : au-delà de 2^53 un nombre JavaScript ne tient plus chaque entier.
  it("refuses a size JavaScript cannot hold exactly, and keeps the largest it can", () => {
    expect(readVarSize(new Uint8Array([0x01, 0x20, 0, 0, 0, 0, 0, 0]), 0)).toBeNull(); // 2^53
    expect(readVarSize(new Uint8Array([0x01, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 0)).toEqual({
      value: Number.MAX_SAFE_INTEGER,
      width: 8,
    });
  });

  it("reads the signed variant used by lacing", () => {
    expect(readVarInt(new Uint8Array([0xbf]), 0)?.value).toBe(0); // 0x3f - 63
    expect(readVarInt(new Uint8Array([0x80]), 0)?.value).toBe(-63);
  });

  it("rejects a byte with no marker bit instead of guessing", () => {
    expect(readElementId(new Uint8Array([0x00, 0x00]), 0)).toBeNull();
  });
});

describe("parseMatroska", () => {
  const source = new MemoryByteSource(buildFile());

  // Duration is stored in TimestampScale ticks, not seconds. Asserting the raw number here is
  // what let a real 2-hour film report a duration of 7 176 362 seconds.
  it("converts the duration from timestamp ticks to seconds", async () => {
    const file = await parseMatroska(source);
    expect(file.timestampScaleNs).toBe(1_000_000);
    expect(file.durationSeconds).toBe(12);
  });

  it("reads both tracks with their codec configuration", async () => {
    const file = await parseMatroska(source);
    expect(file.tracks).toHaveLength(2);

    const video = file.tracks.find((t) => t.type === "video")!;
    expect(video.codecId).toBe("V_MPEGH/ISO/HEVC");
    expect(video.isDefault).toBe(true);
    expect(video.video).toMatchObject({ width: 1920, height: 1080 });
    // The colour metadata is what decides HDR handling later on.
    expect(video.video?.colour).toMatchObject({ transferCharacteristics: 16, primaries: 9, bitsPerChannel: 10 });
    // CodecPrivate configures the decoder, so it must survive as its own copy.
    expect(Array.from(video.codecPrivate ?? [])).toEqual([1, 2, 3, 4]);

    const audio = file.tracks.find((t) => t.type === "audio")!;
    expect(audio.codecId).toBe("A_EAC3");
    expect(audio.language).toBe("fra");
    /**
     * La vidéo de ce fichier ne déclare aucune langue — et l'absence est une valeur : Matroska
     * dit qu'elle vaut « eng ».
     *
     * Beaucoup de multiplexeurs s'y fient en ne l'écrivant pas sur la piste anglaise. Un film en
     * est un : sa piste française déclare `fre`, sa piste anglaise ne déclare rien. Nous rendions
     * `null`, donc un compte réglé sur l'anglais ne pouvait jamais être servi — la piste ne se
     * nommait pas — et le lecteur retombait sur le défaut du fichier, en français. Signalé le
     * 20/09/2026, après que le classement des pistes eut été corrigé : c'était la donnée d'entrée
     * qui manquait, pas la règle. Jellyfin applique déjà ce défaut sur le même fichier, et
     * l'écart entre nos deux lectures était le défaut lui-même.
     */
    expect(video.language).toBe("eng");
    expect(audio.name).toBe("VFF");
    expect(audio.audio).toMatchObject({ sampleRate: 48000, channels: 6 });
  });

  it("finds the cue index even though it sits after the media data", async () => {
    const file = await parseMatroska(source);
    expect(file.cues).toHaveLength(2);
    expect(file.cues.map((c) => c.timeUs)).toEqual([0, 5_000_000]);
  });

  it("picks the cue at or before the requested time", async () => {
    const file = await parseMatroska(source);
    expect(clusterOffsetForTime(file, 0)).toBe(file.cues[0].clusterOffset);
    expect(clusterOffsetForTime(file, 4_999_999)).toBe(file.cues[0].clusterOffset);
    expect(clusterOffsetForTime(file, 5_000_000)).toBe(file.cues[1].clusterOffset);
    expect(clusterOffsetForTime(file, 99_000_000)).toBe(file.cues[1].clusterOffset);
  });

  it("refuses a file that isn't Matroska rather than reading garbage as structure", async () => {
    await expect(parseMatroska(new MemoryByteSource(new Uint8Array([0, 1, 2, 3])))).rejects.toThrow();
  });
});

// Revue externe du 30/11/2026 : la taille d'un champ d'en-tête vient du fichier, et un fichier abîmé
// pouvait faire lire — et garder en mémoire — des gigaoctets d'un coup.
describe("un champ d'en-tête démesuré", () => {
  // Au-delà de 64 Mio, Tracks n'est plus lu d'un bloc mais champ par champ ; le champ lui-même, au-delà
  // de 16 Mio, n'est pas lu du tout. Aucune lecture ne dépasse donc 16 Mio.
  it("parses a Tracks past 64 MiB field by field, reads a field past 16 MiB as empty, and goes on", async () => {
    const inner = new MemoryByteSource(buildFile({ codecPrivate: new Uint8Array(64 * 1024 * 1024 + 1) }));
    let largest = 0;
    const source = {
      get size() {
        return inner.size;
      },
      read: (offset: number, length: number) => {
        largest = Math.max(largest, length);
        return inner.read(offset, length);
      },
      close: () => {},
    };
    const file = await parseMatroska(source);
    expect(largest).toBeLessThanOrEqual(16 * 1024 * 1024);
    const video = file.tracks.find((t) => t.type === "video")!;
    expect(video.codecPrivate?.length ?? 0).toBe(0);
    expect(video.video).toMatchObject({ width: 1920, height: 1080 });
    expect(file.tracks).toHaveLength(2);
  });

  it("keeps one at exactly 16 MiB", async () => {
    const file = await parseMatroska(new MemoryByteSource(buildFile({ codecPrivate: new Uint8Array(16 * 1024 * 1024) })));
    expect(file.tracks.find((t) => t.type === "video")!.codecPrivate?.length).toBe(16 * 1024 * 1024);
  });
});

describe("un SeekHead qui renvoie à un autre en fin de fichier", () => {
  // Les pistes réécrites à la fin, l'ancienne place vidée : le lecteur comme le contrôle d'intégrité
  // n'y trouvaient « aucune piste lisible », ffprobe et Jellyfin si (une saison d'une série, 25/10/2026).
  const linked = () => new MemoryByteSource(buildFile({ linkedSeekHead: true }));

  it("suit le renvoi : les pistes et l'index rangés à la fin sont trouvés", async () => {
    const file = await parseMatroska(linked());
    expect(file.tracks.map((t) => t.codecId)).toEqual(["V_MPEGH/ISO/HEVC", "A_EAC3"]);
    expect(file.cues.map((c) => c.timeUs)).toEqual([0, 5_000_000]);
    expect(file.durationSeconds).toBe(12);
  });

  it("lit les images aux positions de l'index suivi", async () => {
    const file = await parseMatroska(linked());
    const reader = new SampleReader(linked(), file, file.cues[1].clusterOffset);
    const first = await reader.next();
    expect([first?.trackNumber, first?.timestampUs, first?.isKey]).toEqual([1, 5_000_000, true]);
  });
});

describe("la taille d'affichage (24/12/2026)", () => {
  const display = concat(el(0x54b0, uint(2560, 2)), el(0x54ba, uint(1080, 2)));
  const read = async (video: Uint8Array) => (await parseMatroska(new MemoryByteSource(buildFile({ video })))).tracks[0].video!;

  it("est gardée quand elle dit le rapport des pixels", async () => {
    expect(await read(display)).toMatchObject({ displayWidth: 2560, displayHeight: 1080 });
    // Un rapport d'image (3), des marges nulles : elle vaut toujours.
    expect(await read(concat(display, el(0x54b2, uint(3)), el(0x54bb, uint(0))))).toMatchObject({ displayWidth: 2560 });
  });

  it("est oubliée quand elle est « inconnue », ou celle d'une image à recadrer", async () => {
    for (const misleading of [el(0x54b2, uint(4)), el(0x54bb, uint(140, 2)), el(0x54dd, uint(8))]) {
      expect((await read(concat(display, misleading))).displayWidth).toBeUndefined();
    }
  });
});

describe("SampleReader", () => {
  it("une lecture coupée au milieu d'une grappe reprend sans rien rendre deux fois (24/12/2026)", async () => {
    const bytes = buildFile();
    const inner = new MemoryByteSource(bytes);
    const file = await parseMatroska(inner);
    const whole = [];
    const reference = new SampleReader(inner, file, file.firstClusterOffset!);
    for (let s = await reference.next(); s; s = await reference.next()) whole.push([s.trackNumber, s.timestampUs]);
    // Chaque lecture de la source échoue une fois, l'une après l'autre.
    for (let failing = 1; failing < 40; failing++) {
      let reads = 0;
      const source = {
        size: inner.size,
        read: async (offset: number, length: number) => {
          if (++reads === failing) throw new Error("coupure");
          return inner.read(offset, length);
        },
        close: () => {},
      };
      const reader = new SampleReader(source, file, file.firstClusterOffset!);
      const seen = [];
      for (;;) {
        const s = await reader.next().catch(() => "coupure" as const);
        if (s === "coupure") continue;
        if (!s) break;
        seen.push([s.trackNumber, s.timestampUs]);
      }
      expect(seen).toEqual(whole);
    }
  });

  it("walks clusters in order, with timestamps scaled to microseconds", async () => {
    const source = new MemoryByteSource(buildFile());
    const file = await parseMatroska(source);
    const reader = new SampleReader(source, file, file.firstClusterOffset!);

    const samples = [];
    for (;;) {
      const s = await reader.next();
      if (!s) break;
      samples.push(s);
    }

    expect(samples.map((s) => [s.trackNumber, s.timestampUs, s.isKey])).toEqual([
      [1, 0, true],
      [2, 0, true],
      [1, 40_000, false],
      [1, 5_000_000, true],
    ]);
    expect(Array.from(samples[0].data)).toEqual([0xaa]);
  });

  /**
   * Des grappes de taille inconnue, comme les écrit un multiplexeur en direct.
   *
   * La lecture prenait la grappe suivante pour un enfant inconnu de la première, l'enjambait —
   * elle et toutes les autres —, puis sautait à la fin du segment : seule la première grappe était
   * lue (relevé le 23/09/2026).
   */
  it("lit chaque grappe d'un fichier aux tailles inconnues", async () => {
    const source = new MemoryByteSource(buildFile({ unknownSizeClusters: true }));
    const file = await parseMatroska(source);
    const reader = new SampleReader(source, file, file.firstClusterOffset!);

    const samples = [];
    for (;;) {
      const s = await reader.next();
      if (!s) break;
      samples.push(s);
    }
    expect(samples.map((s) => [s.trackNumber, s.timestampUs])).toEqual([
      [1, 0],
      [2, 0],
      [1, 40_000],
      [1, 5_000_000],
    ]);
  });

  it("resumes at a cue offset when seeking", async () => {
    const source = new MemoryByteSource(buildFile());
    const file = await parseMatroska(source);
    const reader = new SampleReader(source, file, file.firstClusterOffset!);

    reader.seekTo(clusterOffsetForTime(file, 5_000_000)!);
    const first = await reader.next();
    expect(first).toMatchObject({ trackNumber: 1, timestampUs: 5_000_000, isKey: true });
    expect(await reader.next()).toBeNull();
    expect(reader.exhausted).toBe(true);
  });
});

describe("parseBlock lacing", () => {
  // Lacing packs several frames into one block. Audio muxers use it; getting it wrong turns a
  // valid track into noise, which is why all three schemes are covered here.
  function laced(flags: number, body: number[]): Uint8Array {
    return concat(new Uint8Array([0x81, 0x00, 0x00, flags]), new Uint8Array(body));
  }

  it("returns a single frame when there is no lacing", () => {
    const out = parseBlock(laced(0x00, [1, 2, 3]), 0, 1_000_000, true, false);
    expect(out).toHaveLength(1);
    expect(Array.from(out[0].data)).toEqual([1, 2, 3]);
  });

  it("splits fixed lacing into equal frames", () => {
    const out = parseBlock(laced(0x04, [1, 0xaa, 0xbb]), 0, 1_000_000, true, false);
    expect(out.map((s) => Array.from(s.data))).toEqual([[0xaa], [0xbb]]);
  });

  it("splits Xiph lacing", () => {
    const out = parseBlock(laced(0x02, [1, 2, 0xaa, 0xbb, 0xcc]), 0, 1_000_000, true, false);
    expect(out.map((s) => Array.from(s.data))).toEqual([[0xaa, 0xbb], [0xcc]]);
  });

  it("splits EBML lacing", () => {
    const out = parseBlock(laced(0x06, [1, 0x82, 0xaa, 0xbb, 0xcc]), 0, 1_000_000, true, false);
    expect(out.map((s) => Array.from(s.data))).toEqual([[0xaa, 0xbb], [0xcc]]);
  });

  // Revue externe du 30/11/2026 : deux formes abîmées que le découpage acceptait. Le bloc revient
  // entier, comme pour tout autre laçage illisible.
  it("hands back a fixed lace whose payload does not divide evenly, rather than dropping bytes", () => {
    const out = parseBlock(laced(0x04, [1, 0xaa, 0xbb, 0xcc]), 0, 1_000_000, true, false);
    expect(out.map((s) => Array.from(s.data))).toEqual([[1, 0xaa, 0xbb, 0xcc]]);
  });

  it("hands back an EBML lace whose deltas reach a negative size, rather than reading backwards", () => {
    // Trois images : première taille 2, puis un écart de −63 (0x80) → taille −61.
    const out = parseBlock(laced(0x06, [2, 0x82, 0x80, 0xaa, 0xbb, 0xcc]), 0, 1_000_000, true, false);
    expect(out.map((s) => Array.from(s.data))).toEqual([[2, 0x82, 0x80, 0xaa, 0xbb, 0xcc]]);
  });

  it("gives every frame of a lace the same timestamp as its block", () => {
    const out = parseBlock(laced(0x04, [1, 0xaa, 0xbb]), 100, 1_000_000, true, false);
    expect(out.every((s) => s.timestampUs === 100_000)).toBe(true);
  });
});

describe("keptRangeAt", () => {
  const file = {
    segmentEnd: 10_000,
    cues: [0, 2, 4, 6, 8, 10].map((s, i) => ({ track: 1, timeUs: s * 1e6, clusterOffset: 1000 * i + 100 })),
  } as never;

  it("va de la grappe qui précède la tête (moins une seconde) à la première image clé quatre secondes plus loin", () => {
    // À 5 s : amorçage dès 4 s, donc la grappe de 4 s ; fin à la première image clé ≥ 9 s, soit 10 s.
    expect(keptRangeAt(file, 5, 1)).toEqual({ from: 2100, to: 5100 });
  });

  it("va jusqu'à la fin du fichier près de la fin, et ne dit rien sans index", () => {
    expect(keptRangeAt(file, 9, 1)).toEqual({ from: 4100, to: 10_000 });
    expect(keptRangeAt({ cues: [], segmentEnd: 1 } as never, 5)).toBeNull();
  });
});

// The Ferpect Crime, Oldboy (24/09/2026) : pas de durée dans l'en-tête, seulement dans les
// étiquettes des pistes. Sans elle, la barre suivait le chargement et aucun saut ne la dépassait.
describe("durée tirée des étiquettes", () => {
  it("lit la forme HH:MM:SS.nnnnnnnnn", () => {
    expect(parseTagDuration("01:38:33.628000000")).toBeCloseTo(5913.628, 3);
    expect(parseTagDuration("02:00:08.917000000\0")).toBeCloseTo(7208.917, 3);
    expect(parseTagDuration("n'importe quoi")).toBeNull();
    expect(parseTagDuration("00:00:00.000")).toBeNull();
  });

  const text = (value: string) => new TextEncoder().encode(value);
  const simpleTag = (name: string, value: string) => el(0x67c8, concat(el(0x45a3, text(name)), el(0x4487, text(value))));
  function withoutHeaderDuration(tags: Uint8Array | null) {
    const ebmlHeader = el(0x1a45dfa3, el(0x4286, uint(1)));
    const info = el(0x1549a966, el(0x2ad7b1, uint(1_000_000, 4)));
    const tracks = el(0x1654ae6b, el(0xae, concat(el(0xd7, uint(1)), el(0x83, uint(1)), el(0x86, text("V_MPEGH/ISO/HEVC")))));
    const cluster = el(0x1f43b675, concat(el(0xe7, uint(0)), simpleBlock(1, 0, true, new Uint8Array([0xaa]))));
    return concat(ebmlHeader, el(0x18538067, concat(info, tracks, tags ?? new Uint8Array(0), cluster)));
  }

  it("prend la plus longue des durées de piste quand l'en-tête n'en donne pas", async () => {
    const tags = el(
      0x1254c367,
      concat(
        el(0x7373, concat(simpleTag("BPS", "3000000"), simpleTag("DURATION", "01:38:33.628000000"))),
        el(0x7373, simpleTag("DURATION", "01:38:26.720000000"))
      )
    );
    const file = await parseMatroska(new MemoryByteSource(withoutHeaderDuration(tags)));
    expect(file.durationSeconds).toBeCloseTo(5913.628, 3);
  });

  it("reste inconnue sans en-tête ni étiquette", async () => {
    const file = await parseMatroska(new MemoryByteSource(withoutHeaderDuration(null)));
    expect(file.durationSeconds).toBeNull();
  });
});

// Trois films (24/09/2026) : un index décalé de 165 à 182 octets — l'en-tête
// modifié après le multiplexage sans que l'index suive. Chaque saut lisait au mauvais endroit, n'y
// trouvait pas de groupe d'images et concluait à la fin du fichier : 0 image.
describe("un index décalé", () => {
  it("est recalé sur les vrais groupes d'images", async () => {
    const good = await parseMatroska(new MemoryByteSource(buildFile()));
    const shifted = await parseMatroska(new MemoryByteSource(buildFile({ cueShift: 7 })));
    expect(shifted.cues.map((c) => c.clusterOffset)).toEqual(good.cues.map((c) => c.clusterOffset));
  });

  it("permet de nouveau de lire après un saut", async () => {
    const bytes = buildFile({ cueShift: 7 });
    const source = new MemoryByteSource(bytes);
    const file = await parseMatroska(source);
    const reader = new SampleReader(source, file, clusterOffsetForTime(file, 5_000_000, 1)!);
    const sample = await reader.next();
    expect(sample?.timestampUs).toBe(5_000_000);
  });

  it("ne touche pas à un index juste", async () => {
    const good = buildFile();
    const file = await parseMatroska(new MemoryByteSource(good));
    const reader = new SampleReader(new MemoryByteSource(good), file, clusterOffsetForTime(file, 5_000_000, 1)!);
    expect((await reader.next())?.timestampUs).toBe(5_000_000);
  });
});

// Audit externe du 04/12/2026 : un point d'index au-delà du segment ouvrait la lecture hors du
// fichier, prise pour une fin normale — le film s'arrêtait au saut, sans zone illisible.
describe("un point d'index hors du segment", () => {
  it("est écarté, et un saut à son instant repart du point juste d'avant", async () => {
    const bytes = buildFile({ cue1Raw: new Uint8Array(6).fill(0xff) });
    const source = new MemoryByteSource(bytes);
    const file = await parseMatroska(source);
    expect(file.cues.every((c) => c.clusterOffset < file.segmentEnd)).toBe(true);
    expect(file.cues).toHaveLength(1);
    const reader = new SampleReader(source, file, clusterOffsetForTime(file, 5_000_000, 1)!, { unreadable: "throw" });
    const times: number[] = [];
    for (let s = await reader.next(); s; s = await reader.next()) times.push(s.timestampUs);
    expect(times).toContain(5_000_000);
  });
});

// mkvmerge retirait d'office, jusqu'en 2011, les octets constants du début de chaque trame. Un film de la
// bibliothèque en vient : ses deux pistes AC-3 étaient muettes et son image faussée (18/12/2026).
describe("en-tête retiré des trames (ContentCompression, « header removal »)", () => {
  const AC3_SYNC = new Uint8Array([0x0b, 0x77]);

  function encoding(options: { algo?: number; settings?: Uint8Array; scope?: number; type?: number } = {}): Uint8Array {
    return el(0x6240, concat(
      ...(options.scope === undefined ? [] : [el(0x5032, uint(options.scope))]),
      ...(options.type === undefined ? [] : [el(0x5033, uint(options.type))]),
      el(0x5034, concat(
        ...(options.algo === undefined ? [] : [el(0x4254, uint(options.algo))]),
        el(0x4255, options.settings ?? AC3_SYNC)
      ))
    ));
  }

  /** Piste 1 sans encodage, piste 2 avec ; un bloc simple de chacune, un bloc lacé et un `BlockGroup` de la 2. */
  function fileWith(...encodings: Uint8Array[]): Uint8Array {
    const track = (n: number, extra: Uint8Array) =>
      el(0xae, concat(el(0xd7, uint(n)), el(0x83, uint(2)), el(0x86, new TextEncoder().encode("A_AC3")), extra));
    const laced = concat(new Uint8Array([0x82, 0, 32, 0x80 | 0x04, 1]), new Uint8Array([1, 2, 3, 4]));
    return concat(
      el(0x1a45dfa3, el(0x4286, uint(1))),
      el(0x18538067, concat(
        el(0x1549a966, el(0x2ad7b1, uint(1_000_000, 4))),
        el(0x1654ae6b, concat(track(1, new Uint8Array(0)), track(2, encodings.length ? el(0x6d80, concat(...encodings)) : new Uint8Array(0)))),
        el(0x1f43b675, concat(
          el(0xe7, uint(0)),
          simpleBlock(1, 0, true, new Uint8Array([7, 8])),
          simpleBlock(2, 0, true, new Uint8Array([9, 10])),
          el(0xa3, laced),
          el(0xa0, el(0xa1, new Uint8Array([0x82, 0, 64, 0, 5, 6])))
        ))
      ))
    );
  }

  async function framesOf(bytes: Uint8Array): Promise<string[]> {
    const source = new MemoryByteSource(bytes);
    const file = await parseMatroska(source);
    const reader = new SampleReader(source, file, file.firstClusterOffset!);
    const out: string[] = [];
    for (let s = await reader.next(); s; s = await reader.next()) out.push(`${s.trackNumber}:${[...s.data].join(",")}`);
    return out;
  }

  const UNTOUCHED = ["1:7,8", "2:9,10", "2:1,2", "2:3,4", "2:5,6"];

  it("le remet au début de chaque trame de sa piste, lacée ou en BlockGroup, et d'elle seule", async () => {
    expect(await framesOf(fileWith(encoding({ algo: 3 })))).toEqual(["1:7,8", "2:11,119,9,10", "2:11,119,1,2", "2:11,119,3,4", "2:11,119,5,6"]);
  });

  it("ne touche à rien sans encodage, ni pour un encodage qui n'est pas un en-tête retiré des trames", async () => {
    expect(await framesOf(fileWith())).toEqual(UNTOUCHED);
    expect(await framesOf(fileWith(encoding({})))).toEqual(UNTOUCHED); // zlib, la valeur par défaut
    expect(await framesOf(fileWith(encoding({ algo: 3, scope: 2 })))).toEqual(UNTOUCHED); // CodecPrivate seul
    expect(await framesOf(fileWith(encoding({ algo: 3, type: 1 })))).toEqual(UNTOUCHED); // chiffrement
    expect(await framesOf(fileWith(encoding({ algo: 3 }), encoding({})))).toEqual(UNTOUCHED); // deux, superposés
  });

  it("ignore un en-tête démesuré : sa taille vient du fichier", async () => {
    expect(await framesOf(fileWith(encoding({ algo: 3, settings: new Uint8Array(17) })))).toEqual(UNTOUCHED);
  });
});

/**
 * `FlagDefault` absent vaut 1 (24/12/2026) : ffmpeg ne l'écrit que pour dire 0. Pour les sous-titres,
 * seulement quand une piste de sous-titres du fichier l'écrit — voir `settleDefaultFlags`.
 */
describe("le drapeau « par défaut » absent", () => {
  const defaults = async (...tracks: [type: number, flag: number | null][]): Promise<boolean[]> => {
    const entries = tracks.map(([type, flag], i) =>
      el(0xae, concat(el(0xd7, uint(i + 1)), el(0x83, uint(type)), el(0x86, new TextEncoder().encode("X_TEST")), flag === null ? new Uint8Array(0) : el(0x88, uint(flag))))
    );
    const bytes = concat(
      el(0x1a45dfa3, el(0x4286, uint(1))),
      el(0x18538067, concat(
        el(0x1549a966, el(0x2ad7b1, uint(1_000_000, 4))),
        el(0x1654ae6b, concat(...entries)),
        el(0x1f43b675, concat(el(0xe7, uint(0)), simpleBlock(1, 0, true, new Uint8Array([7]))))
      ))
    );
    return (await parseMatroska(new MemoryByteSource(bytes))).tracks.map((t) => t.isDefault);
  };

  it("désigne la VO d'un fichier qui dit 0 sur la VF", async () => {
    expect(await defaults([1, null], [2, 0], [2, null])).toEqual([true, false, true]);
  });

  it("vaut pour les sous-titres d'un fichier qui se sert du drapeau, pas pour les autres", async () => {
    expect(await defaults([1, null], [17, 0], [17, null])).toEqual([true, false, true]);
    expect(await defaults([1, null], [17, null], [17, null])).toEqual([true, false, false]);
  });

  it("croit toujours ce qui est écrit", async () => {
    expect(await defaults([1, 1], [2, 0], [2, 1])).toEqual([true, false, true]);
  });
});
