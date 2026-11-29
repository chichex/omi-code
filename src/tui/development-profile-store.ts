import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseProfileCatalog, parseProfileSelection, type ProfileSelection } from "../harness/model-profiles.ts";

export interface ProfileWorkIdentity { commonDir: string; issue: number; url: string }
const selectionFile = ({ commonDir, issue, url }: ProfileWorkIdentity) =>
	`work-${createHash("sha256").update(JSON.stringify([commonDir, issue, url])).digest("hex")}.json`;
const MAX_BYTES = 512 * 1024;
const errorCode = (error: unknown): string | undefined =>
	error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;

async function localDirectory(path: string): Promise<void> {
	const info = await lstat(path);
	if (info.isSymbolicLink()) throw new Error("El directorio de perfiles no puede ser un enlace simbólico.");
	if (!info.isDirectory() || (info.mode & 0o022) !== 0 || (process.getuid && info.uid !== process.getuid())) {
		throw new Error("El directorio de perfiles debe ser local y escribible sólo por su dueño.");
	}
}
async function readLocal(dir: string, name: string, invalid: string): Promise<unknown> {
	try {
		await localDirectory(dir);
		const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > MAX_BYTES || (info.mode & 0o022) !== 0 || (process.getuid && info.uid !== process.getuid())) {
				throw new Error(`${invalid}: no es un archivo local válido.`);
			}
			const buffer = Buffer.alloc(info.size + 1);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
			if (bytesRead !== info.size) throw new Error(`${invalid}: cambió mientras se leía.`);
			try { return JSON.parse(buffer.toString("utf8", 0, bytesRead)); }
			catch { throw new Error(`${invalid}: JSON corrupto.`); }
		} finally { await file.close(); }
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		if (errorCode(error) === "ELOOP") throw new Error(`${invalid}: el archivo es un enlace simbólico.`);
		throw error;
	}
}
async function saveLocal(dir: string, name: string, value: unknown, replace: boolean): Promise<void> {
	const content = JSON.stringify(value) + "\n";
	if (Buffer.byteLength(content) > MAX_BYTES) throw new Error("La configuración de perfiles es demasiado grande.");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await localDirectory(dir);
	const target = join(dir, name), tmp = join(dir, `${randomUUID()}.tmp`);
	try {
		await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
		if (replace) await rename(tmp, target);
		else await link(tmp, target);
	} finally { await rm(tmp, { force: true }); }
}

/** Sólo el host construye este store, con su agentDir: no usar cwd, .git, KB ni settings del proyecto. */
export function modelProfileStore(agentDir: string) {
	const dir = join(agentDir, "development-model-profiles");
	const readSelection = async (work: ProfileWorkIdentity): Promise<ProfileSelection | undefined> => {
		const value = await readLocal(dir, selectionFile(work), "Selección guardada de perfil inválida");
		return value === undefined ? undefined : parseProfileSelection(value);
	};
	return {
		async readCatalog() {
			const value = await readLocal(dir, "catalog.json", "Catálogo de perfiles inválido");
			return parseProfileCatalog(value === undefined ? { version: 1, defaultProfile: null, profiles: [] } : value);
		},
		async saveCatalog(value: unknown) { await saveLocal(dir, "catalog.json", parseProfileCatalog(value), true); },
		readSelection,
		async pinSelection(work: ProfileWorkIdentity, selection: ProfileSelection): Promise<ProfileSelection> {
			const value = parseProfileSelection(selection);
			try { await saveLocal(dir, selectionFile(work), value, false); return value; }
			catch (error) {
				if (errorCode(error) !== "EEXIST") throw error;
				const saved = await readSelection(work);
				if (saved === undefined) throw new Error("No se pudo recuperar la selección guardada.");
				return saved;
			}
		},
	};
}
