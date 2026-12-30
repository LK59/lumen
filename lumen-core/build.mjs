// Construit `dist/` : le moteur en un module ES (plus les morceaux chargés à la demande), et à côté,
// octet pour octet, les fichiers qu'il charge par leur adresse.
//
//   docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/app -w /app node:26-alpine node build.mjs
//
// Ce qui n'est pas empaqueté, et pourquoi. Le worker de décodage (`truehdWorker.mjs`) et les modules
// WebAssembly (`*-wasm.mjs`) sont lancés par leur adresse (`new URL("./x", import.meta.url)`) : le
// worker exécute les octets mêmes du fichier que les tests ont prouvé dans Node, pas une réécriture du
// bundler. Laterna a payé cette leçon deux fois (un worker TypeScript copié tel quel et jamais démarré,
// puis un bundler qui recompilait le worker à sa façon) ; d'où la dernière étape, qui lit ce qui a été
// émis au lieu de se contenter d'une construction qui passe.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const OUT = "dist";

// Les fichiers servis tels quels, à plat à côté du bundle.
const RAW = ["src/engine/truehd/truehdWorker.mjs", "src/engine/truehd/truehd-wasm.mjs", "src/engine/ac3dts/ac3dts-wasm.mjs", "src/engine/aac/aac-wasm.mjs"];

/**
 * Dans les sources, ces fichiers vivent dans trois dossiers (`truehd/`, `ac3dts/`, `aac/`) et se
 * désignent par des chemins relatifs à leur dossier — c'est ainsi que Node les trouve dans les tests.
 * Dans `dist/` tout est à plat : chaque désignation devient `./<nom>`.
 *
 * - `import("./x-wasm.mjs")` (le repli sur le fil principal) : laissé hors du bundle, pour que le fil
 *   principal charge le même fichier que le worker — une seule copie du décodeur, les mêmes octets ;
 * - `new URL("../ac3dts/ac3dts-wasm.mjs", import.meta.url)` : esbuild ne touche pas à cette forme, le
 *   chemin est donc réécrit dans le texte du module avant qu'il ne le lise.
 */
const flatAssets = {
  name: "fichiers-servis-tels-quels",
  setup(b) {
    b.onResolve({ filter: /-wasm\.mjs$/ }, (args) => (args.kind === "dynamic-import" ? { path: `./${basename(args.path)}`, external: true } : null));
    b.onLoad({ filter: /truehdDecoder\.ts$/ }, (args) => {
      const source = readFileSync(args.path, "utf8");
      const flat = source.replaceAll('new URL("../ac3dts/ac3dts-wasm.mjs", import.meta.url)', 'new URL("./ac3dts-wasm.mjs", import.meta.url)');
      if (flat === source) throw new Error("truehdDecoder.ts ne désigne plus ac3dts-wasm.mjs comme prévu : revoir build.mjs");
      return { contents: flat, loader: "ts" };
    });
  },
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

await build({
  entryPoints: { "lumen-core": "src/index.ts" },
  outdir: OUT,
  bundle: true,
  format: "esm",
  // Les morceaux : le décodeur FLAC et ce qui n'est importé qu'à la demande ne pèsent pas sur l'ouverture.
  splitting: true,
  chunkNames: "lumen-[name]-[hash]",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  legalComments: "linked",
  logLevel: "info",
  plugins: [flatAssets],
});

// Le lecteur prêt à poser (`@lk59/lumen-core/player`) : une construction à part, qui laisse le moteur dehors. Son import de
// `../index` devient `./lumen-core.js`, le fichier ci-dessus : le moteur n'est chargé qu'une fois, et `lumen-core.js` reste
// identique à l'octet pour qui ne charge pas le lecteur (mêmes empreintes avant et après son ajout, 30/12/2026).
await build({
  entryPoints: { "lumen-player": "src/player/index.ts" },
  outdir: OUT,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  minify: true,
  legalComments: "linked",
  logLevel: "info",
  plugins: [
    {
      name: "moteur-a-cote",
      setup(b) {
        b.onResolve({ filter: /^\.\.\/index$/ }, (args) => (args.importer.includes(`${join("src", "player")}`) ? { path: "./lumen-core.js", external: true } : null));
      },
    },
  ],
});

for (const file of RAW) copyFileSync(file, join(OUT, basename(file)));

// --- l'entrée `@lk59/lumen-core/ass` : les sous-titres ASS avec leur style, à part ---------------------
// Construite à part, sans morceaux partagés : `lumen-core.js` ne change pas d'un octet pour qui ne s'en sert pas, et
// l'entrée n'importe du moteur que des types (elle lit la lecture qu'on lui donne). Son worker est un module à lui,
// émis ici et vérifié plus bas comme les autres fichiers chargés par leur adresse.
await build({
  entryPoints: { "lumen-ass": "src/subtitles-ass/index.ts", "lumen-ass-worker": "src/subtitles-ass/assWorker.ts" },
  outdir: OUT,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  legalComments: "linked",
  logLevel: "info",
});

// Le module libass de JASSUB, sa glue et la police de repli, servis tels quels : leurs empreintes sont celles de
// jassub@2.5.41 (package-lock.json), vérifiées ici — une montée de version se fait exprès, en changeant ces lignes.
const ASS_RAW = [
  { from: "node_modules/jassub/dist/wasm/jassub-worker.js", to: "jassub-worker.js", sha256: "2f509ee27ce74ffcafe3953f2ad08dbf65097cea3319b694050ec0f2d1b984f6" },
  { from: "node_modules/jassub/dist/wasm/jassub-worker.wasm", to: "jassub-worker.wasm", sha256: "23652dc65e7d2e840362d83159a57aaec46693a58aed18d381dd8211d694b0b9" },
  { from: "node_modules/jassub/dist/default.woff2", to: "lumen-ass-font.woff2", sha256: "886929903707c5bb28b07cd2eed69921b3d5ef5c49c73a0dd1e187ebf6546a4c" },
];
for (const file of ASS_RAW) copyFileSync(file.from, join(OUT, file.to));

// --- ce qui a été émis, lu ---------------------------------------------------------------------
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const problems = [];

// 1. Les fichiers servis tels quels le sont : mêmes octets que la source.
for (const file of RAW) if (sha(file) !== sha(join(OUT, basename(file)))) problems.push(`${basename(file)} diffère de sa source`);
for (const file of ASS_RAW) if (sha(join(OUT, file.to)) !== file.sha256) problems.push(`${file.to} n'a pas l'empreinte de jassub@2.5.41`);

// 2. Toute adresse relative que le code émis désigne existe dans dist/, et aucune n'en sort.
const emitted = readdirSync(OUT).filter((name) => name.endsWith(".js"));
const named = new Set();
for (const name of emitted) {
  const code = readFileSync(join(OUT, name), "utf8");
  for (const match of code.matchAll(/new URL\(\s*"([^"]+)"\s*,\s*import\.meta\.url\s*\)/g)) named.add(match[1]);
  for (const match of code.matchAll(/\bimport\(\s*"(\.[^"]+)"\s*\)/g)) named.add(match[1]);
  for (const match of code.matchAll(/\bfrom\s*"(\.[^"]+)"/g)) named.add(match[1]);
}
// La glue emscripten de JASSUB écrit `new URL("jassub-worker.wasm", …)` : un nom nu, le même dossier.
const flat = (path) => (path.includes("/") ? path : `./${path}`);
for (const path of [...named].map(flat)) {
  if (!path.startsWith("./") || path.includes("/", 2)) problems.push(`adresse hors de dist/ : ${path}`);
  else if (!statSync(join(OUT, path), { throwIfNoEntry: false })) problems.push(`fichier désigné mais absent : ${path}`);
}
// 3. Et chacun des fichiers servis tels quels est bien désigné par le code : sinon il est mort.
const designated = new Set([...named].map(flat));
for (const name of [...RAW.map((file) => basename(file)), ...ASS_RAW.map((file) => file.to), "lumen-ass-worker.js"]) if (!designated.has(`./${name}`)) problems.push(`${name} n'est désigné par aucun module émis`);
// 4. Aucun décodeur WebAssembly recopié dans un morceau : une seule copie, celle du fichier (la glue de JASSUB en est un, servie telle quelle).
for (const name of emitted) if (name !== "jassub-worker.js" && /ENVIRONMENT_IS_WORKER/.test(readFileSync(join(OUT, name), "utf8"))) problems.push(`${name} embarque un module emscripten`);
// 5. L'entrée ASS reste à part : le moteur ne la désigne pas, et elle n'importe aucun morceau du moteur.
if (/lumen-ass/.test(readFileSync(join(OUT, "lumen-core.js"), "utf8"))) problems.push("lumen-core.js désigne l'entrée ASS");
for (const name of ["lumen-ass.js", "lumen-ass-worker.js"]) if (/\bfrom\s*"\.\/lumen-(chunk|core)/.test(readFileSync(join(OUT, name), "utf8"))) problems.push(`${name} importe un morceau du moteur`);

if (problems.length > 0) {
  console.error("\nLa construction a émis autre chose que prévu :\n" + problems.map((p) => `  - ${p}`).join("\n"));
  process.exit(1);
}
console.log("\ndist/ vérifié :");
for (const name of readdirSync(OUT).sort()) if (!name.endsWith(".map") && !name.endsWith(".txt")) console.log(`  ${String(Math.round(statSync(join(OUT, name)).size / 1024)).padStart(5)} Ko  ${name}`);
