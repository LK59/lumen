// Ce que jellyfin-web lit et déplace pendant que le moteur change la source du <video> : l'élément est vide, et son horloge à 0.
import { describe, expect, it } from "vitest";
import { moveTo, positionOf, reopenAt, type EngineClock, type FollowedClock } from "../src/clock";

const ranges = (...spans: [number, number][]) => ({ length: spans.length, start: (i: number) => spans[i][0], end: (i: number) => spans[i][1] }) as TimeRanges;
const element = (currentTime: number, buffered: TimeRanges) => ({ currentTime, buffered, seeking: false }) as HTMLVideoElement;

/** Le moteur vu par le pont : un saut est en cours jusqu'à `land`. */
function engine(position: number) {
  const self = {
    position,
    lost: false,
    seekPending: false,
    asked: [] as number[],
    async seek(seconds: number) {
      self.asked.push(seconds);
      self.position = seconds;
      self.seekPending = true;
    },
    land(at: number) {
      self.position = at;
      self.seekPending = false;
    },
  };
  return self satisfies EngineClock;
}
const followed = (lastPosition = 0): FollowedClock => ({ seekTarget: null, lastPosition });

describe("la position rendue à jellyfin-web", () => {
  it("reste celle du film quand l'élément vidé lit 0", () => {
    const playback = engine(1834.5);
    expect(element(0, ranges()).currentTime).toBe(0);
    expect(positionOf(followed(1834.2), playback)).toBe(1834.5);
  });

  it("reste la dernière jouée quand une source perdue ne sait plus la dire", () => {
    expect(positionOf(followed(619), { ...engine(0), lost: true })).toBe(619);
    // Un vrai retour au début n'est pas une perte.
    expect(positionOf(followed(619), engine(0))).toBe(0);
  });
});

describe("où rouvrir le film", () => {
  it("à la cible d'un saut encore en chargement, zéro compris, sinon à la position, sinon à la dernière jouée", () => {
    expect(reopenAt({ seekTarget: 900, lastPosition: 100 }, { ...engine(100), seekPending: true })).toBe(900);
    expect(reopenAt({ seekTarget: 0, lastPosition: 100 }, { ...engine(100), seekPending: true })).toBe(0);
    expect(reopenAt(followed(100), engine(101))).toBe(101);
    expect(reopenAt(followed(100), engine(0))).toBe(100);
  });
});

describe("les sauts relatifs de jellyfin-web pendant la coupure", () => {
  it("partent de la position suivie, s'ajoutent, et n'écrivent rien sur l'élément vide", () => {
    const [state, playback, video] = [followed(100), engine(100), element(0, ranges())];
    for (let i = 0; i < 2; i++) moveTo(state, playback, video, positionOf(state, playback) + 10);
    expect(playback.asked).toEqual([110, 120]);
    expect(video.currentTime).toBe(0);
    expect(positionOf(state, playback)).toBe(120);
    playback.land(120.04);
    expect(positionOf(state, playback)).toBe(120.04);
    expect(state.seekTarget).toBeNull();
  });

  it("hors coupure, une cible chargée se pose sur l'élément, et une autre passe par le moteur", () => {
    const [state, playback, video] = [followed(100), engine(100), element(100, ranges([90, 130]))];
    moveTo(state, playback, video, 110);
    expect([video.currentTime, playback.asked]).toEqual([110, []]);
    moveTo(state, playback, video, 129.5);
    expect([video.currentTime, playback.asked]).toEqual([110, [129.5]]);
  });
});
