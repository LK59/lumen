// Charger sur le fil principal un décodeur servi tel quel, par son adresse : celle que le worker reçoit déjà.
//
// Les sources écrivent `import("./truehd-wasm.mjs")` ; build.mjs le remplace par un appel d'ici (voir `oneAddress`).
// Désigné de deux façons, `import()` ici et `new URL()` pour le worker, le même fichier sortait deux fois de Vite et de
// webpack : une copie pour chacune, 1,5 Mo de trop (signalé par Seedy, 02/01/2027).
type Loaded<T> = Promise<{ default: T }>;
type Import = (href: string) => Loaded<unknown>;

// `webpackIgnore` et les autres : l'adresse n'est connue qu'à l'exécution, il n'y a rien à empaqueter ni à signaler.
const nativeImport: Import = (href) => import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ href);

/**
 * Le module à cette adresse ; à défaut `emitted`, le morceau que l'empaqueteur en a fait (esbuild et Rollup, qui laissent
 * l'adresse telle quelle et n'ont donc rien mis derrière ; `false` ailleurs, voir `oneAddress`) ; à défaut, ses octets relus.
 * Un serveur qui ne connaît pas l'extension `.mjs` (des images nginx) l'envoie en `application/octet-stream`, et le navigateur
 * refuse de l'importer : ils sont alors importés sous le bon type. En dernier, parce qu'une application répond souvent sa page
 * d'accueil, en 200, à une adresse qu'elle n'a pas. Si tout échoue, le premier refus remonte : lui nomme l'adresse.
 */
export async function importServed<T>(url: URL, emitted: false | Import, load: Import = nativeImport): Loaded<T> {
  try {
    return (await load(url.href)) as { default: T };
  } catch (refusal) {
    if (emitted) {
      try {
        return (await emitted(url.href)) as { default: T };
      } catch {
        // Servi sans empaqueteur, c'est la même adresse, refusée de nouveau : restent ses octets.
      }
    }
    let copy = "";
    try {
      const response = await fetch(url.href);
      if (!response.ok) throw refusal;
      copy = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "text/javascript" }));
      return (await load(copy)) as { default: T };
    } catch {
      throw refusal;
    } finally {
      if (copy) URL.revokeObjectURL(copy);
    }
  }
}
