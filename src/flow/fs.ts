// Directorios privados sin symlinks y códigos de error de Node: los usan el estado de OMI Flow, la cola de checks y,
// hasta la Fase 8 de #133, el estado del harness viejo (harness/store.ts).
import { lstat, mkdir } from "node:fs/promises";
import { join, parse } from "node:path";

export function codeIs(error: unknown, code: string): boolean { return error instanceof Error && "code" in error && error.code === code; }

/** Recorre (y con `create`, crea con 0700) cada componente de una ruta absoluta. Ninguno puede ser un symlink ni otra cosa
 * que un directorio: así un enlace plantado no desvía el estado ni un lock. */
export async function directories(path: string, create: boolean): Promise<void> {
 const root = parse(path).root;
 let current = root;
 for (const component of path.slice(root.length).split("/").filter(Boolean)) {
  current = join(current, component);
  if (create) {
   try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (!codeIs(error, "EEXIST")) throw error; }
  }
  const entry = await lstat(current);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Directorio inseguro: ${current}`);
 }
}
