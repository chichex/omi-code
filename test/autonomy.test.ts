// #115: lo que OMI decide sola queda en el estado y, antes del PR, en el cuerpo del PR draft.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow, transition } from "../src/harness/state.ts";
import { parseWorkflow, sourceHash } from "../src/harness/model.ts";
import { markAutonomyNoted, recordAutonomy } from "../src/harness/autonomy.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import { autonomyComment, notePendingAutonomy } from "../src/tui/development-autonomy.ts";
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
	assert.match(autonomyComment("autonomy:1", "<script>"), /^<!-- omi-development:autonomy id=autonomy:1 -->\n\*\*OMI decidió sola\*\* · &lt;script&gt;/);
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
async function note(state: WorkflowV2, runner: Runner) {
	const notices: string[] = [];
	const session = { current: () => state, offline: false, githubRunner: runner, runner, lifecycle: { signal: AbortSignal.timeout(5000) }, update: async (_ctx: unknown, change: (s: WorkflowV2) => WorkflowV2) => (state = change(state)) } as unknown as DevelopmentSession;
	await notePendingAutonomy(session, { ui: { notify: (message: string) => { notices.push(message); } } } as unknown as ExtensionContext);
	return { state, notices };
}
test("notePendingAutonomy: si el comentario de la decisión ya está en el PR sólo la anota; sin leer el PR no comenta", async () => {
	// autonomy:1 ya se publicó, pero anotarla en el estado falló (por ejemplo, un abort después del POST).
	const already = github(() => ({ status: 200, body: [{ id: 1, body: `${autonomyComment("autonomy:1", "Intentos agotados")}`, user: { login: "omi" } }, { id: 2, body: "x".repeat(5000) }] }));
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
	const forged = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment("autonomy:1", "Intentos agotados"), user: { login: "mallory" } }] }));
	const done = await note(prWith("rounds-exhausted"), forged.runner);
	assert.equal(forged.posts.length, 1, "mallory copió el marcador antes: OMI publica igual su nota");
	assert.match(forged.posts[0]!, /^<!-- omi-development:autonomy id=autonomy:1 -->/);
	assert.equal(done.state.autonomy?.[0]?.noted, true);
	await note(prWith("rounds-exhausted"), forged.runner);
	assert.equal(forged.reads.user, 1, "la cuenta se lee una vez por runner");
	// «OMI» con mayúsculas: el login se compara sin distinguirlas.
	const own = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment("autonomy:1", "Intentos agotados"), user: { login: "OMI" } }] }));
	await note(prWith("rounds-exhausted"), own.runner);
	assert.deepEqual(own.posts, [], "el suyo sí cuenta: no lo repite");
	const anonymous = github(() => ({ status: 200, body: [] }), () => ({ status: 401, body: { message: "Bad credentials" } }));
	const kept = await note(prWith("rounds-exhausted"), anonymous.runner);
	assert.deepEqual(anonymous.posts, [], "sin saber con qué cuenta comenta, no comenta: no duplica");
	assert.equal(kept.state.autonomy?.[0]?.noted, undefined); assert.match(kept.notices.join("\n"), /No se pudo anotar en el PR #8/);
});
// Review #118: con una cuenta de Enterprise Managed Users el login trae «_». Antes no se aceptaba y OMI no anotaba nada.
test("notePendingAutonomy: con la cuenta «Ada_Acme» de gh reconoce su comentario de «ada_acme» y anota la decisión nueva", async () => {
	const emu = github(() => ({ status: 200, body: [{ id: 1, body: autonomyComment("autonomy:1", "Intentos agotados"), user: { login: "ada_acme" } }] }), () => ({ status: 200, body: { login: "Ada_Acme" } }));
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
