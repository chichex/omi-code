// postinstall: aplica patches/<paquete>@<versión>.patch sobre node_modules, sin dependencias nuevas.
// Idempotente: un parche ya aplicado se saltea. Falla fuerte si la versión instalada no es la del
// parche o si no aplica: un upgrade tiene que decidir si el parche sigue haciendo falta.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** `pi-claude-bridge@0.13.0.patch` → nombre y versión. Con scope, `/` va como `+`: `@a+b@1.0.0.patch` → `@a/b`. */
export function parsePatchName(file: string): { name: string; version: string } {
	const [, name, version] = /^(@?[^@]+)@(\d+\.\d+\.\d+[^@]*)\.patch$/.exec(file) ?? [];
	if (!name || !version) throw new Error(`Parche con nombre inválido: ${file}. Usá <paquete>@<versión>.patch`);
	return { name: name.replace("+", "/"), version };
}

function apply(root: string, dir: string, patch: string, ...flags: string[]): { ok: boolean; error: string } {
	try {
		// Desde la raíz con --directory: git apply ignora rutas fuera del cwd si corre en un subdirectorio.
		// El techo impide que git tome un repo de más arriba (un $HOME versionado, una copia sin .git dentro
		// de otro repo): ahí las rutas serían relativas a esa otra raíz y un --check pasaría sin chequear nada.
		execFileSync("git", ["apply", "-p1", `--directory=${dir}`, ...flags, patch], {
			cwd: root, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(resolve(root)) },
		});
		return { ok: true, error: "" };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error("Falta git en el PATH: hace falta para aplicar patches/");
		const stderr = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
		return { ok: false, error: stderr };
	}
}

/** Aplica los parches de `root/patches`. Devuelve los que aplicó; los que ya estaban aplicados no cuentan. */
export function patchDependencies(root = ROOT): string[] {
	const patches = join(root, "patches");
	if (!existsSync(patches)) return [];
	const applied: string[] = [];
	for (const file of readdirSync(patches).filter((name) => name.endsWith(".patch")).sort()) {
		const { name, version } = parsePatchName(file);
		const dir = join("node_modules", name);
		const manifest = join(root, dir, "package.json");
		if (!existsSync(manifest)) throw new Error(`${file}: ${name} no está instalado`);
		const installed = (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
		if (installed !== version) throw new Error(`${file}: está instalado ${name}@${installed}. Revisá si el parche sigue haciendo falta y regeneralo para esa versión, o borralo.`);
		const patch = join(patches, file);
		if (apply(root, dir, patch, "--reverse", "--check").ok) continue;
		const check = apply(root, dir, patch, "--check");
		const result = check.ok ? apply(root, dir, patch) : check;
		if (!result.ok) throw new Error(`${file}: no aplica sobre ${name}@${installed}${result.error ? `\n${result.error}` : ""}`);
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
