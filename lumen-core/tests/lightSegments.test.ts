import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { firstVariantUrl, laneChunk, laneInit, readInit, readPlaylist, readSamples, segmentIndexAt, stretchFirst } from "../src/engine/lightSegments";

describe("les morceaux de Jellyfin", () => {
  it("lit la liste et trouve le segment d'une position", () => {
    const list = readPlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4?a=1"\n#EXTINF:3.003, nodesc\n0.mp4\n#EXTINF:3.003, nodesc\n1.mp4\n#EXT-X-ENDLIST', "http://h/x/main.m3u8");
    expect(list.init).toBe("http://h/x/init.mp4?a=1");
    expect(list.segments.map((s) => [s.url, s.at])).toEqual([["http://h/x/0.mp4", 0], ["http://h/x/1.mp4", 3.003]]);
    expect([0, 3, 3.003, 99].map((t) => segmentIndexAt(list.segments, t))).toEqual([0, 0, 1, 1]);
    expect(() => readPlaylist("#EXTM3U\n#EXTINF:3,\n0.ts", "http://h/")).toThrow();
    expect(firstVariantUrl("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmain.m3u8?b=2\n", "http://h/x/master.m3u8")).toBe("http://h/x/main.m3u8?b=2");
  });

  // Un film Dolby Vision arrêtait le labo sur iPhone (« piste dvh1 non prévue », 27/12/2026).
  it("lit l'en-tête Dolby Vision du moteur comme le HEVC qu'il est", () => {
    const hvcC = Uint8Array.from([1, 2, 0x20, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 153, 0xf0, 0, 0xfc, 0xfd, 0xfa, 0xfa, 0, 0, 0x0f, 0]);
    const entry = new Uint8Array(86 + 8 + hvcC.length);
    const v = new DataView(entry.buffer);
    v.setUint32(0, entry.length);
    entry.set(Buffer.from("dvh1"), 4);
    v.setUint32(86, 8 + hvcC.length);
    entry.set(Buffer.from("hvcC"), 90);
    entry.set(hvcC, 94);
    const info = { id: 1, kind: "video" as const, timescale: 24000, sampleEntry: entry, width: 3840, height: 2160, language: "und" };
    const lane = readInit(laneInit({ kind: "video", codec: "", mime: "", mediaStart: 0, info }, 10)).video!;
    expect(lane.info.timescale).toBe(24000);
    expect(lane.codec).toMatch(/^hvc1\.2\./);
  });

  it("réécrit chaque piste seule, décalée, sans toucher aux octets", () => {
    const file = new Uint8Array(readFileSync("tests/fixtures/mp4/d-fragmented.mp4"));
    const { video, audio } = readInit(file);
    for (const lane of [video, audio]) {
      if (!lane) continue;
      const before = readSamples(file, lane);
      const chunk = laneChunk(file, lane, 1, 2)!;
      const again = readInit(laneInit(lane, 10))[lane.kind]!;
      const after = readSamples(chunk.bytes, again);
      expect(after).toHaveLength(before.length);
      after.forEach((s, i) => expect(Buffer.from(s.data).equals(Buffer.from(before[i].data))).toBe(true));
      expect(after[1].decodeTime - after[0].decodeTime).toBe(before[1].decodeTime - before[0].decodeTime);
      expect(chunk.start).toBeGreaterThan(1.9);
    }
    expect(video).not.toBeNull();
  });

  it("étire la première image vers l'arrière, et elle seule", () => {
    const at = (decodeTime: number) => ({ decodeTime, duration: 10, compositionOffset: 5, isKeyframe: false, data: new Uint8Array() });
    const [first, second] = stretchFirst([at(100), at(110)], 30);
    expect([first.decodeTime, first.duration, first.compositionOffset, second.decodeTime]).toEqual([70, 40, 5, 110]);
  });
});
