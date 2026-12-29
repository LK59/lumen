// docs/OPTIONS.md est ce qu'un développeur (ou son assistant) lit à la place du code : une option ou un export qui n'y est pas
// n'existe pas pour lui, et une option retirée qu'on y lit encore casse son intégration.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const doc = readFileSync(new URL("../docs/OPTIONS.md", import.meta.url), "utf8");
const rows = new Set([...doc.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]));

function fields(file: string, name: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const found = source.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === name);
  if (!found) throw new Error(`${name} introuvable dans ${file}`);
  return found.members.flatMap((m) => (m.name ? [m.name.getText(source)] : []));
}

const OPTIONS = [
  ...fields("host.ts", "LumenHost"),
  ...fields("engine/remuxPlayback.ts", "RemuxPlaybackOptions"),
  ...fields("relay.ts", "PlaybackRelay"),
  ...fields("relay.ts", "FollowOptions"),
  ...fields("relay.ts", "RelayedOptions"),
];

describe("docs/OPTIONS.md", () => {
  it("a une ligne pour chaque option", () => {
    expect(OPTIONS.filter((name) => !rows.has(name))).toEqual([]);
  });

  it("n'a pas d'option qui n'existe plus", () => {
    const tables = doc.slice(0, doc.indexOf("## During playback"));
    const written = [...tables.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
    expect(written.filter((name) => !OPTIONS.includes(name))).toEqual([]);
  });

  it("nomme chaque export qui n'est pas un type", () => {
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    const names = [...index.matchAll(/export \{([^}]*)\}/g)].flatMap((m) => m[1].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")).map((n) => n.split(" as ").pop()!));
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((name) => !new RegExp(`\\b${name}\\b`).test(doc))).toEqual([]);
  });
});
