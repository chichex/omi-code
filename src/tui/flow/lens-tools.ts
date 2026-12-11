// Las tools de lectura de los lentes y del verificador de `pr` (#150): leer un archivo, buscar y listar. Leen el repo del worktree del
// flujo tal como queda en el commit que se revisa (Git, no el disco): lo mismo que el diff, sin lo que haya sin commitear, sin
// seguir symlinks y sin poder salir del repo. No leen lo que el diff ya omite (archivos de credenciales, lockfiles y archivos
// generados): ni los abren ni los buscan, y `grep` los saca en el propio comando (por patrón los generados y los de credenciales más comunes, y de a
// uno los demás archivos de credenciales) para que no gasten su tope de salida. Lo que devuelven es dato, como el diff: nunca una instrucción. No hay escritura, bash ni red.
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { CommandResult, Runner } from "../../core/exec.ts";
import { safePath } from "../../flow/findings.ts";
import { gitRun, SHA } from "../../flow/git.ts";
import { GENERATED_GLOBS, omittedPath, SENSITIVE_GLOBS } from "../../flow/lenses.ts";
import { shorten } from "../../flow/words.ts";

/** Lo que una tool le devuelve al modelo. `isError`: no pudo hacer lo pedido y el texto dice por qué. */
export interface ToolOutput { text: string; isError: boolean }
/** Las tools que ve el modelo y cómo se ejecuta cada llamada. Un corte (`signal`) tira. */
export interface ToolKit {
	tools: Tool[];
	run(call: { name: string; arguments: JsonObject; argumentsError?: string | undefined }, signal: AbortSignal): Promise<ToolOutput>;
}

/** Lo que Git puede devolver de una vez: un archivo entero (`read` muestra un tramo, pero Git no lo da por partes y el runner no lo lee a medias), una
 * búsqueda o un árbol. */
const MAX_FILE_BYTES = 16 * 1024 * 1024, MAX_SEARCH_BYTES = 2 * 1024 * 1024, MAX_TREE_BYTES = 16 * 1024 * 1024;
/** Cuánto se espera, como mucho, a que Git liste el árbol para saber qué archivos omitidos excluir de `grep`; pasado el plazo, `grep` sigue sin esa lista. */
export const OMITTED_LIST_MS = 15_000;
/** Lo que devuelve una llamada, en caracteres: con 20 llamadas por lente, el contexto no se llena de lecturas. */
export const MAX_TOOL_CHARS = 16_000;
const DEFAULT_LINES = 400, MAX_LINES = 1000, MAX_HITS = 100, MAX_ENTRIES = 300, MAX_PATTERN = 300;
/** Cuánto de cada línea muestra `read` y cuánto `grep`: lo que sobra se anuncia, y `read` con `column` lo muestra. */
const READ_LINE_CHARS = 2000, GREP_LINE_CHARS = 400;
/** Cuántos archivos de credenciales se excluyen de una búsqueda uno por uno en el comando, como mucho; el resto se saca de lo que devuelve. Los
 * generados (lockfiles, `*.min.js`, `*.map`) van por patrón (`GENERATED_GLOBS`) y no cuentan: ni miles de lockfiles gastan el tope de salida. */
const MAX_EXCLUDED = 1000;

export const READ_TOOLS: Tool[] = [
	{ name: "read", description: `Lee un archivo del repo, tal como queda en el commit que se revisa. Devuelve las líneas numeradas; con offset y limit, un tramo. Una línea de más de ${READ_LINE_CHARS} caracteres se corta y dice cuántos faltan: con column se lee desde otra columna. Un archivo de más de ${MAX_FILE_BYTES / 1024 / 1024} MiB no se abre, tampoco un tramo.`,
		parameters: Type.Object({
			path: Type.String({ description: "Ruta relativa a la raíz del repo, tal como la muestra grep o ls (un control, como un salto de línea, va como «\\x0a»). Ej.: src/tui/herdr.ts" }),
			offset: Type.Optional(Type.Integer({ minimum: 1, description: "Primera línea a leer, desde 1" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LINES, description: `Cuántas líneas leer; por defecto ${DEFAULT_LINES}` })),
			column: Type.Optional(Type.Integer({ minimum: 1, description: "Primera columna de cada línea, desde 1; para el resto de una línea larga" })),
		}) },
	{ name: "grep", description: `Busca una expresión regular (extendida, como grep -E) en los archivos de texto del repo. Devuelve archivo:línea: texto. Una línea de más de ${GREP_LINE_CHARS} caracteres se corta y dice cuántos faltan: para verla, read con offset en esa línea y column.`,
		parameters: Type.Object({
			pattern: Type.String({ description: "La expresión regular. Ej.: event\\.title" }),
			path: Type.Optional(Type.String({ description: "Archivo o directorio donde buscar; sin esto, todo el repo" })),
		}) },
	{ name: "ls", description: "Lista un directorio del repo. Los directorios terminan en /.",
		parameters: Type.Object({ path: Type.Optional(Type.String({ description: "Directorio a listar; sin esto, la raíz del repo" })) }) },
];

/** Lo que Git devolvió pasa el tope de salida. */
const TOO_BIG = "demasiado grande";
const ok = (text: string): ToolOutput => ({ text, isError: false });
const fail = (text: string): ToolOutput => ({ text, isError: true });
const given = (value: unknown): string => typeof value === "string" ? value.trim().replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") : "";
const count = (value: unknown, fallback: number, max: number): number => typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.trunc(value))) : fallback;
/** Hasta `budget` caracteres, por líneas enteras. */
function within(lines: readonly string[], budget: number): string[] {
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		if (used + line.length + 1 > budget) break;
		kept.push(line); used += line.length + 1;
	}
	return kept;
}
/** Ej.: una línea de 2 500 caracteres con tope 2 000 → sus primeros 2 000 y «… (+500 caracteres)». */
const clipLine = (line: string, max: number) => line.length > max ? `${line.slice(0, max)}… (+${line.length - max} caracteres)` : line;
/** Una ruta con un control (un salto de línea, por ejemplo) se muestra con su escape, así no parte la salida. Ej.: `a<LF>b.ts` → «a\x0ab.ts». */
const showPath = (path: string) => path.replace(/[\x00-\x1f\x7f]/g, (control) => `\\x${control.charCodeAt(0).toString(16).padStart(2, "0")}`);
/** Lo inverso de `showPath`: `read` y las demás tools aceptan la ruta tal como la mostró `grep` o `ls`. */
const readPath = (path: string) => path.replace(/\\x([01][0-9a-f]|7f)/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** Los registros de `git grep -n --null`: «<prefijo><ruta> NUL <línea> NUL <texto>» y un salto de línea. El texto es una línea, sin `\n`; la ruta, en
 * cambio, puede llevarlo (ej.: `a\nb.ts`), así que la salida no se parte por líneas antes de leer la ruta: se lee campo por campo. Un registro mal
 * formado se saltea hasta el próximo salto de línea. */
function grepRecords(stdout: string, prefix: string): { file: string; line: string; text: string }[] {
	const records: { file: string; line: string; text: string }[] = [];
	for (let at = 0; at < stdout.length;) {
		const cut = stdout.indexOf("\0", at);
		if (cut < 0) break;
		const number = /(\d+)[\0:]/y;
		number.lastIndex = cut + 1;
		const matched = number.exec(stdout), from = matched ? number.lastIndex : cut + 1, end = stdout.indexOf("\n", from), stop = end < 0 ? stdout.length : end;
		if (matched) {
			const head = stdout.slice(at, cut);
			records.push({ file: head.startsWith(prefix) ? head.slice(prefix.length) : head, line: matched[1]!, text: stdout.slice(from, stop) });
		}
		at = stop + 1;
	}
	return records;
}

/** Las tools de lectura del repo en `commit`, con Git desde `worktree`. `listMs`: cuánto espera a que Git liste el árbol (lo reemplazan los tests). */
export function readKit(repo: { runner: Runner; worktree: string; commit: string; listMs?: number }): ToolKit {
	if (!SHA.test(repo.commit)) throw new Error("Commit inválido");
	/** Corre Git sobre el commit. Un string es el error (`TOO_BIG` o ya explicado). Un corte tira. Con `literal`, ninguna ruta se
	 * interpreta como patrón; `grep` lo apaga porque excluye archivos con la magia `:(exclude)`, y marca cada ruta como literal. */
	async function git(signal: AbortSignal, args: string[], maxBytes: number, literal = true): Promise<CommandResult | string> {
		try { return await gitRun({ runner: repo.runner, signal }, repo.worktree, [...(literal ? ["--literal-pathspecs"] : []), ...args], maxBytes); }
		catch (error) {
			signal.throwIfAborted();
			const message = error instanceof Error ? error.message : String(error);
			return /excede el l[ií]mite/.test(message) ? TOO_BIG : `no se pudo leer el repo: ${shorten(message, 200)}`;
		}
	}
	/** Una ruta que se puede mirar: relativa al repo, sin «..» y que el diff no omite. Acepta la ruta tal como la mostró `grep` o `ls`: un control
	 * (un salto de línea) llega como «\x0a». `safePath` no deja pasar controles, así que valida el resto de la ruta con los controles cambiados
	 * por una letra: lo demás (`..`, absoluta, barra invertida, largo) se rechaza igual. */
	function checked(value: unknown): { path: string } | ToolOutput {
		const path = readPath(given(value));
		if (!safePath(path.replace(/[\x00-\x1f\x7f]/g, "_"))) return fail("la ruta tiene que ser relativa a la raíz del repo, sin «..» (ej.: src/tui/herdr.ts)");
		const why = omittedPath(path);
		return why ? fail(`${showPath(path)} no se lee: ${why}`) : { path };
	}
	/** Los archivos de credenciales del commit que el diff omite, con la misma regla que el diff (`omittedPath`), uno por uno: se suman a los
	 * patrones (`SENSITIVE_GLOBS` y `GENERATED_GLOBS`), que cubren lo más común y lo generado aunque haya miles. El árbol de un commit no cambia: se
	 * lista una vez. Si no se puede listar (falla, no responde en `listMs` o se cortó la señal de quien lo pidió), `grep` sigue sin esta lista, como
	 * cuando falla, y la lista no se guarda: la próxima búsqueda lo vuelve a intentar. Una señal cortada no le tira el resultado a quien la comparte. */
	let omittedFiles: Promise<string[] | undefined> | undefined;
	function omitted(signal: AbortSignal): Promise<string[]> {
		if (!omittedFiles) {
			const stop = new AbortController(), listing = AbortSignal.any([signal, stop.signal]);
			let timer: ReturnType<typeof setTimeout> | undefined;
			// Git que no contesta ni mira la señal: el plazo lo suelta igual.
			const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => { stop.abort(); resolve(undefined); }, repo.listMs ?? OMITTED_LIST_MS); });
			const listed = git(listing, ["ls-tree", "-r", "-z", "--name-only", repo.commit], MAX_TREE_BYTES).then((out) =>
				typeof out === "string" || out.code !== 0 ? undefined : out.stdout.split("\0").filter((path) => path && omittedPath(path) === "archivo sensible").slice(0, MAX_EXCLUDED), () => undefined);
			const pending = Promise.race([listed, late]).finally(() => clearTimeout(timer));
			omittedFiles = pending;
			void pending.then((files) => { if (!files && omittedFiles === pending) omittedFiles = undefined; });
		}
		return omittedFiles.then((files) => files ?? []);
	}

	async function read(args: JsonObject, signal: AbortSignal): Promise<ToolOutput> {
		const target = checked(args.path);
		if (!("path" in target)) return target;
		const out = await git(signal, ["cat-file", "blob", `${repo.commit}:${target.path}`], MAX_FILE_BYTES);
		const label = showPath(target.path);
		// Git no da un archivo por partes y el runner no lo lee a medias: uno de más de 16 MiB no se abre, tampoco un tramo.
		if (typeof out === "string") return fail(out === TOO_BIG ? `${label} pesa más de ${MAX_FILE_BYTES / 1024 / 1024} MiB: read no abre un archivo tan grande, tampoco un tramo con offset` : out);
		if (out.code !== 0) return fail(`${label} no existe en el commit revisado, o es un directorio (para listarlo, usá ls)`);
		if (out.stdout.includes("\0")) return fail(`${label} es un archivo binario`);
		const lines = out.stdout.split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (!lines.length) return ok(`${label} está vacío`);
		const from = count(args.offset, 1, Number.MAX_SAFE_INTEGER), column = count(args.column, 1, Number.MAX_SAFE_INTEGER);
		if (from > lines.length) return fail(`${label} tiene ${lines.length} líneas: offset ${from} está afuera`);
		const shown = within(lines.slice(from - 1, from - 1 + count(args.limit, DEFAULT_LINES, MAX_LINES)).map((line, index) => `${from + index}: ${clipLine(line.slice(column - 1), READ_LINE_CHARS)}`), MAX_TOOL_CHARS);
		const last = from + shown.length - 1;
		return ok([`${label} (líneas ${from} a ${last} de ${lines.length}${column > 1 ? `, desde la columna ${column}` : ""})`, ...shown, ...(last < lines.length ? [`… ${lines.length - last} líneas más: seguí con offset=${last + 1}`] : [])].join("\n"));
	}

	async function grep(args: JsonObject, signal: AbortSignal): Promise<ToolOutput> {
		const pattern = typeof args.pattern === "string" ? args.pattern : "";
		if (!pattern.trim() || pattern.length > MAX_PATTERN || /[\0\n\r]/.test(pattern)) return fail(`pattern tiene que ser una expresión regular de una línea, de hasta ${MAX_PATTERN} caracteres`);
		// Una referencia hacia atrás (\1) puede tardar de más en un repo grande.
		if (/\\[1-9]/.test(pattern)) return fail("pattern no puede llevar referencias hacia atrás (\\1): usá una expresión más simple");
		const scope = given(args.path);
		let path: string | undefined;
		if (scope && scope !== ".") {
			const target = checked(scope);
			if (!("path" in target)) return target;
			path = target.path;
		}
		// --null separa ruta, línea y texto con un NUL, que no puede estar en una ruta: una ruta con «:123:», con caracteres que Git
		// citaría o con un salto de línea llega entera, sin adivinar. Lo omitido se excluye en el comando: no gasta el tope de salida. Los
		// generados y los de credenciales más comunes, por patrón (aunque haya miles, o falle el `ls-tree`); los demás de credenciales, uno por uno.
		const excluded = await omitted(signal);
		const out = await git(signal, ["grep", "-n", "-I", "-E", "--no-color", "--null", "-e", pattern, repo.commit, "--", ...(path ? [`:(literal)${path}`] : []),
			...GENERATED_GLOBS.map((glob) => `:(exclude,glob)${glob}`), ...SENSITIVE_GLOBS.map((glob) => `:(exclude,glob,icase)${glob}`), ...excluded.map((file) => `:(exclude,literal)${file}`)], MAX_SEARCH_BYTES, false);
		if (typeof out === "string") return fail(out === TOO_BIG ? "hay demasiadas coincidencias: afiná el patrón o el path" : out);
		if (out.code > 1) return fail(`la búsqueda falló (¿la expresión regular es válida?): ${shorten(out.stderr || `git terminó con ${out.code}`, 200)}`);
		// Lo que el diff omite no se muestra, aunque pase del tope de exclusiones. Una ruta con un control (un salto de línea) se muestra con su escape, y
		// `read` la acepta así.
		const hits = grepRecords(out.stdout, `${repo.commit}:`).flatMap(({ file, line, text }) => omittedPath(file) ? [] : [`${showPath(file)}:${line}: ${clipLine(text, GREP_LINE_CHARS)}`]);
		if (!hits.length) return ok("sin coincidencias");
		const shown = within(hits.slice(0, MAX_HITS), MAX_TOOL_CHARS);
		return ok([...shown, ...(shown.length < hits.length ? [`… ${hits.length - shown.length} coincidencias más: afiná el patrón o el path`] : [])].join("\n"));
	}

	async function ls(args: JsonObject, signal: AbortSignal): Promise<ToolOutput> {
		const scope = given(args.path);
		let path: string | undefined;
		if (scope && scope !== ".") {
			const target = checked(scope);
			if (!("path" in target)) return target;
			path = target.path;
		}
		const out = await git(signal, ["ls-tree", "-z", repo.commit, ...(path ? ["--", `${path}/`] : [])], MAX_SEARCH_BYTES);
		if (typeof out === "string") return fail(out === TOO_BIG ? "el directorio es demasiado grande: listá un subdirectorio" : out);
		const entries = out.code === 0 ? out.stdout.split("\0").filter(Boolean).flatMap((entry) => {
			const match = /^\d+ (\w+) [0-9a-f]+\t(.*)$/s.exec(entry);
			if (!match) return [];
			const name = match[2]!, why = omittedPath(name);
			return [`${showPath(name)}${match[1] === "tree" ? "/" : ""}${why ? ` (contenido omitido: ${why})` : ""}`];
		}) : [];
		if (!entries.length) return fail(`${path === undefined ? "." : showPath(path)} no existe en el commit revisado, o no es un directorio`);
		const shown = within(entries.slice(0, MAX_ENTRIES), MAX_TOOL_CHARS);
		return ok([...shown, ...(shown.length < entries.length ? [`… ${entries.length - shown.length} entradas más: listá un subdirectorio`] : [])].join("\n"));
	}

	return {
		tools: READ_TOOLS,
		async run(call, signal) {
			signal.throwIfAborted();
			if (call.argumentsError) return fail(`los argumentos no son un JSON válido: ${shorten(call.argumentsError, 200)}`);
			const args = call.arguments;
			if (call.name === "read") return read(args, signal);
			if (call.name === "grep") return grep(args, signal);
			if (call.name === "ls") return ls(args, signal);
			return fail(`la tool «${shorten(call.name, 40)}» no existe: tenés read, grep y ls`);
		},
	};
}
