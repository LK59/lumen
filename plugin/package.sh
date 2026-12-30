#!/bin/sh
# Construit le plugin et l'empaquette comme Jellyfin l'attend.
#
#   plugin/package.sh                      # depuis la racine du dépôt
#   REPO_URL=https://exemple.test/lumen plugin/package.sh   # pour un dépôt de plugins publié
#
# Produit, dans plugin/dist/ :
#   Lumen_<version>/           le dossier du plugin, à déposer tel quel dans <config>/plugins/ :
#     Lumen.dll                  le livreur (aucun calcul côté serveur)
#     web/                       le pont, le moteur, son worker et ses décodeurs
#     meta.json                  ce que Jellyfin lit pour reconnaître le plugin
#   lumen_<version>.zip        la même chose, pour un dépôt de plugins
#   manifest.json              le dépôt de plugins (une entrée, cette version) — l'adresse à donner à
#                              Jellyfin est celle de ce fichier ; `sourceUrl` est REPO_URL + le nom du zip
#
# Tout passe par Docker : Node pour le moteur et le pont, le SDK .NET de la version de Jellyfin visée
# pour l'assemblage. Rien ne s'installe sur l'hôte.
set -eu
cd "$(dirname "$0")/.."
. plugin/description.sh
ROOT=$PWD
VERSION=$(sed -n 's:.*<Version>\(.*\)</Version>.*:\1:p' plugin/server/Lumen.csproj)
# La version de Jellyfin contre laquelle l'assemblage est compilé — la plus ancienne qu'il accepte de
# servir : Jellyfin charge un plugin dont le `targetAbi` ne dépasse pas sa propre version.
JELLYFIN_VERSION="${JELLYFIN_VERSION:-$(sed -n 's:.*<JellyfinVersion[^>]*>\(.*\)</JellyfinVersion>.*:\1:p' plugin/server/Directory.Build.props)}"
JELLYFIN_FRAMEWORK="${JELLYFIN_FRAMEWORK:-$(sed -n 's:.*<JellyfinFramework[^>]*>\(.*\)</JellyfinFramework>.*:\1:p' plugin/server/Directory.Build.props)}"
ABI="$JELLYFIN_VERSION.0"
GUID=$(sed -n 's/.*Guid\.Parse("\([^"]*\)").*/\1/p' plugin/server/Plugin.cs)
DOTNET_IMAGE="${DOTNET_IMAGE:-mcr.microsoft.com/dotnet/sdk:10.0}"
REPO_URL="${REPO_URL:-https://exemple.invalid/lumen}"
# Où Jellyfin téléchargera l'archive et l'image du catalogue : à côté du manifeste, sauf indication.
ARCHIVE_URL="${ARCHIVE_URL:-$REPO_URL}"
IMAGE_URL="${IMAGE_URL:-$REPO_URL/logo.png}"
# Ce que cette version change, en une ligne : c'est ce que le catalogue de Jellyfin montre.
CHANGELOG=$(sed -n 's:.*<PackageReleaseNotes>\(.*\)</PackageReleaseNotes>.*:\1:p' plugin/server/Lumen.csproj)
# La note entre dans du JSON : une note qui cite un réglage entre guillemets cassait le manifeste, et la
# publication s'arrêtait après la construction sans que rien ne soit publié.
CHANGELOG=$(printf '%s' "$CHANGELOG" | sed 's/&quot;/"/g; s/\\/\\\\/g; s/"/\\"/g')
ME="$(id -u):$(id -g)"
node() { docker run --rm --user "$ME" -e HOME=/tmp -e npm_config_update_notifier=false -v "$ROOT":/app -w "/app/$1" node:26-alpine sh -c "$2"; }

echo "— moteur"
node lumen-core '[ -d node_modules ] || npm install --no-audit --no-fund >/dev/null; node build.mjs >/dev/null'
echo "— pont"
node plugin/web '[ -d node_modules ] || npm install --no-audit --no-fund >/dev/null; node build.mjs'
echo "— assemblage ($DOTNET_IMAGE, Jellyfin $JELLYFIN_VERSION, $JELLYFIN_FRAMEWORK)"
# Le dossier du SDK (cache NuGet compris), gardé d'une construction à l'autre. Créé ici : monté sans
# exister, Docker le créerait au nom de root et le SDK, lancé sous notre compte, ne pourrait pas y écrire.
mkdir -p plugin/.nuget
docker run --rm --user "$ME" -e HOME=/home/build -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -v "$ROOT/plugin/server":/src -v "$ROOT/plugin/.nuget":/home/build -w /src "$DOTNET_IMAGE" \
  sh -c "rm -rf /src/obj /src/bin && dotnet build -c Release -o /src/bin/out --nologo -v quiet -p:JellyfinVersion=$JELLYFIN_VERSION -p:JellyfinFramework=$JELLYFIN_FRAMEWORK"

OUT="plugin/dist/Lumen_$VERSION"
rm -rf plugin/dist && mkdir -p "$OUT/web"
cp plugin/server/bin/out/Lumen.dll "$OUT/"
# Les cartes de source ne sont pas livrées : elles triplent le poids pour un outil que le serveur n'a pas.
# Le lecteur prêt à l'emploi et les sous-titres ASS stylés non plus (0,8 Mo d'archive) : ce sont des entrées à part du
# moteur, que le pont n'ouvre pas — l'interface et les sous-titres restent ceux de jellyfin-web.
find plugin/web/dist -maxdepth 1 -type f ! -name '*.map' ! -name 'lumen-player*' ! -name 'lumen-ass*' ! -name 'jassub*' \
  -exec cp {} "$OUT/web/" \;
if grep -lE 'lumen-(player|ass)|jassub' "$OUT"/web/*; then echo "Un fichier livré désigne une entrée retirée." >&2; exit 1; fi
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$OUT/meta.json" <<JSON
{
  "category": "General",
  "changelog": "$CHANGELOG",
  "description": "$DESCRIPTION",
  "guid": "$GUID",
  "name": "Lumen",
  "overview": "$OVERVIEW",
  "owner": "lumen",
  "targetAbi": "$ABI",
  "timestamp": "$STAMP",
  "version": "$VERSION",
  "status": "Active",
  "autoUpdate": false,
  "assemblies": ["Lumen.dll"]
}
JSON
ZIP="lumen_$VERSION.zip"
# Le zip se fait dans un conteneur : `zip` n'est pas forcément sur l'hôte. Fichiers à la racine de l'archive.
docker run --rm --user "$ME" -v "$ROOT/plugin/dist":/d -w "/d/Lumen_$VERSION" python:3-alpine \
  python -c "import zipfile,os;z=zipfile.ZipFile('/d/$ZIP','w',zipfile.ZIP_DEFLATED);[z.write(os.path.join(r,f)) for r,_,fs in sorted(os.walk('.')) for f in sorted(fs) if f!='meta.json'];z.close()"
MD5=$(md5sum "plugin/dist/$ZIP" | cut -d' ' -f1)
cat > plugin/dist/manifest.json <<JSON
[
  {
    "guid": "$GUID",
    "name": "Lumen",
    "description": "$DESCRIPTION",
    "overview": "$OVERVIEW",
    "owner": "lumen",
    "category": "General",
    "imageUrl": "$IMAGE_URL",
    "versions": [
      {
        "version": "$VERSION",
        "changelog": "$CHANGELOG",
        "targetAbi": "$ABI",
        "sourceUrl": "$ARCHIVE_URL/$ZIP",
        "checksum": "$MD5",
        "timestamp": "$STAMP"
      }
    ]
  }
]
JSON
echo "— plugin/dist/"
du -sh "$OUT" "plugin/dist/$ZIP" | sed 's/^/  /'
