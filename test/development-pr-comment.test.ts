// El plazo de cada POST de un comentario de OMI no depende de que otro handle mantenga vivo el proceso. Con
// AbortSignal.timeout (un timer unref) un `gh` colgado sin otros handles dejaba el proceso salir con la promesa pendiente:
// en Node 22, node:test cortaba el archivo con «Promise resolution is still pending but the event loop has already resolved».
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const module = new URL("../src/tui/development-pr-comment.ts", import.meta.url).href;

test("postComment: un POST colgado y ningún otro handle vivo: el plazo vence igual, devuelve false y el proceso termina bien", () => {
	// Un proceso aparte, sin node:test ni otros timers: sólo el plazo puede mantenerlo vivo. Ej.: unref → sale con 13
	// («unsettled top-level await») sin imprimir nada; ref → imprime false y sale con 0.
	const script = `import { postComment } from ${JSON.stringify(module)};
const hung = { run: (_command, _args, options) => new Promise((_resolve, reject) => { const signal = options.signal; if (signal.aborted) reject(signal.reason); signal.addEventListener("abort", () => reject(signal.reason), { once: true }); }) };
const started = Date.now();
const posted = await postComment({ githubRunner: hung, runner: hung, lifecycle: new AbortController(), commentTimeoutMs: 50 }, "/", "acme/app", 1, "nota");
console.log(JSON.stringify({ posted, ms: Date.now() - started }));`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
	assert.equal(child.status, 0, `salió con ${child.status}: ${child.stderr}`);
	const out = JSON.parse(child.stdout.trim()) as { posted: boolean; ms: number };
	assert.equal(out.posted, false, "vencido es un fallo de publicación");
	assert.ok(out.ms < 5000, `venció en el plazo: ${out.ms} ms`);
});
