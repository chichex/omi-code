// #150: las tools de lectura de los lentes y del verificador (read, grep y ls), con Git real sobre un repo temporal. `grep` separa ruta,
// línea y texto con --null y saca en el propio comando lo que el diff omite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CommandOptions, CommandResult, Runner } from "../src/core/exec.ts";
import { processRunner } from "../src/core/exec.ts";
import { readKit, type ToolKit } from "../src/tui/flow/lens-tools.ts";

/** Un repo con `files` commiteados y las tools sobre ese commit. `runner` envuelve al de siempre para ver qué se le pide a Git. */
async function repo(t: TestContext, files: Record<string, string>, runner: Runner = processRunner, listMs?: number): Promise<{ kit: ToolKit; root: string; commit: string }> {
	const root = await mkdtemp(join(tmpdir(), "omi-lens-tools-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-q", "-b", "main"); git("config", "user.email", "test@example.test"); git("config", "user.name", "Test"); git("config", "commit.gpgsign", "false");
	for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
	git("add", "-f", "."); git("commit", "-q", "-m", "chore: inicial");
	const commit = git("rev-parse", "HEAD");
	return { kit: readKit({ runner, worktree: root, commit, ...(listMs ? { listMs } : {}) }), root, commit };
}
const run = (kit: ToolKit, name: string, args: Record<string, string | number>) => kit.run({ name, arguments: args }, new AbortController().signal);
const SECRET = "CREDENCIAL_SECRETA_9f3a";

test("lens-tools: grep separa ruta, línea y texto sin adivinar: una ruta con «:123:» o con caracteres no ASCII no deja pasar un archivo que el diff omite", async (t) => {
	const { kit } = await repo(t, {
		"foo:123:/.env": `NEEDLE=${SECRET}\n`, "ñandú/.env": `NEEDLE=${SECRET}\n`, "a:1:b/credentials.json": `{"NEEDLE":"${SECRET}"}\n`, "dir con espacio/id_rsa": `NEEDLE ${SECRET}\n`,
		"src/colon.ts": 'export const k = "NEEDLE a:12:b";\nexport const second = 2;\n', "ñandú/código.ts": "export const NEEDLE = 1;\n", "foo:123:/ok.ts": "export const NEEDLE = 2;\n",
	});
	const hits = (await run(kit, "grep", { pattern: "NEEDLE" })).text.split("\n").sort();
	assert.deepEqual(hits, ['foo:123:/ok.ts:1: export const NEEDLE = 2;', 'src/colon.ts:1: export const k = "NEEDLE a:12:b";', "ñandú/código.ts:1: export const NEEDLE = 1;"].sort(), "la ruta con «:123:» y la no ASCII llegan enteras, y el texto con «:12:» también");
	const all = JSON.stringify(await Promise.all([run(kit, "grep", { pattern: "NEEDLE" }), run(kit, "grep", { pattern: "CREDENCIAL" }), run(kit, "grep", { pattern: "NEEDLE", path: "foo:123:" }), run(kit, "grep", { pattern: "NEEDLE", path: "ñandú" })]));
	assert.ok(!all.includes(SECRET), "ni el valor ni el archivo de credenciales llegan al modelo");
	assert.equal((await run(kit, "grep", { pattern: "CREDENCIAL" })).text, "sin coincidencias");
	// Buscar en un directorio o en un archivo con «:» en el nombre; el patrón de la ruta no se interpreta.
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE", path: "foo:123:" })).text, "foo:123:/ok.ts:1: export const NEEDLE = 2;");
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE", path: "src/colon.ts" })).text, 'src/colon.ts:1: export const k = "NEEDLE a:12:b";');
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE", path: "src/*.ts" })).text, "sin coincidencias", "un * en la ruta es un nombre, no un patrón");
	assert.deepEqual(await run(kit, "read", { path: "foo:123:/.env" }), { text: "foo:123:/.env no se lee: archivo sensible", isError: true });
	assert.deepEqual(await run(kit, "read", { path: "ñandú/.env" }), { text: "ñandú/.env no se lee: archivo sensible", isError: true });
});

test("lens-tools: grep saca lo que el diff omite en el propio comando: un lockfile gigante no gasta el tope de salida", async (t) => {
	const lines = Array.from({ length: 70_000 }, (_, i) => `    "NEEDLE ${i}": "${"x".repeat(25)}",`).join("\n");
	const asked: string[][] = [], listed: string[][] = [];
	const spy: Runner = { run: (command: string, args: string[], options?: CommandOptions): Promise<CommandResult> => { if (args.includes("grep")) asked.push(args); if (args.includes("ls-tree")) listed.push(args); return processRunner.run(command, args, options); } };
	const { kit } = await repo(t, { "package-lock.json": `${lines}\n`, "web/yarn.lock": `${lines}\n`, "dist/app.min.js": `NEEDLE ${"y".repeat(100)}\n`, "dist/app.js.map": "NEEDLE map\n", "config/.env": `NEEDLE=${SECRET}\n`, "src/a.ts": "export const NEEDLE = 1;\n" }, spy);
	assert.ok(lines.length > 2 * 1024 * 1024, "cada lockfile pasa por sí solo el tope de salida de la búsqueda");
	const result = await run(kit, "grep", { pattern: "NEEDLE" });
	assert.deepEqual(result, { text: "src/a.ts:1: export const NEEDLE = 1;", isError: false }, "sólo lo que el diff no omite, y sin «demasiadas coincidencias»");
	// Se pidió con --null; lo generado se excluye por patrón y los archivos de credenciales, uno por uno y literales; el patrón y las rutas no se mezclan.
	const args = asked[0]!;
	assert.ok(args.includes("--null")); assert.ok(!args.includes("--literal-pathspecs"), "grep necesita la magia :(exclude); marca cada ruta como literal");
	for (const glob of ["**/package-lock.json", "**/yarn.lock", "**/?*.min.js", "**/?*.map"]) assert.ok(args.includes(`:(exclude,glob)${glob}`), glob);
	assert.ok(args.includes(":(exclude,literal)config/.env")); assert.ok(!args.some((arg) => arg.startsWith(":(exclude,literal)") && /lock|min\.js|\.map/.test(arg)), "lo generado no se excluye uno por uno");
	assert.ok(!args.some((arg) => arg.includes("src/a.ts")), "lo que se lee no se excluye");
	// Con un path, ese path va literal y las exclusiones también.
	asked.length = 0;
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE", path: "dist" })).text, "sin coincidencias", "dist sólo tiene lo omitido");
	assert.ok(asked[0]!.includes(":(literal)dist"));
	// La lista de omitidos se arma una vez por commit, no por búsqueda.
	assert.equal(asked.length, 1); assert.equal(listed.length, 1, "dos búsquedas, un solo ls-tree");
});

test("lens-tools (#164 A4): lo generado se excluye por patrón, no uno por uno: con más lockfiles que el tope de exclusiones, o sin poder listar el árbol, ninguno gasta el tope de salida", async (t) => {
	const lines = Array.from({ length: 9000 }, (_, i) => `    "NEEDLE ${i}": "${"x".repeat(25)}",`).join("\n");
	const files: Record<string, string> = { "src/a.ts": "export const NEEDLE = 1;\n" };
	// Mil lockfiles chicos que van primero (el orden del árbol) y diez grandes que quedan después del tope de 1 000 exclusiones por archivo.
	for (let i = 0; i < 1000; i++) files[`a${String(i).padStart(4, "0")}/package-lock.json`] = "{}\n";
	for (let i = 0; i < 10; i++) files[`zz${i}/package-lock.json`] = `${lines}\n`;
	assert.ok(lines.length * 10 > 2 * 1024 * 1024, "los diez grandes, juntos, pasan el tope de salida de la búsqueda");
	const { kit } = await repo(t, files);
	// Antes los diez grandes no se excluían y el modelo recibía «hay demasiadas coincidencias» para una búsqueda común.
	assert.deepEqual(await run(kit, "grep", { pattern: "NEEDLE" }), { text: "src/a.ts:1: export const NEEDLE = 1;", isError: false });
	// Si ni siquiera se puede listar el árbol no hay exclusiones por archivo, pero los patrones siguen.
	const blind: Runner = { run: (command, args, options) => args.includes("ls-tree") ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal" }) : processRunner.run(command, args, options) };
	const { kit: unlisted } = await repo(t, { "package-lock.json": `${lines}\n`.repeat(6), "src/a.ts": "export const NEEDLE = 1;\n" }, blind);
	assert.deepEqual(await run(unlisted, "grep", { pattern: "NEEDLE" }), { text: "src/a.ts:1: export const NEEDLE = 1;", isError: false });
});

test("lens-tools (#164 A7): read con offset lee un tramo de un archivo de más de 1 MiB; uno de más de 16 MiB se rechaza y remite a grep", async (t) => {
	const text = `${Array.from({ length: 60_000 }, (_, i) => `línea ${i} ${"x".repeat(30)}`).join("\n")}\n`;
	assert.ok(Buffer.byteLength(text) > 1024 * 1024, "pasa el tope de antes");
	const { kit } = await repo(t, { "data/big.txt": text, "data/huge.txt": "a".repeat(17 * 1024 * 1024) });
	// grep remite a read con offset para el resto de una línea larga: tiene que andar también en un archivo grande.
	assert.deepEqual((await run(kit, "read", { path: "data/big.txt", offset: 59_000, limit: 3 })).text.split("\n"), [
		"data/big.txt (líneas 59000 a 59002 de 60000)", `59000: línea 58999 ${"x".repeat(30)}`, `59001: línea 59000 ${"x".repeat(30)}`, `59002: línea 59001 ${"x".repeat(30)}`, "… 998 líneas más: seguí con offset=59003",
	]);
	// Un archivo que no se puede abrir lo dice claro, y no remite a `grep` (que remite a `read` para el resto de una línea larga: un círculo).
	const huge = await run(kit, "read", { path: "data/huge.txt", offset: 2 });
	assert.deepEqual(huge, { text: "data/huge.txt pesa más de 16 MiB: read no abre un archivo tan grande, tampoco un tramo con offset", isError: true }); assert.doesNotMatch(huge.text, /grep/);
	assert.match(kit.tools.find((tool) => tool.name === "read")!.description, /Un archivo de más de 16 MiB no se abre, tampoco un tramo\./);
});

test("lens-tools (#164 h3 de #165): los archivos de credenciales más comunes también se excluyen de `grep` por patrón, no sólo uno por uno: sin poder listar el árbol, ninguno gasta el tope de salida; y lo que el diff sí muestra se sigue buscando", async (t) => {
	const lines = Array.from({ length: 9000 }, (_, i) => `    "NEEDLE ${i}": "${"x".repeat(25)}",`).join("\n");
	const files: Record<string, string> = { "src/a.ts": "export const NEEDLE = 1;\n", ".env.example": "NEEDLE=ejemplo\n", "src/credentials.ts": "export const NEEDLE = 2;\n" };
	// Seis archivos de credenciales de ~400 KB cada uno: juntos pasan el tope de salida de la búsqueda (2 MiB).
	for (const path of ["a/.env", "b/.env.local", "c/credentials.json", "d/id_rsa", "e/server.PEM", "f/.NPMRC"]) files[path] = `${lines}\n`;
	assert.ok(lines.length * 6 > 2 * 1024 * 1024, "juntos pasan el tope de salida");
	const asked: string[][] = [];
	// `ls-tree` falla: no hay exclusión por archivo. Antes, una búsqueda común devolvía «hay demasiadas coincidencias».
	const blind: Runner = { run: (command, args, options) => { if (args.includes("grep")) asked.push(args); return args.includes("ls-tree") ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal" }) : processRunner.run(command, args, options); } };
	const { kit } = await repo(t, files, blind);
	const out = await run(kit, "grep", { pattern: "NEEDLE" });
	assert.deepEqual(out.text.split("\n").sort(), [".env.example:1: NEEDLE=ejemplo", "src/a.ts:1: export const NEEDLE = 1;", "src/credentials.ts:1: export const NEEDLE = 2;"], "se busca en lo que el diff muestra, y en nada de lo que omite");
	assert.equal(out.isError, false);
	for (const glob of ["**/.env", "**/.env.local", "**/credentials.json", "**/id_rsa", "**/?*.pem", "**/.npmrc"]) assert.ok(asked[0]!.includes(`:(exclude,glob,icase)${glob}`), glob);
	assert.ok(!asked[0]!.includes(":(exclude,glob,icase)**/.env.example") && !asked[0]!.some((arg) => /credentials\.ts/.test(arg)), "lo que el diff muestra no se excluye");
});

test("lens-tools (#164 h11 y h12 de #165): `read`, `ls` y `grep` aceptan la ruta tal como la muestra `grep`: un salto de línea va como «\\x0a» y el lente puede abrir el archivo y seguir una línea larga", async (t) => {
	const long = `${"a".repeat(500)}FIN`;
	const { kit } = await repo(t, { "a\nb.ts": `export const NEEDLE = "${long}";\nsegunda\n`, "dir\n/ok.ts": "export const NEEDLE = 2;\n", "src/c.ts": "export const NEEDLE = 3;\n" });
	const line = `export const NEEDLE = "${long}";`, hits = (await run(kit, "grep", { pattern: "NEEDLE" })).text.split("\n").sort();
	assert.ok(hits.includes(`a\\x0ab.ts:1: ${line.slice(0, 400)}… (+${line.length - 400} caracteres)`), hits.join("|"));
	assert.ok(hits.includes("dir\\x0a/ok.ts:1: export const NEEDLE = 2;"));
	// Antes `read` rechazaba la ruta: la barra invertida del escape y el control real no pasan `safePath`.
	assert.deepEqual(await run(kit, "read", { path: "a\\x0ab.ts", offset: 1, limit: 1, column: 400 }), { text: `a\\x0ab.ts (líneas 1 a 1 de 2, desde la columna 400)\n1: ${line.slice(399)}\n… 1 líneas más: seguí con offset=2`, isError: false });
	assert.equal((await run(kit, "read", { path: "a\\x0ab.ts", offset: 2 })).text.split("\n")[1], "2: segunda");
	assert.equal((await run(kit, "read", { path: "dir\\x0a/ok.ts" })).text, "dir\\x0a/ok.ts (líneas 1 a 1 de 1)\n1: export const NEEDLE = 2;");
	assert.deepEqual((await run(kit, "ls", {})).text.split("\n").sort(), ["a\\x0ab.ts", "dir\\x0a/", "src/"]);
	assert.equal((await run(kit, "ls", { path: "dir\\x0a" })).text, "dir\\x0a/ok.ts");
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE", path: "dir\\x0a" })).text, "dir\\x0a/ok.ts:1: export const NEEDLE = 2;");
	// Lo demás de la ruta se valida igual: un «..» o una barra invertida suelta no pasan por más escapes que lleve.
	for (const path of ["a\\b.ts", "/a\\x0ab.ts", "a/../b\\x0a", "a\\x0a/../../etc"]) { const out = await run(kit, "read", { path }); assert.equal(out.isError, true, path); assert.match(out.text, /^la ruta tiene que ser relativa a la raíz del repo/, path); }
	assert.match((await run(kit, "read", { path: "a\\x0ac.ts" })).text, /^a\\x0ac\.ts no existe en el commit revisado/);
});

test("lens-tools (#164 h-omitidos de #165): el listado del árbol que no responde en su plazo no cuelga la búsqueda ni se guarda: `grep` sigue sin la lista por archivo y la próxima búsqueda lo vuelve a intentar", async (t) => {
	let listed = 0;
	// La primera vez que se lista el árbol, Git no contesta ni mira la señal; las siguientes, sí.
	const hung: Runner = { run: (command, args, options) => { if (args.includes("ls-tree") && ++listed === 1) return new Promise<CommandResult>(() => {}); return processRunner.run(command, args, options); } };
	const { kit } = await repo(t, { "src/a.ts": "export const NEEDLE = 1;\n", ".env": `NEEDLE=${SECRET}\n` }, hung, 50);
	// Antes la búsqueda esperaba para siempre a un listado que no iba a volver: el cache guardaba la promesa colgada.
	const first = await Promise.race([run(kit, "grep", { pattern: "NEEDLE" }), new Promise<string>((resolve) => setTimeout(() => resolve("colgado"), 3000))]);
	assert.deepEqual(first, { text: "src/a.ts:1: export const NEEDLE = 1;", isError: false });
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE" })).text, "src/a.ts:1: export const NEEDLE = 1;"); assert.equal(listed, 2, "lo que no se pudo listar no se guardó");
	// Esta vez el listado anduvo: se guarda, y no se vuelve a pedir.
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE" })).text, "src/a.ts:1: export const NEEDLE = 1;"); assert.equal(listed, 2);
});

test("lens-tools (#164 h-omitidos de #165): una señal cortada de quien pidió el listado no le tira la búsqueda a quien lo comparte, y el listado no se guarda", async (t) => {
	let listed = 0;
	// El primer listado se corta con la señal, como el de un runner real.
	const spy: Runner = { run: (command, args, options) => {
		if (args.includes("ls-tree") && ++listed === 1) return new Promise<CommandResult>((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
		return processRunner.run(command, args, options);
	} };
	const { kit } = await repo(t, { "src/a.ts": "export const NEEDLE = 1;\n", ".env": `NEEDLE=${SECRET}\n` }, spy);
	const cut = new AbortController();
	const first = kit.run({ name: "grep", arguments: { pattern: "NEEDLE" } }, cut.signal), second = run(kit, "grep", { pattern: "NEEDLE" });
	setTimeout(() => cut.abort(), 20);
	await assert.rejects(first, "la búsqueda de la señal cortada se corta");
	// Antes la segunda recibía el rechazo del listado de la primera y fallaba con «la tool falló».
	assert.deepEqual(await second, { text: "src/a.ts:1: export const NEEDLE = 1;", isError: false });
	assert.equal((await run(kit, "grep", { pattern: "NEEDLE" })).isError, false); assert.equal(listed, 2, "el listado cortado no se guardó");
});

test("lens-tools (#164 A8): grep lee una ruta con un salto de línea entera: no la pierde ni se la atribuye a otro archivo", async (t) => {
	const { kit } = await repo(t, { "a\nb.ts": "export const NEEDLE = 1;\n", "src/c.ts": "export const NEEDLE = 2;\n", "dir\n/.env": `NEEDLE=${SECRET}\n` });
	const out = await run(kit, "grep", { pattern: "NEEDLE" });
	// Antes la salida se cortaba por \n antes de separar la ruta: «a\nb.ts» se perdía o aparecía como «b.ts». Se muestra con el salto escapado: una ruta no parte la salida.
	assert.deepEqual(out.text.split("\n").sort(), ["a\\x0ab.ts:1: export const NEEDLE = 1;", "src/c.ts:1: export const NEEDLE = 2;"]);
	assert.ok(!out.text.includes(SECRET), "y el archivo de credenciales, con el salto en el directorio, tampoco llega");
});

test("lens-tools: read dice cuántos caracteres le faltan a una línea larga y deja leer el resto con column; grep también avisa", async (t) => {
	const long = `${"a".repeat(2500)}FIN`;
	const { kit } = await repo(t, { "src/long.ts": `${long}\nsegunda\n`, "src/grep.ts": `const x = "${"b".repeat(500)}FIN";\n` });
	const first = (await run(kit, "read", { path: "src/long.ts" })).text.split("\n");
	assert.equal(first[0], "src/long.ts (líneas 1 a 2 de 2)"); assert.equal(first[1], `1: ${"a".repeat(2000)}… (+503 caracteres)`); assert.equal(first[2], "2: segunda");
	const rest = (await run(kit, "read", { path: "src/long.ts", offset: 1, limit: 1, column: 2001 })).text.split("\n");
	assert.equal(rest[0], "src/long.ts (líneas 1 a 1 de 2, desde la columna 2001)"); assert.equal(rest[1], `1: ${"a".repeat(500)}FIN`, "el resto de la línea, sin avisos"); assert.equal(rest[2], "… 1 líneas más: seguí con offset=2");
	const hit = (await run(kit, "grep", { pattern: "FIN", path: "src/grep.ts" })).text;
	assert.match(hit, /^src\/grep\.ts:1: const x = "b{389}… \(\+\d+ caracteres\)$/); assert.match(hit, new RegExp(`\\(\\+${`const x = "${"b".repeat(500)}FIN";`.length - 400} caracteres\\)$`));
});

test("lens-tools: read, grep y ls siguen rechazando lo de afuera del repo y lo que el diff omite; ls marca lo omitido", async (t) => {
	const { kit } = await repo(t, { ".env": `X=${SECRET}\n`, "package-lock.json": "{}\n", "src/a.ts": "export const a = 1;\n", "ñandú/.env": `X=${SECRET}\n`, "ñandú/ok.ts": "ok\n" });
	for (const path of ["../fuera", "/etc/passwd", "a/../b", "a\\b"]) { const out = await run(kit, "read", { path }); assert.equal(out.isError, true, path); assert.match(out.text, /^la ruta tiene que ser relativa a la raíz del repo/, path); }
	assert.deepEqual((await run(kit, "ls", {})).text.split("\n"), [".env (contenido omitido: archivo sensible)", "package-lock.json (contenido omitido: lockfile o archivo generado)", "src/", "ñandú/"]);
	assert.deepEqual((await run(kit, "ls", { path: "ñandú" })).text.split("\n"), ["ñandú/.env (contenido omitido: archivo sensible)", "ñandú/ok.ts"]);
	assert.equal((await run(kit, "grep", { pattern: "SECRETA" })).text, "sin coincidencias");
	assert.match((await run(kit, "grep", { pattern: "(" })).text, /^la búsqueda falló/);
	assert.match((await run(kit, "grep", { pattern: "a", path: ".env" })).text, /^\.env no se lee: archivo sensible$/);
	assert.match((await run(kit, "grep", { pattern: "(a)\\1" })).text, /^pattern no puede llevar referencias hacia atrás/);
});
