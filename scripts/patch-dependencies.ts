// postinstall: aplica patches/<paquete>@<versión>.patch sobre node_modules, sin dependencias nuevas.
// Idempotente: un parche ya aplicado se saltea. Falla fuerte si la versión instalada no es la del
// parche o si no aplica: un upgrade tiene que decidir si el parche sigue haciendo falta.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PATCHES = join(ROOT, "patches");

/** `pi-claude-bridge@0.13.0.patch` → nombre y versión; también paquetes con scope (`@a/b@1.0.0`). */
export function parsePatchName(file: string): { name: string; version: string } {
	const [, name, version] = /^(@?[^@]+)@(\d+\.\d+\.\d+[^@]*)\.patch$/.exec(file) ?? [];
	if (!name || !version) throw new Error(`Parche con nombre inválido: ${file}. Usá <paquete>@<versión>.patch`);
	return { name: name.replace("+", "/"), version };
}

function apply(dir: string, patch: string, ...flags: string[]): boolean {
	try {
		// Desde la raíz con --directory: git apply ignora rutas fuera del cwd si corre en un subdirectorio.
		execFileSync("git", ["apply", "-p1", `--directory=${dir}`, ...flags, patch], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
		return true;
	} catch {
		return false;
	}
}

export function patchDependencies(): string[] {
	if (!existsSync(PATCHES)) return [];
	const applied: string[] = [];
	for (const file of readdirSync(PATCHES).filter((name) => name.endsWith(".patch")).sort()) {
		const { name, version } = parsePatchName(file);
		const dir = join("node_modules", name);
		const manifest = join(ROOT, dir, "package.json");
		if (!existsSync(manifest)) throw new Error(`${file}: ${name} no está instalado`);
		const installed = (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
		if (installed !== version) throw new Error(`${file}: está instalado ${name}@${installed}. Revisá si el parche sigue haciendo falta y regeneralo para esa versión, o borralo.`);
		const patch = join(PATCHES, file);
		if (apply(dir, patch, "--reverse", "--check")) continue;
		if (!apply(dir, patch, "--check") || !apply(dir, patch)) throw new Error(`${file}: no aplica sobre ${name}@${installed}`);
		applied.push(file);
	}
	return applied;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		for (const file of patchDependencies()) console.log(`parche aplicado: ${file}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
