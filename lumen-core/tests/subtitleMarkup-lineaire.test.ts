import { describe, expect, it } from "vitest";
import { stripSubtitleMarkup, subtitleText } from "@lumen/engine/subtitleMarkup";

/**
 * Le nettoyage des sous-titres réécrit en une passe (audit de sécurité du 10/12/2026, F56) doit rendre
 * **exactement** ce que rendaient les expressions d'avant, caractère pour caractère : il sert au lecteur
 * (`remuxer.ts`, fichiers posés à côté) comme à l'index des répliques. La version d'avant est gardée
 * ici, figée, comme référence — et seulement ici : elle était quadratique.
 */
function stripBefore(text: string, options: { allBraces?: boolean } = {}): string {
  const align = /\\an([1-9])/i.exec(text.match(/\{[^}]*\}/g)?.join("") ?? "")?.[1];
  const clean = text.replace(/<[^>]*>/g, "").replace(options.allBraces ? /\{[^}]*\}/g : /\{\\[^}]*\}/g, "");
  return align && align !== "2" && clean.trim() ? `{\\an${align}}${clean}` : clean;
}

function subtitleTextBefore(raw: string, codecId: string): string {
  if (codecId !== "S_TEXT/ASS" && codecId !== "S_TEXT/SSA") return stripBefore(raw).trim();
  const fields = raw.split(",");
  const text = fields.length > 8 ? fields.slice(8).join(",") : raw;
  return stripBefore(text.replace(/\\N/gi, "\n").replace(/\\h/gi, " "), { allBraces: true }).trim();
}

/** Des lignes réelles — SubRip, WebVTT, ASS de Matroska — et les cas tordus du découpage. */
const CORPUS = [
  "",
  "Bonjour",
  "<i>italique</i>",
  "<b>gras</b> et <i>italique</i>",
  '<font color="#ffff00">Jaune</font>',
  "<v Roger Bingham>On parle de quoi ?",
  "<00:00:01.000>ka<00:00:01.500>ra<00:00:02.000>oké",
  "{\\an8}Madeleine L'Engle",
  "{\\an2}En bas",
  "{\\an7}{\\i1}En haut à gauche{\\i0}",
  "{\\i1}Bonjour{\\i0} à tous",
  "Il a écrit {sic}",
  "{un commentaire}{\\an8}Là-haut",
  "5 < 10 et 10 > 5",
  "5 < 10",
  "a > b",
  "<<<>>>",
  "<i<b>>x",
  "{{\\an8}}",
  "{\\an8",
  "{\\an9}{\\an1}deux positions",
  "{\\AN8}majuscules",
  "{x\\an8}dans un bloc qui ne commence pas par une barre",
  "\\an8 hors bloc",
  "<i>{\\an8}mêlé</i>",
  "{<i>}x{</i>}",
  "texte {\\b1}gras{\\b0} et {commentaire} et <u>souligné</u>",
  "   {\\an8}   ",
  "{\\an8}<i></i>",
  "\n<i>deux\nlignes</i>\n",
  "Œuvre — « guillemets » <i>𝓤𝓷𝓲𝓬𝓸𝓭𝓮</i> 😀",
  "{\\",
  "{\\}",
  "{}",
  "<>",
  "<",
  "{",
  "}{\\an8}",
  "><i>",
];

const ASS = [
  "0,0,Default,,0,0,0,,Bonjour",
  "12,0,Default,Nom,0,0,0,,{\\an8}Un panneau\\Nsur deux lignes",
  "3,0,Sign,,0,0,0,,{\\pos(320,50)\\fad(200,200)}Texte, avec une virgule",
  "4,1,Default,,0,0,0,,{commentaire}Vu{\\i1} en italique\\hici",
  "pas assez de champs",
  "5,0,Default,,0,0,0,fx,{\\k20}ka{\\k30}ra{\\k10}oké",
];

/** Un générateur pseudo-aléatoire à graine : le même tirage à chaque passage. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("le nettoyage des sous-titres en une passe (F56)", () => {
  it("rend exactement ce que rendaient les expressions, sur des lignes réelles et des cas tordus", () => {
    for (const line of CORPUS) {
      expect(stripSubtitleMarkup(line), JSON.stringify(line)).toBe(stripBefore(line));
      expect(stripSubtitleMarkup(line, { allBraces: true }), JSON.stringify(line)).toBe(stripBefore(line, { allBraces: true }));
      for (const codec of ["S_TEXT/UTF8", "S_TEXT/ASS", "S_TEXT/SSA", "S_TEXT/WEBVTT"]) {
        expect(subtitleText(line, codec)).toBe(subtitleTextBefore(line, codec));
      }
    }
    for (const line of ASS) {
      expect(subtitleText(line, "S_TEXT/ASS"), line).toBe(subtitleTextBefore(line, "S_TEXT/ASS"));
      expect(subtitleText(line, "S_TEXT/UTF8"), line).toBe(subtitleTextBefore(line, "S_TEXT/UTF8"));
    }
  });

  it("rend exactement la même chose sur 20 000 lignes tirées au hasard dans l'alphabet du balisage", () => {
    const next = random(20261210);
    const alphabet = ["<", ">", "{", "}", "\\", "a", "n", "8", "7", "2", "i", "1", "N", "h", ",", " ", "\n", "é", "😀"];
    for (let n = 0; n < 20_000; n++) {
      const length = Math.floor(next() * 40);
      let line = "";
      for (let k = 0; k < length; k++) line += alphabet[Math.floor(next() * alphabet.length)];
      expect(stripSubtitleMarkup(line), JSON.stringify(line)).toBe(stripBefore(line));
      expect(stripSubtitleMarkup(line, { allBraces: true }), JSON.stringify(line)).toBe(stripBefore(line, { allBraces: true }));
    }
  });

  it("reste linéaire sur un bloc forgé : des chevrons et des accolades ouvrants sans fermant", () => {
    // Les expressions d'avant mettaient plusieurs secondes sur chacun de ces 100 000 caractères, des
    // minutes sur un mégaoctet — rien ne borne un bloc de sous-titre qu'une grappe. Un bloc du lecteur
    // ne dépasse pas une grappe ; deux mégaoctets laissent de la marge.
    const size = 2 * 1024 * 1024;
    const forged = ["<".repeat(size), "{".repeat(size), "{\\".repeat(size / 2), "<i".repeat(size / 2) + ">", "{\\an8".repeat(size / 5)];
    const started = performance.now();
    for (const block of forged) {
      stripSubtitleMarkup(block);
      stripSubtitleMarkup(block, { allBraces: true });
      subtitleText(block, "S_TEXT/ASS");
    }
    expect(performance.now() - started).toBeLessThan(2000);
    // Et toujours le même résultat qu'avant, sur une taille où l'ancienne version répond encore.
    for (const block of forged) {
      const small = block.slice(0, 2000);
      expect(stripSubtitleMarkup(small)).toBe(stripBefore(small));
      expect(stripSubtitleMarkup(small, { allBraces: true })).toBe(stripBefore(small, { allBraces: true }));
    }
  });
});
