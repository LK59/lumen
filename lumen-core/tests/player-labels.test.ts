import { describe, it, expect } from "vitest";
import { audioLabels, subtitleLabels } from "@lumen/player/labels";
import { resumeDecision } from "@lumen/player/resume";
import type { PlayerTrack } from "@lumen/index";

// Les libellés que le lecteur prêt à poser montre dans ses menus : ce que le spectateur choisit, sans le jargon du conteneur.
const words = { unknownLanguage: "Unknown", forced: "Forced", hearingImpaired: "SDH", imageSubtitle: "Image", track: "Track {n}" };
const track = (over: Partial<PlayerTrack> & { number: number }): PlayerTrack =>
  ({ codecId: "A_AC3", language: "eng", name: null, isDefault: false, isForced: false, ...over }) as PlayerTrack;

describe("libellés des pistes", () => {
  it("langue, codec remarquable seulement, puis canaux ; le titre brut seulement pour départager", () => {
    const tracks = [
      track({ number: 1, codecId: "A_AC3", channels: 6 }),
      track({ number: 2, codecId: "A_DTS", channels: 6 }),
      track({ number: 3, codecId: "A_TRUEHD", channels: 8 }),
      track({ number: 4, codecId: "A_AAC", channels: 2, language: "fre", name: "Commentaire" }),
      track({ number: 5, codecId: "A_AAC", channels: 2, language: "fre", name: "VF" }),
    ];
    expect(audioLabels(tracks, "en", words)).toEqual([
      "English — 5.1",
      "English — DTS — 5.1",
      "English — TrueHD — 7.1",
      "French — 2.0 [Commentaire]",
      "French — 2.0 [VF]",
    ]);
  });

  it("forcé, malentendants et image se disent ; une langue absente aussi", () => {
    const tracks = [
      track({ number: 6, codecId: "S_TEXT/UTF8", language: "fre", isForced: true }),
      track({ number: 7, codecId: "S_TEXT/UTF8", language: "eng", name: "SDH" }),
      track({ number: 8, codecId: "S_HDMV/PGS", language: null }),
    ];
    const labels = subtitleLabels(tracks, "fr", { ...words, forced: "Forcés", hearingImpaired: "SME" }, new Set([8]));
    expect(labels[0]).toBe("Français — Forcés");
    expect(labels[1]).toContain("Anglais");
    expect(labels[2]).toContain("Image");
  });
});

describe("reprise", () => {
  it("oublie le tout début et la toute fin, garde le reste", () => {
    expect(resumeDecision(4, 3000)).toBe("forget");
    expect(resumeDecision(2900, 3000)).toBe("forget");
    expect(resumeDecision(1200, 3000)).toBe("keep");
    expect(resumeDecision(1200, NaN)).toBe("keep");
  });
});
