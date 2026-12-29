import { describe, expect, it } from "vitest";
import { explain } from "../src/reasons";

describe("le motif d'un refus", () => {
  it("se lit en anglais, avec son code, et garde la phrase du moteur", () => {
    expect(explain("audio-unsupported", "audio A_MPEG/L2 : aucun décodeur")).toBe("this audio track cannot be played or converted here [audio-unsupported] - audio A_MPEG/L2 : aucun décodeur");
  });
});
