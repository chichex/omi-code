// El worktree inline de OMI Flow (#133): mientras un flujo tiene la sesión, read, edit, write, grep, find y ls trabajan
// en su worktree y rechazan rutas de afuera, también las absolutas y las que salen por un symlink. Pi resuelve una ruta
// absoluta sin mirar el cwd y sus tools prefieren `ctx.cwd` al suyo: por eso cada llamada recibe un ctx con el worktree.
// Sin flujo, cada tool se comporta como la de Pi.
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Static, TSchema } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Lo que la extensión del flujo comparte con las demás del proceso: qué worktree tiene cada sesión (lo leen las tools y
 * bash) y si el flujo tiene puesto el modelo del Implementador (el Orquestador del chat no lo pisa mientras tanto). */
export class FlowWorkspaceLink {
	private readonly roots = new Map<string, string>();
	modelHeld = false;
	set(sessionId: string, root: string | undefined): void {
		if (root === undefined) this.roots.delete(sessionId); else this.roots.set(sessionId, root);
	}
	/** El worktree del flujo de esa sesión; undefined: la sesión trabaja en su cwd. */
	root(ctx: Pick<ExtensionContext, "sessionManager">): string | undefined { return this.roots.get(ctx.sessionManager.getSessionId()); }
	/** Dónde trabaja la sesión: el worktree del flujo o su cwd. */
	cwd(ctx: Pick<ExtensionContext, "sessionManager" | "cwd">): string { return this.root(ctx) ?? ctx.cwd; }
}

// Como normalizePath de Pi con normalizeUnicodeSpaces y stripAtPrefix: la ruta que se valida es la que la tool abre.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
function piPath(input: string): string {
	let path = input.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return /^file:\/\//.test(path) ? fileURLToPath(path) : path;
}
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };
const missing = (error: unknown) => error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

/** Dónde cae de verdad una ruta que quizás todavía no existe: el ancestro que existe, resuelto, más lo que falta. Un symlink
 * colgante en el camino no cuenta como «lo que falta»: crearía su destino, quién sabe dónde. */
async function physical(path: string): Promise<string> {
	try { return await realpath(path); }
	catch (error) {
		if (!missing(error) || dirname(path) === path) throw error;
		if (await lstat(path).then((entry) => entry.isSymbolicLink(), () => false)) throw new Error(`${path} es un symlink a algo que no existe`);
		return join(await physical(dirname(path)), basename(path));
	}
}

/** read: la ruta tiene que existir (si no, read de Pi prueba variantes del nombre que nadie validó); look: grep, find y ls. */
type Mode = "read" | "look" | "write";

export class OutsideWorktreeError extends Error {
	constructor(root: string, path: string, why = "queda fuera del worktree del flujo") {
		super(`${path} ${why} (${root}). Usá rutas dentro del worktree; para trabajar en otro lado, /omi-flow stop.`);
		this.name = "OutsideWorktreeError";
	}
}

/** La ruta absoluta dentro del worktree, o un error si sale. `write`: además, nada bajo `.git` ni a través de un symlink. */
export async function worktreePath(root: string, input: string, mode: Mode): Promise<string> {
	const raw = piPath(input);
	const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
	const realRoot = await realpath(root);
	let real: string;
	try { real = await physical(target); }
	catch (error) { if (error instanceof Error && /symlink a algo que no existe/.test(error.message)) throw new OutsideWorktreeError(root, input, "pasa por un symlink colgante"); throw error; }
	if (!inside(realRoot, real)) throw new OutsideWorktreeError(root, input);
	if (mode === "read") await lstat(target).catch(() => { throw new Error(`No existe ${input} en el worktree del flujo (${root})`); });
	if (mode === "write") {
		if (relative(realRoot, real).split(sep)[0] === ".git") throw new OutsideWorktreeError(root, input, "es parte de Git del worktree y no se edita");
		try { if ((await lstat(target)).isSymbolicLink()) throw new OutsideWorktreeError(root, input, "es un symlink: se edita su destino"); }
		catch (error) { if (!missing(error)) throw error; }
	}
	return target;
}

/** Una tool de Pi atada al worktree: valida la ruta que va a abrir y la corre con ese cwd. */
function bound<P extends TSchema, D, S>(pi: ExtensionAPI, link: FlowWorkspaceLink, cwd: string, create: (cwd: string) => ToolDefinition<P, D, S>, mode: Mode, pathOf: (params: Static<P>) => unknown): void {
	pi.registerTool({ ...create(cwd), async execute(id, params, signal, onUpdate, ctx) {
		const root = link.root(ctx);
		if (root === undefined) return create(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
		const path = pathOf(params);
		if (typeof path !== "string") throw new Error("Falta la ruta");
		await worktreePath(root, path, mode);
		const at: typeof ctx = Object.create(ctx, { cwd: { value: root } });
		return create(root).execute(id, params, signal, onUpdate, at);
	} });
}

/** Reemplaza las tools de archivos de Pi por las mismas, atadas al worktree del flujo cuando la sesión tiene uno. */
export async function registerWorkspaceTools(pi: ExtensionAPI, link: FlowWorkspaceLink, cwd: string): Promise<void> {
	const pkg = await import("@earendil-works/pi-coding-agent");
	bound(pi, link, cwd, pkg.createReadToolDefinition, "read", (p) => p.path);
	bound(pi, link, cwd, pkg.createEditToolDefinition, "write", (p) => p.path);
	bound(pi, link, cwd, pkg.createWriteToolDefinition, "write", (p) => p.path);
	// grep y find de Pi pasan `--` antes del patrón: el patrón no puede ser una opción de rg ni de fd.
	bound(pi, link, cwd, pkg.createGrepToolDefinition, "look", (p) => p.path ?? ".");
	bound(pi, link, cwd, pkg.createFindToolDefinition, "look", (p) => p.path ?? ".");
	bound(pi, link, cwd, pkg.createLsToolDefinition, "look", (p) => p.path ?? ".");
}
