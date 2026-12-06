// #115: lo que OMI decide sola queda en el estado y, antes del PR, en el cuerpo del PR draft.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow, transition } from "../src/harness/state.ts";
import { parseWorkflow, sourceHash } from "../src/harness/model.ts";
import { autonomyNotice, findingItem, itemizedDetail, markAutonomyNoted, recordAutonomy } from "../src/harness/autonomy.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import { autonomyComment, notePendingAutonomy } from "../src/tui/development-autonomy.ts";
import { autonomyEntry } from "./helpers/autonomy.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Runner } from "../src/core/exec.ts";
import type { WorkflowV2 } from "../src/harness/model.ts";
import type { DevelopmentSession } from "../src/tui/development-session.ts";

const work = () => createWorkflow({ number: 7, title: "Pedido", body: "Cuerpo", url: "https://github.com/acme/app/issues/7", hash: sourceHash("Pedido", "Cuerpo") }, { root: "/r", commonDir: "/r/.git", branch: "feat", baseCommit: "a".repeat(40) }, "w", "2026-12-01T00:00:00Z");

test("una decisión autónoma se registra una vez, valida el esquema y va a la vista en el cuerpo del PR", () => {
	const before = work();
	assert.doesNotMatch(renderWorkflowArtifact(before), /Decisiones que tomó OMI/, "sin decisiones el cuerpo queda igual");
	const input = { brake: "inference", rule: "dudas", choice: "usar la opción recomendada «npm»", detail: "Confianza 60: ¿qué gestor de paquetes?" } as const;
	let state = recordAutonomy(before, input, "2026-12-01T00:00:01Z");
	state = recordAutonomy(state, input, "2026-12-01T00:00:02Z");
	assert.equal(state.autonomy?.length, 1, "la misma decisión en la misma etapa no se duplica");
	parseWorkflow(JSON.stringify(state));
	const body = renderWorkflowArtifact(state);
	assert.match(body, /## Decisiones que tomó OMI/);
	assert.match(body, /Inferencia sin confirmar \(Dudas: decidir solo\): usar la opción recomendada/);
	assert.equal(markAutonomyNoted(state, "autonomy:1").autonomy?.[0]?.noted, true);
	// Markdown legible: el marcador en la primera línea, el prefijo que busca la dedup y qué pasó, la regla y el próximo paso.
	assert.equal(autonomyComment(autonomyEntry("autonomy:1", "<script> con `npm test`")), [
		"<!-- omi-development:autonomy id=autonomy:1 -->", "**OMI decidió sola** · Intentos agotados", "",
		"- **Qué pasó:** &lt;script&gt; con `npm test`", "- **Regla aplicada:** «Al rendirse: seguir», de Foundations",
		"- **Próximo paso:** pasar a Land con los hallazgos que quedan anotados"].join("\n"));
});

// Caso real del #124: el comentario era un párrafo de 2.000 caracteres con «review:<uuid>:<slug>: texto» unidos por « · »
// y cortado a mitad de un ID. Ahora: un ítem por hallazgo, con su nombre corto, severidad y una línea; y «y N más».
const ledger = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `review:97a8fb8b-662c-430e-b479-36e71c92bee4:hallazgo-${i + 1}`,
	observations: [{ provider: "local", externalId: `hallazgo-${i + 1}`, severity: ["critical", "high", "medium", "low", "unknown"][i % 5]!, text: `En la confirmación de Land, cualquier estado de check distinto de success, failure o pending cae en \`unknown\` y se muestra como «? sin resultado». Antes se mostraba el valor crudo del check número ${i + 1}, que ahora se pierde.` }] }));
test("el comentario con 10 hallazgos largos no corta ningún ID ni palabra, dice «y N más» y conserva el marcador", () => {
	const detail = itemizedDetail("se agotaron las rondas de corrección.", "Quedan 10 hallazgos anotados en el PR, para después del merge:", ledger(10).map(findingItem));
	assert.ok(detail.length <= 2000);
	const state = recordAutonomy({ ...work(), phase: "pr" }, { brake: "rounds-exhausted", rule: "rendirse", choice: "pasar a Land con los hallazgos que quedan anotados", detail }, "2026-12-01T00:00:01Z");
	parseWorkflow(JSON.stringify(state));
	const entry = state.autonomy![0]!, comment = autonomyComment(entry), lines = comment.split("\n");
	assert.equal(lines[0], "<!-- omi-development:autonomy id=autonomy:1 -->"); assert.match(lines[1]!, /^\*\*OMI decidió sola\*\* · /);
	assert.equal(/^<!-- omi-development:autonomy id=(autonomy:\d+) -->/.exec(comment)?.[1], "autonomy:1", "el marcador de la dedup sigue coincidiendo");
	assert.deepEqual(lines.slice(1, 8), ["**OMI decidió sola** · Intentos agotados", "", "- **Qué pasó:** se agotaron las rondas de corrección.",
		"- **Regla aplicada:** «Al rendirse: seguir», de Foundations", "- **Próximo paso:** pasar a Land con los hallazgos que quedan anotados",
		"- **Quedan 10 hallazgos anotados en el PR, para después del merge:**",
		"  - hallazgo-1 · crítica · En la confirmación de Land, cualquier estado de check distinto de success, failure o pending cae en `unknown` y se muestra como «? sin resultado». Antes se mostraba el valor…"]);
	const items = lines.filter((l) => l.startsWith("  - "));
	assert.equal(items.length, 9); assert.equal(items.at(-1), "  - y 2 más");
	assert.doesNotMatch(comment, /review:|97a8fb8b/, "sin el prefijo review:<uuid>:");
	assert.deepEqual(items.slice(0, 8).map((l) => /^ {2}- (hallazgo-\d+) · (\S+(?: severidad)?) · /.exec(l)?.slice(1)), ledger(8).map((f) => [f.observations[0]!.externalId, { critical: "crítica", high: "alta", medium: "media", low: "baja", unknown: "sin severidad" }[f.observations[0]!.severity]]));
	for (const [i, line] of items.slice(0, 8).entries()) {
		// Lo visible es el comienzo del ítem, cortado justo antes de un espacio: ninguna palabra queda partida.
		const shown = line.replace(/^ {2}- /, "").replace(/…$/, ""), full = findingItem(ledger(10)[i]!);
		assert.ok(full.startsWith(shown) && full.charAt(shown.length) === " ", line);
	}
	// En la TUI, el mismo contenido en líneas de texto.
	const notice = autonomyNotice(entry).split("\n");
	assert.deepEqual(notice.slice(0, 4), ["OMI decidió sola · Intentos agotados (Al rendirse: seguir)", "Qué pasó: se agotaron las rondas de corrección.", "Próximo paso: pasar a Land con los hallazgos que quedan anotados", "Quedan 10 hallazgos anotados en el PR, para después del merge:"]);
	assert.equal(notice.at(-1), "- y 2 más");
});
test("un hallazgo de GitHub se nombra por su comentario; el detalle viejo de una línea se sigue viendo como «qué pasó»", () => {
	assert.equal(findingItem({ id: "review:op:501", observations: [{ provider: "github", externalId: "501", severity: "unknown", text: "Renombrar la variable" }] }), "comentario 501 · sin severidad · Renombrar la variable");
	const old = autonomyEntry("autonomy:2", "se agotaron las rondas de corrección. review:97a8:land-check: texto · review:97a8:otro: más");
	assert.match(autonomyComment(old), /^- \*\*Qué pasó:\*\* se agotaron las rondas de corrección\. review:97a8:land-check: texto · review:97a8:otro: más$/m);
	assert.doesNotMatch(autonomyComment(old), /^ {2}- /m, "sin ítems no hay lista");
});
test("una decisión con ítems antes del PR va en su cuerpo como lista debajo de su línea", () => {
	const detail = itemizedDetail("Se agotaron las vueltas con D o gates en rojo.", "Siguen en rojo:", ["`npm test`", "`npm run typecheck`"]);
	const state = recordAutonomy(work(), { brake: "rounds-exhausted", rule: "rendirse", choice: "aceptar los D y gates en rojo y publicar", detail }, "2026-12-01T00:00:01Z");
	assert.match(renderWorkflowArtifact(state), /^- Intentos agotados \(Al rendirse: seguir\): aceptar los D y gates en rojo y publicar\. Se agotaron las vueltas con D o gates en rojo\. Siguen en rojo:\n {2}- `npm test`\n {2}- `npm run typecheck`$/m);
});

// Review #118: el comentario de una decisión es idempotente. Antes de comentar se busca su marcador en el PR.
function prWith(...brakes: ("rounds-exhausted" | "human-required")[]): WorkflowV2 {
	let state: WorkflowV2 = { ...work(), pullRequest: { number: 8, url: "https://github.com/acme/app/pull/8", head: "b".repeat(40), branch: "feat", base: "main", ownership: "adopted" } };
	for (const brake of brakes) state = recordAutonomy(state, { brake, rule: "rendirse", choice: "seguir hacia Land", detail: brake }, "2026-12-01T00:00:03Z");
	return state;
}
type Reply = { status: number; body: unknown };
/** GitHub falso: `GET user` es la cuenta de `gh` (omi, la que publica las notas); cualquier otro GET, los comentarios. */
function github(comments: () => Reply, account: () => Reply = () => ({ status: 200, body: { login: "omi" } })) {
	const posts: string[] = [], reads = { user: 0 };
	const runner: Runner = { run: async (_command, args, options) => {
		const method = args[args.indexOf("--method") + 1];
		if (method === "POST") { posts.push(String(JSON.parse(options?.input ?? "{}").body)); return { code: 0, stdout: "{}", stderr: "" }; }
		if (args.at(-1) === "user") reads.user++;
		const { status, body } = args.at(-1) === "user" ? account() : comments();
		return { code: status === 200 ? 0 : 1, stdout: `HTTP/2.0 ${status} Status\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`, stderr: "" };
	} };
	return { posts, runner, reads };
}
async function note(state: WorkflowV2, runner: Runner, commentTimeoutMs?: number) {
	const notices: string[] = [];
	const session = { current: () => state, offline: false, githubRunner: runner, runner, lifecycle: { signal: AbortSignal.timeout(5000) }, ...(commentTimeoutMs === undefined ? {} : { commentTimeoutMs }), update: async (_ctx: unknown, change: (s: WorkflowV2) => WorkflowV2) => (state = change(state)) } as unknown as DevelopmentSession;
	await notePendingAutonomy(session, { ui: { notify: (message: string) => { notices.push(message); } } } as unknown as ExtensionContext);
	return { state, notices };
}
test("notePendingAutonomy: si el comentario de la decisión ya está en el PR sólo la anota; sin leer el PR no comenta", async () => {
	// autonomy:1 ya se publicó, pero anotarla en el estado falló (por ejemplo, un abort después del POST).
	const already = github(() => ({ status: 200, body: [{ id: 1, body: `${autonomyComment(autonomyEntry("autonomy:1", "Intentos agotados"))}`, user: { login: "omi" } }, { id: 2, body: "x".repeat(5000) }] }));
	const done = await note(prWith("rounds-exhausted", "human-required"), already.runner);
	assert.equal(already.posts.length, 1, "no repite el comentario que ya está"); assert.match(already.posts[0]!, /^<!-- omi-development:autonomy id=autonomy:2 -->/);
	assert.deepEqual(done.state.autonomy?.map((e) => e.noted), [true, true]);
	const unreadable = github(() => ({ status: 404, body: { message: "Not Found" } }));
	const kept = await note(prWith("rounds-exhausted"), unreadable.runner);
	assert.deepEqual(unreadable.posts, [], "sin saber si ya está, no comenta: no duplica");
	assert.equal(kept.state.autonomy?.[0]?.noted, undefined, "queda pendiente para la próxima decisión"); assert.match(kept.notices.join("\n"), /No se pudo anotar en el PR #8/);
});
// Review #118: los ids son predecibles. Si el marcador de otra cuenta contara, cualquiera taparía la nota de OMI.
test("notePendingAutonomy: el marcador sólo cuenta si lo publicó la cuenta de gh; sin leer esa cuenta no comenta", async () => {
	const forged = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment(autonomyEntry("autonomy:1", "Intentos agotados")), user: { login: "mallory" } }] }));
	const done = await note(prWith("rounds-exhausted"), forged.runner);
	assert.equal(forged.posts.length, 1, "mallory copió el marcador antes: OMI publica igual su nota");
	assert.match(forged.posts[0]!, /^<!-- omi-development:autonomy id=autonomy:1 -->/);
	assert.equal(done.state.autonomy?.[0]?.noted, true);
	await note(prWith("rounds-exhausted"), forged.runner);
	assert.equal(forged.reads.user, 1, "la cuenta se lee una vez por runner");
	// «OMI» con mayúsculas: el login se compara sin distinguirlas.
	const own = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment(autonomyEntry("autonomy:1", "Intentos agotados")), user: { login: "OMI" } }] }));
	await note(prWith("rounds-exhausted"), own.runner);
	assert.deepEqual(own.posts, [], "el suyo sí cuenta: no lo repite");
	const anonymous = github(() => ({ status: 200, body: [] }), () => ({ status: 401, body: { message: "Bad credentials" } }));
	const kept = await note(prWith("rounds-exhausted"), anonymous.runner);
	assert.deepEqual(anonymous.posts, [], "sin saber con qué cuenta comenta, no comenta: no duplica");
	assert.equal(kept.state.autonomy?.[0]?.noted, undefined); assert.match(kept.notices.join("\n"), /No se pudo anotar en el PR #8/);
});
// Un `gh api` colgado al comentar no traba la cadena hasta cerrar la sesión: el POST tiene plazo (15 s; acá 50 ms). Vencido,
// es un fallo más: avisa y la decisión queda pendiente. Ej.: antes esperaba al signal de la sesión (acá, 5 s).
test("notePendingAutonomy: un POST que nunca responde vence el plazo, avisa y deja la decisión pendiente", { timeout: 15_000 }, async () => {
	const reads = github(() => ({ status: 200, body: [] }));
	let post: AbortSignal | undefined;
	const hung: Runner = { run: (command, args, options) => args[args.indexOf("--method") + 1] !== "POST" ? reads.runner.run(command, args, options)
		: new Promise((_resolve, reject) => { const signal = options?.signal; post = signal; if (signal?.aborted) reject(signal.reason); signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); }) };
	const started = Date.now();
	const kept = await note(prWith("rounds-exhausted"), hung, 50);
	assert.ok(Date.now() - started < 2000, `volvió en el plazo: ${Date.now() - started} ms`);
	assert.equal(post?.aborted, true, "el plazo aborta el POST: processRunner mata el gh colgado");
	assert.equal(kept.state.autonomy?.[0]?.noted, undefined, "queda pendiente para la próxima decisión");
	assert.match(kept.notices.join("\n"), /No se pudo anotar en el PR #8 lo que decidió OMI/);
});
// postComment nunca lanza: un plazo inválido (negativo, NaN) vale como el de siempre, 15 s. Antes AbortSignal.timeout tiraba
// RangeError y cortaba la cadena. Ej.: con -1 el comentario se publica igual y la decisión queda anotada.
for (const invalid of [-1, Number.NaN]) test(`notePendingAutonomy: con un plazo de comentario inválido (${invalid}) no lanza, publica y anota`, async () => {
	const ok = github(() => ({ status: 200, body: [] }));
	const done = await note(prWith("rounds-exhausted"), ok.runner, invalid);
	assert.equal(ok.posts.length, 1, "publicó con el plazo de siempre");
	assert.equal(done.state.autonomy?.[0]?.noted, true); assert.deepEqual(done.notices, []);
});
// Review #118: con una cuenta de Enterprise Managed Users el login trae «_». Antes no se aceptaba y OMI no anotaba nada.
test("notePendingAutonomy: con la cuenta «Ada_Acme» de gh reconoce su comentario de «ada_acme» y anota la decisión nueva", async () => {
	const emu = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment(autonomyEntry("autonomy:1", "Intentos agotados")), user: { login: "ada_acme" } }] }), () => ({ status: 200, body: { login: "Ada_Acme" } }));
	const done = await note(prWith("rounds-exhausted", "human-required"), emu.runner);
	assert.equal(emu.posts.length, 1, "no repite la suya"); assert.match(emu.posts[0]!, /^<!-- omi-development:autonomy id=autonomy:2 -->/);
	assert.deepEqual(done.state.autonomy?.map((e) => e.noted), [true, true]); assert.deepEqual(done.notices, []);
});
test("publicar el PR deja anotadas las decisiones que su cuerpo ya muestra", () => {
	let state = recordAutonomy(work(), { brake: "inference", rule: "dudas", choice: "usar npm", detail: "¿qué gestor?" }, "2026-12-01T00:00:01Z");
	assert.equal(state.autonomy?.[0]?.noted, undefined);
	state = { ...state, phase: "pr", publication: { status: "pending", head: "b".repeat(40), bodyHash: "h", at: "2026-12-01T00:00:02Z" } };
	const published = transition(state, { type: "published", head: "b".repeat(40), url: "https://github.com/acme/app/pull/8", number: 8 }, "2026-12-01T00:00:03Z");
	assert.ok(published.version === 2); assert.deepEqual(published.autonomy?.map((e) => e.noted), [true]);
	assert.equal(renderWorkflowArtifact({ ...state, ...(published.autonomy ? { autonomy: published.autonomy } : {}) }), renderWorkflowArtifact(state), "anotarla no cambia el cuerpo ni su hash");
});
