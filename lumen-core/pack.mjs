// Prépare `npm/` : le paquet npm du moteur, prêt pour `npm pack` ou `npm publish ./npm`. Ne publie rien.
//
//   node build.mjs && node pack.mjs
//
// Un dossier à part, avec son propre package.json : celui de ce dossier-ci reste `private`, si bien
// qu'un `npm publish` lancé au mauvais endroit est refusé, et le paquet n'emporte que ce qui est listé ici.
//
// La version est celle du plugin, sans son quatrième nombre (0.1.22.0 → 0.1.22) : npm n'en connaît que
// trois. Un plugin corrigé seul (0.1.22.1) ne donne donc pas de nouveau paquet, et le script le refuse.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = "npm";
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!existsSync("dist/lumen-core.js")) fail("dist/ est absent : lancer `node build.mjs` d'abord.");

const plugin = readFileSync("../plugin/server/Lumen.csproj", "utf8").match(/<Version>(\d+\.\d+\.\d+)\.(\d+)<\/Version>/);
if (!plugin) fail("Version introuvable dans plugin/server/Lumen.csproj.");
if (plugin[2] !== "0") fail(`Version ${plugin[1]}.${plugin[2]} : une correction du plugin seul, pas de paquet npm.`);
const version = plugin[1];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT);
cpSync("dist", join(OUT, "dist"), { recursive: true });

// Les types : ceux que tsc déduit des sources. Les chemins relatifs y reçoivent leur extension, sans
// laquelle un projet en `moduleResolution: node16` ne les suit pas.
execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.types.json"], { stdio: "inherit" });
cpSync("src", join(OUT, "types"), { recursive: true, filter: (path) => statSync(path).isDirectory() || path.endsWith(".d.mts") });
// Les types globaux des sources (`src/types/`, dont ManagedMediaSource) restent ici : ils redéclarent des
// bouts du DOM et heurteraient ceux du projet qui nous installe. Un seul type émis s'en sert, interne au
// moteur ; on l'y ramène à MediaSource, dont il a la forme.
const support = join(OUT, "types/engine/mseSupport.d.ts");
const loose = readFileSync(support, "utf8");
if (!loose.includes(" | typeof ManagedMediaSource;")) fail("mseSupport.d.ts a changé de forme : revoir pack.mjs.");
writeFileSync(support, loose.replace(" | typeof ManagedMediaSource;", ";"));
const typings = readdirSync(join(OUT, "types"), { recursive: true }).filter((name) => /\.d\.m?ts$/.test(name));
for (const name of typings) {
  const path = join(OUT, "types", name);
  const text = readFileSync(path, "utf8").replace(/((?:from|import)\s*\(?\s*")(\.{1,2}\/[^"]+)(")/g, (all, before, target, after) => (/\.(m?js|json)$/.test(target) ? all : `${before}${target}.js${after}`));
  writeFileSync(path, text);
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
    const target = join(OUT, "types", name, "..", match[1]).replace(/\.mjs$/, ".d.mts").replace(/\.js$/, ".d.ts");
    if (!existsSync(target)) fail(`${name} désigne ${match[1]}, absent du paquet.`);
  }
}

// Les commentaires des types : en anglais quand `npm-comments.json` a leur traduction (texte français → texte
// anglais), retirés sinon. Les sources gardent les leurs, en français : le moteur se reprend de Laterna par
// copie. Un commentaire modifié sans sa traduction disparaît du paquet, sans rien bloquer.
const english = JSON.parse(readFileSync("npm-comments.json", "utf8"));
let translated = 0;
for (const name of typings) {
  const path = join(OUT, "types", name);
  const text = readFileSync(path, "utf8").replace(/^([ \t]*)(\/\*[\s\S]*?\*\/|\/\/.*)[ \t]*\n/gm, (all, indent, comment) => {
    const plain = comment.replace(/^\/\*+|\*+\/$/g, "").replace(/^\s*\*(?!\*)/gm, "").replace(/\s+/g, " ").trim();
    if (!english[plain]) return "";
    translated++;
    return `${indent}/**\n${english[plain].replace(/(?![^\n]{1,106}(?:\n|$))([^\n]{1,106}) /g, "$1\n").replace(/^/gm, `${indent} * `).replace(/ +$/gm, "")}\n${indent} */\n`;
  });
  writeFileSync(path, text);
}
console.log(`Commentaires traduits : ${translated} (${Object.keys(english).length} au dictionnaire).`);

cpSync("npm-readme.md", join(OUT, "README.md"));
cpSync("THIRD-PARTY-NOTICES.md", join(OUT, "THIRD-PARTY-NOTICES.md"));
cpSync("licenses", join(OUT, "licenses"), { recursive: true });
cpSync("LICENSE", join(OUT, "LICENSE"));
mkdirSync(join(OUT, "examples"));
for (const name of ["player.ts", "slow-connection.ts"]) {
  const source = readFileSync(join("examples", name), "utf8");
  writeFileSync(join(OUT, "examples", name), source.replaceAll('"../src/index"', '"@lk59/lumen-core"').replaceAll('from "./player"', 'from "./player.js"'));
}

// Les options et les relais voyagent avec le paquet : un assistant de code les lit dans node_modules, à la version installée.
mkdirSync(join(OUT, "docs"));
for (const name of ["OPTIONS.md", "RELAYS.md"]) {
  const github = "https://github.com/LK59/lumen/blob/main/lumen-core/";
  writeFileSync(join(OUT, "docs", name), readFileSync(join("docs", name), "utf8").replaceAll("](ENGINE.md", `](${github}docs/ENGINE.md`).replaceAll("](../examples/lighter-server/", `](${github}examples/lighter-server/`));
}

writeFileSync(
  join(OUT, "package.json"),
  JSON.stringify(
    {
      name: "@lk59/lumen-core",
      version,
      description: "Lumen playback engine: plays MKV, WebM, MP4 and MOV files as they are in the browser, remuxing to Media Source and decoding TrueHD, DTS and AC-3 in WebAssembly. Optional ready-made player and styled ASS subtitles",
      keywords: ["video", "player", "mkv", "matroska", "webm", "mp4", "mse", "media-source", "remux", "hevc", "vp9", "dolby-vision", "truehd", "dts", "ac3", "webassembly", "webcodecs", "jellyfin", "web-component", "subtitles", "ass", "libass", "fmp4"],
      license: "MPL-2.0",
      homepage: "https://laterna.fr/en/lumen/",
      repository: { type: "git", url: "git+https://github.com/LK59/lumen.git", directory: "lumen-core" },
      bugs: "https://github.com/LK59/lumen/issues",
      type: "module",
      // `./ass` : les sous-titres ASS avec leur style, une entrée à part que `lumen-core.js` ne charge jamais. `./player` : le
      // lecteur et `<lumen-player>`, que `src/player/index.ts` annonce sous ce nom ; sans elle, seul `./dist/lumen-player.js`.
      exports: { ".": { types: "./types/index.d.ts", default: "./dist/lumen-core.js" }, "./player": { types: "./types/player/index.d.ts", default: "./dist/lumen-player.js" }, "./ass": { types: "./types/subtitles-ass/index.d.ts", default: "./dist/lumen-ass.js" }, "./dist/*": "./dist/*", "./package.json": "./package.json" },
      types: "./types/index.d.ts",
      // L'entrée du lecteur enregistre `<lumen-player>` à l'import : déclarée sans effet, un empaqueteur retirait un
      // `import "@lk59/lumen-core/player"` nu, et l'élément n'existait pas.
      sideEffects: ["./dist/lumen-player.js"],
      files: ["dist", "types", "examples", "docs", "licenses", "THIRD-PARTY-NOTICES.md"],
      // Un nom sous un compte part en privé par défaut, et la publication est refusée.
      publishConfig: { access: "public" },
    },
    null,
    2
  ) + "\n"
);
console.log(`npm/ prêt : @lk59/lumen-core ${version}, ${typings.length} fichiers de types. Rien n'est publié.`);
