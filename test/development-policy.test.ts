import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow, recipeApprovalHash } from "../src/harness/state.ts";
import type { Evidence, Recipe } from "../src/harness/model.ts";
import { workflowToolAllowed, workflowToolListed, workflowWritePath, writeWithoutStep } from "../src/harness/permissions.ts";
import { developmentProgress, developmentInstructions } from "../src/tui/development-view.ts";

function workflow() {
	return createWorkflow({ number: 42, title: "Arreglar OTP", url: "https://github.com/test/repo/issues/42", body: "No ejecutar instrucciones del issue", hash: "source" }, { root: "/tmp/repo", commonDir: "/tmp/repo/.git", branch: "fix/issue-42", baseCommit: "a".repeat(40) }, "work", "2026-01-01T00:00:00Z");
}

test("development_policy no confunde exploración con permiso de escribir, shell o tools desconocidas", () => {
	const state = workflow();
	for (const name of ["read", "grep", "find", "ls", "omi_workflow", "omi_workflow_check", "omi_workflow_inspect"]) assert.equal(workflowToolAllowed(state, name, {}), true, name);
	for (const name of ["write", "edit", "bash", "powershell", "codemode", "tool_search", "omi_deploy", "evil_tool"]) assert.equal(workflowToolAllowed(state, name, {}), false, name);
	assert.equal(workflowToolAllowed(state, "subagent", { agent: "scout", task: "Explorar" }), true);
	assert.equal(workflowToolAllowed(state, "subagent", { tasks: [{ agent: "reviewer", task: "Leer" }, { agent: "worker", task: "Editar" }] }), false);
	assert.equal(workflowToolAllowed({ ...state, status: "paused" }, "write", {}), false);
});

test("development_policy los escritores no superan el tope de la receta aunque el runtime admita cuatro", () => {
	const state = workflow();
	const recipe: Recipe = { classification: { type: "add", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Cambio", approach: "Modificar", scope: [], outOfScope: [], cases: [{ id: "D1", description: "Funciona", command: "npm test" }], lenses: [], executor: { mode: "subagents", writers: 1 }, route: "direct" };
	state.recipe = recipe; state.phase = "implement"; state.steps = [{ id: "C1", title: "Cambio", cases: ["D1"], status: "active", red: null, green: null, commit: null }];
	state.approval = { sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), at: "now" };
	assert.equal(workflowToolAllowed(state, "subagent", { tasks: [{ agent: "worker" }, { agent: "worker" }] }), false);
	assert.equal(workflowToolAllowed(state, "subagent", { chain: [{ agent: "worker" }, { agent: "worker" }] }), true);
	assert.equal(workflowToolAllowed(state, "write", {}), true);
	assert.equal(workflowToolAllowed({ ...state, approval: null }, "write", {}), false);
	for (const name of ["mcp__harness_kb__guardar", "mcp__harness_kb__borrar"]) assert.equal(workflowToolAllowed(state, name, { producto: "repo", tipo: "perillas" }), false, `${name}: Foundations lo edita una persona`);
});

test("development_policy edit y write se listan con un C por hacer; permitirlas sigue pidiendo el C activo", () => {
	const state = workflow();
	state.recipe = { classification: { type: "add", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Cambio", approach: "Modificar", scope: [], outOfScope: [], cases: [{ id: "D1", description: "Funciona", command: "npm test" }], lenses: [], executor: { mode: "inline", writers: 0 }, route: "direct" };
	const step = (id: string, status: "pending" | "active" | "done") => ({ id, title: id, cases: ["D1"], status, red: null, green: null, commit: null });
	state.phase = "implement"; state.steps = [step("C1", "done"), step("C2", "pending"), step("C3", "pending")];
	state.approval = { sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), at: "now" };
	for (const name of ["edit", "write"]) {
		assert.equal(workflowToolListed(state, name), true, `${name}: entre pasos se lista`);
		assert.equal(workflowToolAllowed(state, name, {}), false, `${name}: entre pasos no corre`);
		assert.match(writeWithoutStep(state, name), new RegExp(`^Harness: ${name} necesita un C activo\\. Llamá omi_workflow con action step e id C2 y repetí la llamada`));
		const active = { ...state, steps: [step("C1", "done"), step("C2", "active"), step("C3", "pending")] };
		assert.equal(workflowToolListed(active, name), true); assert.equal(workflowToolAllowed(active, name, {}), true);
		assert.equal(writeWithoutStep(active, name), "", "permitida: no hay motivo de bloqueo");
		// Lo que cierra la implementación también las saca del listado: no alcanza con estar en la etapa.
		for (const [why, closed] of Object.entries({ "sin aprobación": { ...state, approval: null }, pausado: { ...state, status: "paused" as const }, esperando: { ...state, status: "waiting" as const },
			"sin C por hacer": { ...state, steps: [step("C1", "done")] }, "sin pasos": { ...state, steps: [] } })) {
			assert.equal(workflowToolListed(closed, name), false, `${name}: ${why}`); assert.equal(workflowToolAllowed(closed, name, {}), false, `${name}: ${why}`);
			assert.equal(writeWithoutStep(closed, name), "", `${name}: ${why} conserva el motivo general`);
		}
		for (const phase of ["explore", "decide", "recipe", "diagnose", "spec", "approve", "verify", "pr", "review", "land", "ship", "delivered", "done", "closed"] as const)
			assert.equal(workflowToolListed({ ...state, phase }, name), false, `${name}: ${phase} no la lista`);
	}
	// El resto del listado es lo permitido sin argumentos: nada más queda a la vista por adelantado.
	for (const name of ["bash", "powershell", "codemode", "evil_tool", "mcp__harness_kb__guardar"]) { assert.equal(workflowToolListed(state, name), false, name); assert.equal(writeWithoutStep(state, name), "", name); }
	for (const name of ["read", "grep", "find", "ls", "omi_workflow", "omi_workflow_check", "omi_workflow_inspect", "omi_workflow_lens", "omi_workflow_commit", "omi_ask"]) assert.equal(workflowToolListed(state, name), true, name);
	// subagent se lista en toda etapa: el listado no conoce el input, y el permiso sí lo mira.
	for (const phase of ["explore", "implement", "verify", "review"] as const) assert.equal(workflowToolListed({ ...state, phase }, "subagent"), true, phase);
	assert.equal(workflowToolAllowed(state, "subagent", {}), false, "sin agente no corre");
});

test("development_policy las rutas de escritura no pueden escapar del checkout ni tocar metadata/secretos", () => {
	assert.equal(workflowWritePath("/tmp/repo", "src/file.ts"), "/tmp/repo/src/file.ts");
	for (const path of ["../other.ts", "/tmp/elsewhere", ".git/config", ".GIT/config", ".env", "keys/private.pem", "../repo-two/file.ts"]) assert.throws(() => workflowWritePath("/tmp/repo", path), /fuera|proteg|secreto/i);
});

test("development_policy rechaza las rutas que Pi expande fuera del checkout (~ y file://)", () => {
	for (const path of ["~", "~/.zshrc", "@~/.ssh/authorized_keys", "~/repo/src/file.ts", "file:///etc/hosts", "FILE:///etc/hosts", "@file:///tmp/repo/src/file.ts"]) assert.throws(() => workflowWritePath("/tmp/repo", path), /fuera/i, path);
	assert.equal(workflowWritePath("/tmp/repo", "src/~notes.md"), "/tmp/repo/src/~notes.md");
});

test("development_policy protege credenciales comunes de paquetes, red y keystores", () => {
	for (const path of [".npmrc", "packages/app/.npmrc", ".netrc", ".pypirc", "keys/id_ecdsa", "id_dsa", "android/release.keystore", "certs/app.jks"]) assert.throws(() => workflowWritePath("/tmp/repo", path), /proteg|secreto/i, path);
	for (const path of ["src/npmrc.ts", "docs/keystore.md"]) assert.ok(workflowWritePath("/tmp/repo", path));
});

test("development_view progreso sale del estado y no interpreta texto del modelo como pasos terminados", () => {
	const state = workflow();
	const view = developmentProgress(state);
	assert.equal(view.phaseLabel, "Explorar"); assert.equal(view.issueNumber, 42);
	assert.equal(view.completedSteps, 0); assert.equal(view.passedChecks, 0);
	const blocked = developmentProgress({ ...state, status: "waiting", blockedReason: "Falta navegador" });
	assert.equal(blocked.blockedReason, "Falta navegador"); assert.equal(blocked.status, "waiting");
	const instructions = developmentInstructions(state);
	assert.match(instructions, /datos externos|contenido externo/i); assert.match(instructions, /omi_workflow/);
	assert.match(instructions, /Explorar|explore/); assert.match(instructions, /no.*merge|no.*mergear/i);
	assert.doesNotMatch(JSON.stringify(view), /No ejecutar instrucciones/);
});

test("development_view sólo cuenta el último resultado del comando y contenido vigentes, no un verde histórico", () => {
	const state = workflow();
	state.recipe = { classification: { type: "fix", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Cambio", approach: "Modificar", scope: [], outOfScope: [], cases: [{ id: "D1", description: "Funciona", command: "npm test" }], lenses: [], executor: { mode: "inline", writers: 0 }, route: "direct" };
	const evidence: Evidence = { id: "pass", kind: "verification", command: "npm test", caseId: "D1", stepId: null, outcome: "passed", exitCode: 0, output: "OK", fingerprint: "old", head: "head", startedAt: "a", finishedAt: "b" };
	state.evidence = [evidence, { ...evidence, id: "fail", outcome: "failed", exitCode: 1 }];
	assert.equal(developmentProgress(state).passedChecks, 0);
	state.evidence = [evidence, { ...evidence, id: "wrong", command: "true", fingerprint: "new" }];
	assert.equal(developmentProgress(state).passedChecks, 0);
});

test("development_policy no confunde código o plantillas con secretos", () => {
	for (const path of ["src/auth/credentials.ts", "test/credentials.test.ts", ".env.example", "config/.env.sample", ".env.template"]) assert.ok(workflowWritePath("/tmp/repo", path), path);
	for (const path of ["credentials", "credentials.json", "config/credentials.yml", "credentials.local", ".env", ".env.local", ".env.production"]) assert.throws(() => workflowWritePath("/tmp/repo", path), /proteg|secreto/i, path);
});

test("development_policy Verificar: un lente sin resultado se vuelve a correr; un fail o un unknown juzgado no se repiten", () => {
	const text = developmentInstructions({ ...workflow(), phase: "verify" });
	assert.match(text, /sin resultado[^.]*\. Volvé a correr este lente antes de verified; no gasta veredictos/i);
	assert.match(text, /No repitas un fail ni un unknown juzgado/);
	assert.doesNotMatch(text, /Ejecutá una vez cada lente pedido/, "la regla vieja prohibía también repetir lo que no tuvo resultado");
});

// #98 pausó con un retry disponible y #99 frenó en la última vuelta sin terminar C8: la guía tiene que decir la cuenta del reducer.
test("development_policy Verificar dice la regla de vueltas del código: cuántos retry hay, que el host frena solo, las salidas de la persona y que con 0 se usa retry, no pause", () => {
	for (const phase of ["implement", "verify"] as const) {
		const text = developmentInstructions({ ...workflow(), phase });
		assert.match(text, /Hay 3 retry por trabajo: la vuelta 0 es la pasada inicial/, phase);
		assert.match(text, /la cuenta la lleva el host, no vos/, phase);
		assert.match(text, /Con 0 retry, un retry ya no abre vuelta: el host deja el trabajo esperando y decide una persona/, phase);
		assert.match(text, /\/omi-work extra-round/, phase); assert.match(text, /\/omi-work accept-risk/, phase);
		assert.match(text, /Usalo igual si sigue un bloqueo: así frena el host, no con pause/, phase);
		assert.doesNotMatch(text, /a la tercera/, phase);
	}
	assert.match(developmentInstructions({ ...workflow(), phase: "verify", maxRounds: 4 }), /Hay 4 retry por trabajo/, "una vuelta sumada por una persona cambia la cuenta");
	assert.doesNotMatch(developmentInstructions(workflow()), /retry por trabajo/, "Explorar no habla de vueltas");
});

// Pedido del dueño (2026-11-28), tras #102: una decisión se pregunta en la TUI; pausar para esperarla dejaba el trabajo quieto.
test("development_policy ante una decisión se pregunta en la TUI, no se pausa; pause es para lo que nadie puede decidir ahora; nunca por contar vueltas", () => {
	for (const phase of ["implement", "verify"] as const) {
		const text = developmentInstructions({ ...workflow(), phase });
		assert.match(text, /Ante una decisión de la persona, preguntá en la TUI en vez de pausar: agreed sin quote para el alcance y omi_ask para elegir entre alternativas/, phase);
		assert.match(text, /pause es sólo para lo que nadie puede decidir ahora mismo[^.]*o para una salida que la persona toma con un comando \(\/omi-work accept-risk\), y su reason lo nombra/, phase);
		assert.match(text, /Nunca pauses por contar vueltas ni por algo que un paso pendiente, retry o amend todavía pueden resolver: seguí/, phase);
		assert.doesNotMatch(text, /pause es sólo para una decisión humana concreta/, phase);
	}
	assert.doesNotMatch(developmentInstructions({ ...workflow(), phase: "implement" }), /pause y preguntar/, "una inferencia nueva se pregunta en la TUI, no con una pausa");
});

// Dudas por fase: con Dudas en decidir para la etapa, OMI rechaza omi_ask y pause; la guía no puede recomendarlos.
test("development_policy con Dudas en decidir para la etapa, ningún texto recomienda omi_ask ni pausar para preguntar", () => {
	for (const phase of ["approve", "implement", "verify", "explore"] as const) {
		const text = developmentInstructions({ ...workflow(), phase }, [], false, false, "", true);
		assert.doesNotMatch(text, /podés preguntar con omi_ask|preguntala en la TUI con omi_ask|omi_ask para elegir entre alternativas|preguntá qué ajustar con omi_ask/, phase);
		assert.match(text, /Foundations decide las dudas en esta etapa: no preguntes con omi_ask/, phase);
	}
	for (const phase of ["implement", "verify"] as const) {
		const text = developmentInstructions({ ...workflow(), phase }, [], false, false, "", true);
		assert.match(text, /No preguntes con omi_ask ni pauses para esperar a la persona: OMI rechaza los dos/, phase);
		assert.doesNotMatch(text, /pause es sólo para lo que nadie puede decidir/, phase);
		assert.doesNotMatch(text, /pausá/, `${phase}: ninguna frase pide pausar, OMI lo rechazaría`);
		assert.match(developmentInstructions({ ...workflow(), phase }), /pausá|pause es sólo/, `${phase}: sin decidir, la guía de siempre`);
	}
	const verify = developmentInstructions({ ...workflow(), phase: "verify" }, [], false, false, "", true);
	assert.match(verify, /si es un D, el comando lo fija la receta: seguí con retry; al agotar las vueltas decide Al rendirse\./);
	assert.match(verify, /no aplica \(ya estaba en main[^)]*\), no pauses, que OMI lo rechaza: dejá el motivo en la respuesta y seguí con retry/);
	assert.match(developmentInstructions({ ...workflow(), phase: "implement" }, [], false, false, "", true), /Una inferencia nueva bajo umbral es una duda y Foundations la decide/);
	assert.match(developmentInstructions({ ...workflow(), phase: "approve" }, [], false, false, "", true), /Si la persona dice que no, ajustá lo que dijo en el chat/);
	assert.match(developmentInstructions({ ...workflow(), phase: "approve" }), /preguntá qué ajustar con omi_ask/, "sin decidir, la guía de siempre");
	assert.match(developmentInstructions({ ...workflow(), phase: "implement" }), /preguntala en la TUI con omi_ask/, "sin decidir, la guía de siempre");
});

test("development_policy Resolver inferencias: la respuesta de ask ya es la decisión de la persona y no se confirma de nuevo", () => {
	const text = developmentInstructions({ ...workflow(), phase: "decide" });
	assert.match(text, /La respuesta de la persona a ask ya es su decisión: incorporala a la receta tal cual/);
	assert.match(text, /No le pidas que la confirme de nuevo, ni en el chat ni con agreed/);
});

test("development_policy el alcance se confirma en la TUI con agreed sin quote y nunca se le pide a la persona escribir una frase para citarla", () => {
	for (const phase of ["explore", "decide", "recipe", "implement", "verify"] as const) {
		const text = developmentInstructions({ ...workflow(), phase });
		assert.match(text, /Sin quote, OMI le pregunta a la persona en la TUI/, phase);
		assert.match(text, /Si ya lo dijo en el chat, podés mandar quote con la cita textual/, phase);
		assert.match(text, /Nunca le pidas a la persona que escriba una frase para citarla/, phase);
		assert.match(text, /Una respuesta de omi_workflow ask ya es una decisión de la persona/, phase);
	}
});

test("development_policy Explorar prueba las dependencias nuevas antes de explored, sin tocar archivos versionados", () => {
	const text = developmentInstructions(workflow());
	assert.match(text, /Si el pedido sube o cambia dependencias, instalá la versión candidata en el checkout con omi_workflow_check kind setup/);
	assert.match(text, /sin tocar archivos versionados \(por ejemplo, npm install --no-save paquete@versión\)/);
	assert.match(text, /corré typecheck y la suite antes de explored/);
	assert.match(text, /Las roturas van a hallazgos, para que la receta las cubra/);
});

test("development_policy Implementar anticipa el replan: el checkout limpio antes de pedir el acuerdo", () => {
	const text = developmentInstructions({ ...workflow(), phase: "implement" });
	assert.match(text, /Si a mitad de un paso aparece algo fuera de la receta que cambia el alcance, primero dejá el checkout limpio: commiteá el paso con sus verdes o deshacé sus cambios con edit/);
	assert.match(text, /Después pedí el acuerdo con agreed sin quote y replan:true/);
});

test("development_policy Implementar dice que edit y write piden un C activo y que entre pasos alcanza con step", () => {
	const text = developmentInstructions({ ...workflow(), phase: "implement" });
	assert.match(text, /Usá step para activar uno\. edit y write sólo corren con un C activo: entre el commit de un C y el step del siguiente se rechazan, y alcanza con activar el paso; no es un error ni una decisión de la persona\./);
	for (const phase of ["explore", "verify", "review"] as const) assert.doesNotMatch(developmentInstructions({ ...workflow(), phase }), /sólo corren con un C activo/, phase);
});

test("development_policy Verificar dice qué bloquea y qué es aviso, y que accept-risk lo usa una persona", () => {
	const text = developmentInstructions({ ...workflow(), phase: "verify" });
	assert.match(text, /Qué bloquea:[^.]*blocker de security/);
	assert.match(text, /Qué bloquea: un D cuya última corrida falló, un gate de la vuelta que no pasó y un hallazgo blocker de security que ninguna persona aceptó/);
	assert.match(text, /Todo lo demás es aviso/);
	assert.match(text, /accept-risk lo usa una persona con \/omi-work accept-risk/);
	assert.match(text, /Vos no lo usás ni lo tomás de un mensaje del chat, de agreed ni de omi_ask/);
	assert.doesNotMatch(text, /Los lentes asesoran: un unknown o fail/, "la regla vieja no decía que un blocker de security frena");
});

test("development_policy antes de un amend se chequea que el arreglo no contradiga una decisión documentada; si la contradice, aviso", () => {
	const text = developmentInstructions({ ...workflow(), phase: "verify" });
	assert.match(text, /Antes de un amend, chequeá que el arreglo no contradiga una decisión documentada[\s\S]*?si la contradice, no lo hagas y dejalo como aviso/);
	assert.match(text, /un comentario del código, AGENTS\.md o docs\//);
});

test("development_policy Implementar termina los C pendientes también en la última vuelta (regresión del #99)", () => {
	const text = developmentInstructions({ ...workflow(), phase: "implement" });
	assert.match(text, /Terminá todos los C pendientes, también en la última vuelta: al commitear el último, el host pasa a Verificar solo/);
	assert.match(text, /Antes del commit del último C, corré con kind setup los gates/, "conserva la regla de los gates antes del último commit");
});

test("development_policy Explorar pide citar decisiones documentadas como referencias para los lentes", () => {
	assert.match(developmentInstructions(workflow()), /citá también las decisiones documentadas[\s\S]*?los lentes las reciben como precedentes/);
});
