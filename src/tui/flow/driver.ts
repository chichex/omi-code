// Lo que OMI hace por su cuenta en un flujo (#133): arrancarlo (base fijada, flow.json, y el issue o un estado provisorio hasta que
// `disambiguation` lo crea; el worktree sale con el issue), avanzar de step en step, `disambiguation` y `triage` (intake.ts), pedir
// confirmación cuando `auto` es false (salvo el step que ya tiene el sí de la persona, #145), escribir y revisar el plan (plan.ts), abrir el PR draft, revisarlo con los lentes
// de `pr` (las rondas viven en review.ts), mergearlo y, al terminar, borrar el worktree. El trabajo del Implementador corre como un turno de
// la sesión; cuando lo cierra con omi_flow_done, la extensión vuelve a llamar a `drive`.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseFlowConfig, defaultFlowConfig, type FlowStep } from "../../flow/config.ts";
import { green, runCommands, runLines } from "../../flow/gates.ts";
import { evaluateCi, failedRuns, listed, minutes, rememberChecks, summarizeCi, waitForCi, type SeenChecks } from "../../flow/ci-wait.ts";
import { assertBranch, carryChanges, changedFiles, ensureWorktree, fetchBase, flowBranch, flowWorktreePath, headOf, pushBranch, readFlowFile, remoteHead, removeWorktree } from "../../flow/git.ts";
import { createDraftPullRequest, findPullRequest, GitHubError, issueDraft, markReady, mergePull, readIssue, readPull, readRunHead, repoOf, rerunFailed, type GitHub, type PullView } from "../../flow/github.ts";
import { currentPlan, planAsk } from "../../flow/plan.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { assertSameRepo, type FlowRequest } from "../../flow/request.ts";
import { isDraft, issueTag, readFlowState, updateFlowState, type FlowState } from "../../flow/state.ts";
import { moveOn, stepOf, stepRun } from "../../flow/steps.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { readGit } from "../workspace/data.ts";
import { ASK_NO_SCREEN, CLOSED_ASK, CLOSED_QUESTION, confirm, NO_SCREEN, PAUSED_BY_PERSON } from "./ask.ts";
import { disambiguation, triage } from "./intake.ts";
import { FLOW_MESSAGE, implementationKickoff, statusText } from "./prompts.ts";
import { lateComments } from "./late.ts";
import { planStep } from "./plan.ts";
import { hasLenses, reviewRounds } from "./review.ts";
import type { FlowSession } from "./session.ts";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Avanza el flujo en segundo plano, uno a la vez. Un fallo pausa con el motivo; `/omi-flow` reintenta ese step.
 * requested: lo pidió la persona con /omi-flow, así que el primer step que pediría confirmación no pregunta aunque tenga `auto: false`: no cuentan
 * `disambiguation`, que no tiene perilla, ni `triage` con `auto: true`, que no pregunta. */
export function drive(session: FlowSession, ctx: ExtensionContext, requested = false): void {
	if (!session.isAlive()) return;
	// Uno que se cortó todavía puede estar cerrando: el nuevo arranca cuando termine, así el flujo no queda corriendo sin nadie.
	if (session.driving) { if (session.controller.signal.aborted) void session.driving.then(() => drive(session, ctx, requested)); return; }
	const controller = session.controller = new AbortController();
	session.driving = (async () => {
		try { await advance(session, ctx, controller.signal, requested); }
		catch (error) {
			if (controller.signal.aborted || session.state?.status !== "running") return;
			try { await session.pause(ctx, message(error)); }
			catch (failure) { ctx.ui.notify(`El flujo ${issueTag(session.state.issue.number)} falló (${message(error)}) y no se pudo guardar la pausa: ${message(failure)}`, "error"); }
		}
		finally { session.driving = undefined; session.working(ctx, undefined); }
	})();
}

/** Arranca un flujo nuevo, o retoma el que ya tiene ese issue. Un pedido en texto o del chat no crea el issue acá: arranca con un estado provisorio y
 * `disambiguation` lo crea al terminar. */
export async function begin(session: FlowSession, ctx: ExtensionContext, request: FlowRequest): Promise<void> {
	const signal = (session.controller = new AbortController()).signal, git = { runner: session.runner, signal }, gh = session.github(undefined, signal);
	const snapshot = await readGit(ctx.cwd, signal);
	if (!snapshot) throw new Error("OMI Flow trabaja sobre un repo Git: abrí OMI dentro de uno.");
	const commonDir = await realpath(snapshot.commonDir), root = snapshot.root;
	// El link de otro repo no toma ni retoma nada: el número sería de otro issue.
	let repo = "issue" in request && request.repo ? await repoOf(gh, root) : undefined;
	if (repo) assertSameRepo(request, repo);
	// Un flujo que ya existe se retoma (o muestra su estado) sin pedir el issue: uno terminado tiene el issue cerrado.
	if ("issue" in request) {
		const existing = await readFlowState(commonDir, request.issue);
		if (existing) { await resume(session, ctx, existing); return; }
	}
	repo ??= await repoOf(gh, root);
	// La base y el flow.json se validan antes de crear un issue: si fallan, no queda un issue huérfano.
	ctx.ui.notify("Trayendo origin/main…", "info");
	const base = await fetchBase(git, root);
	const configFile = await readFlowFile(git, root, base);
	const config = configFile === null ? defaultFlowConfig() : parseFlowConfig(configFile);
	const now = session.now(), id = randomUUID();
	const common = {
		version: 1 as const, id, revision: 0, repo, base: { commit: base }, configFile, mainRoot: snapshot.mainRoot, commonDir, prepared: false,
		status: "running" as const, step: config.steps[0]!.id, stage: "pending" as const, attempts: 0, baseline: [], gates: [], indications: [], skipped: [],
		owner: session.owner(ctx), createdAt: now, updatedAt: now,
	};
	let state: FlowState;
	if ("issue" in request) {
		const issue = await readIssue(gh, root, repo, request.issue);
		ctx.ui.notify(`Flujo #${issue.number} · ${issue.title}`, "info");
		state = await updateFlowState(commonDir, issue.number, undefined, () => ({ ...common, issue, worktree: flowWorktreePath(snapshot.mainRoot, issue.number), branch: flowBranch(issue.number, issue.title) }));
	} else {
		// Todavía no hay issue: el pedido queda en el estado provisorio, con el texto tal cual. El worktree sale recién con el issue, y de lo que el repo principal tiene sin
		// commitear sólo se lleva lo que ya estaba ahora: lo que cambie después no es de este pedido.
		const draft = issueDraft(request.text, request.title), carry = (await changedFiles(git, root)).slice(0, 2000);
		ctx.ui.notify(`Flujo nuevo · ${draft.title}\nEl issue se crea al terminar disambiguation.`, "info");
		state = await updateFlowState(commonDir, id, undefined, () => ({
			...common, issue: { number: 0, title: draft.title, body: draft.request, url: "" }, worktree: "", branch: "", carry,
			intake: { source: request.chat ? "chat" as const : "text" as const, request: draft.request, comments: [] },
		}));
	}
	// Un flujo nuevo es lo que pidió la persona: el primer step que hace algo no le pregunta.
	await resume(session, ctx, state, root, true);
}

/** Retomar con /omi-flow una pausa que salió de la pregunta de un step es el sí a esa pregunta. */
const pausedAtQuestion = (state: FlowState) => state.reason === PAUSED_BY_PERSON || state.reason === CLOSED_QUESTION || state.reason === CLOSED_ASK || state.reason?.endsWith(NO_SCREEN) === true || state.reason?.includes(ASK_NO_SCREEN) === true;

/** Retoma un flujo: lo prepara si hace falta, lo toma para este proceso, ata la sesión y lo avanza. Sólo lo llama un
 * /omi-flow de la persona. requested: ese /omi-flow es el sí al step donde sigue; por defecto, sólo si la pausa salió de su
 * pregunta. Si el step se pausó antes de preguntar (un error al leer el PR, un Esc), pregunta igual (#146). */
export async function resume(session: FlowSession, ctx: ExtensionContext, state: FlowState, carryFrom?: string, requested = pausedAtQuestion(state)): Promise<void> {
	if (state.status === "done") {
		// Un flujo que terminó mientras se pausaba puede seguir atado a la sesión: se suelta, como al terminar.
		if (session.state?.id === state.id) await session.unbind(ctx);
		ctx.ui.notify(statusText(state), "info");
		// Un corte entre guardar el final y borrar el worktree lo dejó: se borra ahora, con el mismo cuidado.
		const left = ended(state) ? await cleanup(session, state) : undefined;
		if (left?.removed) ctx.ui.notify(`Borré el worktree que había quedado: ${state.worktree}`, "info");
		if (left?.warning) ctx.ui.notify(left.warning, "warning");
		return;
	}
	const foreign = session.foreignOwner(state, ctx);
	if (foreign) throw new Error(`El flujo ${issueTag(state.issue.number)} corre en ${foreign}. Seguilo ahí, o cerralo${isDraft(state) ? "" : ` y volvé a /omi-flow #${state.issue.number}`}.`);
	session.state = state;
	// Sin issue todavía no hay worktree: lo prepara `advance` cuando `disambiguation` crea el issue.
	if (!state.prepared && !isDraft(state)) {
		// Con una lista de archivos del arranque (un pedido que ya pasó por disambiguation y falló al preparar), reintentar los lleva del repo principal igual.
		try { await prepare(session, ctx, carryFrom ?? (state.carry ? state.mainRoot : undefined)); }
		catch (error) {
			await session.save((s) => { s.status = "paused"; s.reason = message(error).slice(0, 4000); delete s.owner; });
			session.state = undefined;
			throw new Error(`${message(error)}\nEl flujo #${state.issue.number} quedó pausado; /omi-flow #${state.issue.number} lo reintenta.`, { cause: error });
		}
	}
	const owner = session.owner(ctx);
	const taken = await session.save((s) => { s.status = "running"; delete s.reason; s.owner = owner; });
	session.bind(ctx, taken);
	drive(session, ctx, requested);
}

/** El worktree desde la base fijada, en la rama del flujo, con los cambios sin commitear del repo principal. */
async function prepare(session: FlowSession, ctx: ExtensionContext, carryFrom: string | undefined): Promise<void> {
	const state = session.current(), git = { runner: session.runner, signal: session.controller.signal };
	const worktree = await ensureWorktree(git, state.mainRoot, { path: state.worktree, branch: state.branch, base: state.base.commit });
	const carried = carryFrom ? await carryChanges(git, carryFrom, worktree, `omi-flow #${state.issue.number}`, state.carry) : [];
	// Lo que cambió en el repo principal desde que arrancó el pedido no se lleva: se avisa y queda donde está.
	const left = carryFrom && state.carry ? (await changedFiles(git, carryFrom)).filter((file) => !carried.includes(file)) : [];
	await session.save((s) => { s.prepared = true; s.worktree = worktree; });
	if (left.length) ctx.ui.notify(`En el repo principal hay ${left.length === 1 ? "1 archivo sin commitear que no estaba" : `${left.length} archivos sin commitear que no estaban`} cuando arrancó el pedido: no ${left.length === 1 ? "lo" : "los"} llevé al worktree (${terminalSafe(left.slice(0, 10).join(", "))}${left.length > 10 ? "…" : ""}).`, "warning");
	ctx.ui.notify([`Flujo #${state.issue.number} · worktree ${worktree} · rama ${state.branch}`,
		carried.length ? `Llevé ${carried.length} ${carried.length === 1 ? "archivo sin commitear" : "archivos sin commitear"} del repo principal al worktree: ${terminalSafe(carried.slice(0, 10).join(", "))}${carried.length > 10 ? "…" : ""}. En el repo principal ya no están; si quedan en el worktree, entran en el commit y el PR del flujo.` : ""].filter(Boolean).join("\n"), carried.length ? "warning" : "info");
}

async function advance(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, requested: boolean): Promise<void> {
	for (;;) {
		signal.throwIfAborted();
		const state = session.current();
		if (state.status === "done") { await finish(session, ctx); return; }
		if (state.status !== "running") return;
		const config = session.config(), step = stepOf(config, state.step), run = stepRun(step, state);
		if (run.kind === "skip") {
			await session.save((s) => { s.skipped.push({ step: step.id, reason: run.reason }); moveOn(s, config); });
			ctx.ui.notify(`Flujo ${issueTag(state.issue.number)} · ${step.id} salteado: ${run.reason}.`, "info");
			continue;
		}
		// `disambiguation` no tiene perilla y `triage` con `auto: true` no pregunta: no se llevan el sí del arranque. Con `auto: false`, `triage` se lo lleva, pero igual
		// pregunta por su resultado: esa pregunta no se contesta de antemano.
		if (step.id === "disambiguation") {
			if (!await disambiguation(session, ctx, signal)) return;
			await withWorktree(session, ctx, signal);
			await session.save((s) => moveOn(s, config));
			continue;
		}
		if (step.id === "triage") {
			const answered = requested;
			if (!step.settings.auto) requested = false;
			if (!await triage(session, ctx, step, signal, answered)) return;
			await session.save((s) => moveOn(s, config));
			continue;
		}
		// El sí de la persona a un step con `auto: false` es su Sí, o el /omi-flow que lo pidió. Vale para el primer step
		// que pediría confirmación (los de arriba no cuentan), y se guarda: reintentar un fallo de ese step no vuelve a preguntar. Los que siguen preguntan.
		const ask = !step.settings.auto && !requested && state.approved !== step.id;
		if (!step.settings.auto && !ask && state.approved !== step.id) await session.save((s) => { s.approved = step.id; });
		const answered = requested;
		requested = false;
		if (step.id === "implementation") { await implementation(session, ctx, step, ask, signal); return; }
		// El sí del arranque lo usa `plan` si corre (con «con plan»); `implementation` pregunta entonces «¿Implemento este plan?». Sin plan, `plan` se saltea arriba y el sí le llega a `implementation`.
		if (step.id === "plan") { if (!await planStep(session, ctx, step, ask, signal, answered && state.plan !== undefined)) return; }
		else if (step.id === "merge") { if (!await mergePullRequest(session, ctx, step, ask, signal)) return; }
		else if (!await pullRequest(session, ctx, step, ask, signal, answered)) return;
	}
}

/** Con el issue recién creado (el pedido era un texto o el chat) recién ahora hay worktree: se prepara, con lo que el repo principal tenía sin commitear, y la
 * sesión se ata a él. Con un issue que ya existía, `resume` ya lo hizo. */
async function withWorktree(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	if (session.current().prepared || isDraft(session.current())) return;
	await prepare(session, ctx, (await readGit(ctx.cwd, signal))?.root);
	session.bind(ctx, session.current());
}

/** El flujo terminó con el PR mergeado o cerrado: su worktree ya no espera nada. */
const ended = (state: FlowState) => state.merge !== undefined || state.pr?.closed === true;

/** La sesión vuelve al repo principal. Si el PR ya se mergeó o se cerró, borra el worktree; sin `merge` en el flujo, queda. */
async function finish(session: FlowSession, ctx: ExtensionContext): Promise<void> {
	const state = session.current();
	await session.unbind(ctx);
	if (!ended(state)) { ctx.ui.notify(`${statusText(state)}\nLa sesión volvió al repo principal; el worktree queda.`, "info"); return; }
	const left = await cleanup(session, state);
	ctx.ui.notify(`${statusText(state)}\nLa sesión volvió al repo principal${left.removed ? ` y borré el worktree ${state.worktree}; la rama ${state.branch} queda.` : "."}`, "info");
	if (left.warning) ctx.ui.notify(left.warning, "warning");
}

/** Borra el worktree del flujo si sólo tiene lo del flujo. Lo que dejaron el setup y los gates no cuenta como cambio de la
 * persona; cualquier otra cosa lo deja en su lugar, con un aviso y la ruta. */
async function cleanup(session: FlowSession, state: FlowState): Promise<{ removed: boolean; warning?: string }> {
	// Sin señal: el flujo ya se soltó y su controller está cortado.
	try {
		const { removed, foreign } = await removeWorktree({ runner: session.runner }, state.mainRoot, { path: state.worktree, branch: state.branch, ignore: state.artifacts ?? [] });
		if (!foreign.length) return { removed };
		const files = terminalSafe(foreign.slice(0, 10).join(", ")) + (foreign.length > 10 ? "…" : "");
		return { removed, warning: `No borré el worktree ${state.worktree}: tiene cambios que no son del flujo (${files}). Revisalos; para borrarlo, git worktree remove --force ${state.worktree}` };
	} catch (error) { return { removed: false, warning: `No se pudo borrar el worktree ${state.worktree}: ${message(error)}` }; }
}

/** `implementation`: setup y gates antes de tocar código, y el turno pasa al Implementador. */
async function implementation(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<void> {
	let state = session.current();
	const resumed = state.stage === "working";
	if (!resumed) {
		// Con un plan, la pregunta es por el plan vigente (y se puede contestar con una indicación que le llega al Implementador, junto al plan); sin él, por el pedido.
		if (ask) {
			const plan = currentPlan(state);
			const title = plan ? `${planAsk(plan, state.issue.number, state.issue.url)}\n¿Implemento este plan?` : `Implementación · issue #${state.issue.number}\n${state.issue.title}\n¿Implemento el pedido?`;
			if (!await confirm(session, ctx, "implementation", title, { note: true }, signal, plan?.number)) return;
		}
		// Setup y gates de base pueden tardar minutos: cada comando se ve en el chat y en el pie, no sólo en la línea de estado.
		const total = (step.settings.setup ?? []).length + (step.settings.gates ?? []).length;
		// El panel, con sus teclas, sólo está en la TUI; en RPC y JSON lo escrito se sigue anotando.
		const keys = ctx.hasUI && ctx.mode === "tui" ? "Con c le dejás una indicación; Esc pausa." : "Lo que escribas mientras tanto se anota para él.";
		let started = 0;
		const onCommand = (command: string, owner?: string) => {
			const what = owner ? `esperando turno de checks (${owner}) para ${command}` : `${command} (${++started} de ${total})`;
			session.working(ctx, what, `antes de pasarle el turno al Implementador corro el setup y los gates sobre la base: ${what}. ${keys}`);
		};
		session.working(ctx, "preparando implementation");
		const checkout = { root: state.worktree, commonDir: state.commonDir }, deps = { ...session.gates, now: session.now, onCommand };
		const git = { runner: session.runner, signal }, before = await changedFiles(git, state.worktree);
		// Un comando cortado devuelve su corrida en vez de fallar: un stop no es un setup en rojo.
		const setup = await runCommands(checkout, step.settings.setup ?? [], "setup", signal, deps);
		signal.throwIfAborted();
		if (!green(setup)) { await session.pause(ctx, `El setup falló:\n${runLines(setup).join("\n")}\n${setup.at(-1)?.output.slice(-1500) ?? ""}`); return; }
		const baseline = await runCommands(checkout, step.settings.gates ?? [], "gate", signal, deps);
		signal.throwIfAborted();
		const artifacts = (await changedFiles(git, state.worktree)).filter((file) => !before.includes(file)).slice(0, 2000);
		state = await session.save((s) => { s.stage = "working"; s.attempts = 0; s.baseline = baseline; s.artifacts = artifacts; });
		session.working(ctx, undefined);
	}
	const model = await session.enterImplementer(ctx);
	if (signal.aborted) { await session.leaveImplementer(ctx); signal.throwIfAborted(); }
	ctx.ui.notify(`Flujo #${state.issue.number} · implementation · ${model}`, "info");
	// Lo que la persona escribió antes (Sí, con una indicación, o mientras OMI corría el setup) le llega a este step, también lo que
	// anotó hasta recién: el arranque sale del estado ya marcado.
	const marked = await session.save((s) => { for (const i of s.indications) if (!i.delivered) { i.delivered = true; i.step = "implementation"; } });
	session.pi.sendMessage({ customType: FLOW_MESSAGE, content: implementationKickoff(marked, session.config(marked), resumed), display: true }, { triggerTurn: true });
}

/** `pr`: abre o reusa el PR draft y, con lentes en `pr`, corre las rondas de revisión (review.ts). Un corte después de abrirlo retoma
 * en las rondas: con `state.pr` ya guardado no se vuelve a pushear ni a preguntar. */
async function pullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal, requested: boolean): Promise<boolean> {
	// El sí de un /omi-flow que retoma vale para la pregunta donde se pausó: si el PR todavía no estaba, era la de abrirlo.
	const inRounds = requested && session.current().pr !== undefined, opening = session.current().pr === undefined;
	if (opening && !await openPullRequest(session, ctx, step, ask, signal)) return false;
	// Sin lentes (de OMI ni de workflow), abrir el PR cierra el step (en el mismo guardado: no hay un estado a medias).
	if (opening && !hasLenses(step)) return true;
	return reviewRounds(session, ctx, step, signal, inRounds);
}

/** Push del commit con los gates en verde y PR draft con `Closes #N`. Si la rama ya tiene PR, lo reusa. Con lentes en `pr`, el step
 * sigue en `pr` hasta que terminan las rondas; sin ellos, termina. */
async function openPullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<boolean> {
	let state = session.current();
	const commit = state.commit;
	if (!commit) { await session.pause(ctx, "No hay un commit de implementation para publicar"); return false; }
	const told = state.indications.filter((i) => i.step === "implementation" || i.step === "plan").length;
	const mentions = told ? `\nEl cuerpo incluye ${told === 1 ? "tu indicación" : `tus ${told} indicaciones`}.` : "";
	if (ask && !await confirm(session, ctx, "pr", `PR draft · issue #${state.issue.number}\nGates en verde · ${commit.sha.slice(0, 7)} ${terminalSafe(commit.message)}${mentions}\n¿Abro el PR draft?`, {}, signal)) return false;
	session.working(ctx, "publicando el PR draft", "publico la rama y abro el PR draft.");
	const git = session.github(ctx, signal);
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== commit.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de que pasaron los gates sobre ${commit.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return false; }
	let pr = await findPullRequest(git, state.worktree, state.repo, state.branch);
	if (pr?.state !== "MERGED" && await remoteHead(git, state.worktree, state.branch) !== head) await pushBranch(git, state.worktree, head, state.branch);
	if (!pr) pr = await createDraftPullRequest(git, state.worktree, state.repo, { branch: state.branch, title: commit.message, body: pullRequestBody(state) });
	const opened = pr;
	state = await session.save((s) => { s.pr = { number: opened.number, url: opened.url }; if (!hasLenses(step)) moveOn(s, session.config(s)); });
	session.working(ctx, undefined);
	ctx.ui.notify(`Flujo #${state.issue.number} · PR draft #${opened.number}: ${opened.url}`, "info");
	return true;
}

/** Lecturas del PR para confirmar el merge después del PUT: GitHub puede tardar en mostrarlo. */
const CONFIRM_READS = 3;

/** `merge`: PR a listo, espera del CI y merge del commit con los gates en verde, con el `method` de settings y sin bypass de
 * admin. Antes de tocar GitHub mira el PR: un merge hecho afuera, o uno que un corte dejó sin guardar, cuenta y no se repite. */
async function mergePullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<boolean> {
	const state = session.current(), { commit, pr } = state;
	if (!commit || !pr) { await session.pause(ctx, "No hay un PR del flujo para mergear"); return false; }
	const gh = session.github(ctx, signal), root = state.mainRoot, method = step.settings.method ?? "squash";
	const read = () => readPull(gh, root, state.repo, pr.number, state.branch);
	const seen: SeenChecks = new Map(state.ciSeen?.sha === commit.sha ? state.ciSeen.checks.map((check) => [check.key, check]) : []);
	const saveSeen = async (reserve = false) => {
		await session.save((s) => {
			s.ciSeen = { sha: commit.sha, checks: [...seen.values()] };
			if (reserve) s.ciRerunSha = commit.sha;
		});
	};
	const remember = async (p: PullView) => {
		if (p.state === "OPEN" && p.headSha === commit.sha && rememberChecks(seen, p.checks)) await saveSeen();
		return p;
	};
	const readSeen = async () => remember(await read());
	const used = () => session.current().ciRerunSha === commit.sha;
	const pause = async (reason: string) => { await session.pause(ctx, reason); return false; };
	session.working(ctx, `leyendo el PR #${pr.number}`);
	let pull = await readSeen();
	const settled = await landed(session, ctx, pull, commit.sha);
	if (settled !== undefined) return settled;
	if (used() && ![...seen.values()].some((check) => check.rerun)) {
		return pause(`El CI del PR #${pr.number} ya usó el reintento para este commit, pero no se puede confirmar qué checks debían volver a verde. Revisá el CI y mergeá en GitHub; /omi-flow reconoce ese merge.`);
	}
	// Un comentario de una persona con escritura que ninguna ronda trató: si quedan rondas, vuelve a `pr`; ante un tope, el flujo pausa.
	const late = await lateComments(session, ctx, signal);
	if (late === "pr") return true;
	if (late === "paused") return false;
	const limit = minutes(session.ci.limitMs);
	const conflict = `El PR #${pr.number} choca con main: resolvé el conflicto o mergealo en GitHub y seguí con /omi-flow.`;
	const blocked = async (p: PullView): Promise<boolean | undefined> => {
		const result = await landed(session, ctx, p, commit.sha);
		if (result !== undefined) return result;
		if (p.conflicting) { await session.pause(ctx, conflict); return false; }
		return undefined;
	};
	const asking = ask && state.stage !== "working";
	if (asking) {
		const checks = evaluateCi(seen, pull.checks);
		const retry = used() ? " El reintento de este commit ya se usó." : failedRuns(checks).length
			? " Si el rojo sigue siendo reintentable, vuelvo a correr una vez los jobs que fallaron."
			: checks.some((check) => check.state === "failed")
				? " Si queda algún fallo sin run de GitHub Actions, pauso sin reintentar ningún job. Si todos los fallos son reintentables, vuelvo a correr una vez los jobs que fallaron."
				: " Si el CI falla y todos los fallos son de GitHub Actions, vuelvo a correr una vez los jobs que fallaron.";
		const title = [
			`Merge · issue #${state.issue.number}\nPR #${pr.number} · ${commit.sha.slice(0, 7)} ${terminalSafe(commit.message)}`,
			summarizeCi(checks), ...(pull.conflicting ? [conflict] : []),
			`Sí: ${pull.conflicting ? "pauso si sigue el conflicto. Si se resuelve, " : ""}${pull.isDraft ? "lo paso a listo y " : ""}espero el CI (hasta ${limit} min).${retry} Sólo lo mergeo con ${method} si el CI lo permite.`,
			"¿Mergeo el PR?",
		].join("\n");
		if (!await confirm(session, ctx, "merge", title, {}, signal)) return false;
	}
	// El PR pudo cambiar mientras se esperaba la respuesta o se trataban los comentarios.
	pull = await readSeen();
	const unavailable = await blocked(pull);
	if (unavailable !== undefined) return unavailable;
	if (state.stage !== "working") await session.save((s) => { s.stage = "working"; });
	if (pull.isDraft) {
		session.working(ctx, `pasando el PR #${pr.number} a listo`, `paso el PR #${pr.number} a listo para revisar.`);
		// Puede haber llegado igual: se mira antes de decir que falló.
		try { await markReady(gh, root, state.repo, pr.number); }
		catch (error) {
			signal.throwIfAborted();
			const seenReady = await readSeen(), stopped = await blocked(seenReady);
			if (stopped !== undefined) return stopped;
			if (seenReady.isDraft) throw error;
		}
	}
	const red = (names: readonly string[]) => `El CI del PR #${pr.number} está en rojo: ${names.length > 1 ? "fallaron" : "falló"} ${listed(names)}.`;
	const pending = (names: string[]) => names.length ? `${names.length > 1 ? "siguen pendientes" : "sigue pendiente"} ${listed(names)}` : "GitHub no informó ningún check";
	const tooLate = () => pause(`El CI del PR #${pr.number} llegó fuera de plazo (${limit} min). /omi-flow vuelve a esperarlo.`);
	session.working(ctx, `esperando el CI del PR #${pr.number}`, `espero el CI del PR #${pr.number}, hasta ${limit} min.`);
	// La aprobación guardada de merge incluye el reintento, aunque se haya pausado antes de usarlo.
	const ci = await waitForCi(session.ci, {
		signal, read, seen, saveSeen, stop: (p) => p.state !== "OPEN" || p.headSha !== commit.sha || p.conflicting,
		...(!used() && (step.settings.auto || session.current().approved === "merge") ? { rerun: async (runs: readonly number[], failed: readonly string[], deadline: number) => {
			const beforeDeadline = async <T>(work: (g: GitHub) => Promise<T>): Promise<T> => {
				signal.throwIfAborted();
				const remaining = deadline - session.ci.now();
				if (remaining <= 0) throw new Error("se venció el plazo del CI");
				const attempt = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remaining))]);
				let onAbort: (() => void) | undefined;
				const cut = new Promise<never>((_resolve, reject) => {
					onAbort = () => reject(attempt.reason);
					attempt.addEventListener("abort", onAbort, { once: true });
				});
				try {
					const result = await Promise.race([work({ ...gh, signal: attempt }), cut]);
					if (session.ci.now() >= deadline) throw new Error("se venció el plazo del CI");
					return result;
				} catch (error) {
					signal.throwIfAborted();
					if (attempt.aborted) throw new Error("se venció el plazo del CI");
					throw error;
				} finally { if (onAbort) attempt.removeEventListener("abort", onAbort); }
			};
			for (const id of runs) {
				try {
					if (await beforeDeadline((g) => readRunHead(g, root, state.repo, id)) !== commit.sha) throw new Error("pertenece a otro commit");
				} catch (error) {
					signal.throwIfAborted();
					throw new Error(`${red(failed)} No reintenté ningún job: no pude confirmar que el run ${id} sea del commit revisado (${message(error)}). Revisá el CI en GitHub y seguí con /omi-flow.`);
				}
			}
			signal.throwIfAborted();
			await saveSeen(true);
			ctx.ui.notify(`Flujo #${state.issue.number} · CI del PR #${pr.number}: vuelvo a correr los jobs que fallaron, una vez para este commit.`, "info");
			for (const id of runs) {
				try { await beforeDeadline((g) => rerunFailed(g, root, state.repo, id)); }
				catch (error) {
					signal.throwIfAborted();
					throw new Error(`No pude confirmar el reintento del run ${id} del PR #${pr.number}: ${message(error)}. Revisalo en GitHub y seguí con /omi-flow: OMI no lo repite solo.`);
				}
			}
		} } : {}),
		// El texto trae su propio tiempo y cambia cada minuto; el reloj del panel sigue el de toda la espera.
		progress: (waiting, elapsed) => session.working(ctx, `CI del PR #${pr.number}: ${waiting} (${elapsed})`, undefined, `esperando el CI del PR #${pr.number}`),
	});
	if (ci.outcome === "stopped") return await blocked(await remember(ci.pull)) ?? false;
	if (ci.outcome === "failed") return pause(`${red(ci.names)}${ci.detail ? ` ${ci.detail}` : ""}${used() ? " El reintento para este commit ya se usó." : ""} Si es intermitente, volvé a correrlo en GitHub y seguí con /omi-flow. Un commit nuevo no se mergea desde el flujo: mergearlo en GitHub también cuenta.`);
	if (ci.outcome === "late") return tooLate();
	if (ci.outcome === "expired") {
		const why = ci.readFailed
			? `no pude confirmar el estado del CI: GitHub devolvió una lectura inválida al vencer el plazo.${ci.names.length ? ` En la última lectura válida: ${pending(ci.names)}.` : ""}`
			: `${pending(ci.names)}.`;
		return pause(`El CI del PR #${pr.number} no terminó en ${limit} min: ${why} ${used() ? "Revisá el reintento en GitHub: /omi-flow vuelve a esperar el CI, pero no repite el pedido." : "/omi-flow vuelve a esperarlo."}`);
	}
	// Los comentarios pudieron llegar durante el CI. Después de tratarlos, el PR es la última lectura antes del PUT.
	const again = await lateComments(session, ctx, signal);
	if (again === "pr") return true;
	if (again === "paused") return false;
	pull = await readSeen();
	const changed = await blocked(pull);
	if (changed !== undefined) return changed;
	if (pull.isDraft) return pause(`El PR #${pr.number} volvió a draft antes del merge. /omi-flow lo vuelve a mirar.`);
	const last = evaluateCi(seen, pull.checks);
	const failed = last.filter((check) => check.state === "failed").map((check) => check.name);
	const waiting = last.filter((check) => check.state === "pending").map((check) => check.name);
	if (failed.length) return pause(`${red(failed)} Cambió antes del merge; /omi-flow vuelve a esperar el CI.`);
	if (waiting.length) return pause(`El CI del PR #${pr.number} cambió antes del merge: ${pending(waiting)}. /omi-flow vuelve a esperarlo.`);
	const mergeExpired = () => last.length ? tooLate() : pause(`Se venció el plazo del CI del PR #${pr.number} antes del merge. /omi-flow vuelve a esperarlo.`);
	if (session.ci.now() >= ci.deadline) return mergeExpired();
	session.working(ctx, `mergeando el PR #${pr.number}`, `${last.length ? "CI en verde" : "el PR no tiene checks"}: mergeo el PR #${pr.number} con ${method}, en ${commit.sha.slice(0, 7)}.`);
	if (session.ci.now() >= ci.deadline) return mergeExpired();
	let refused: string | undefined;
	try { await mergePull(gh, root, state.repo, pr.number, commit.sha, method); }
	catch (error) { signal.throwIfAborted(); refused = message(error); }
	// Se confirma leyendo, nunca repitiendo el PUT: un resultado incierto se mira en el PR.
	for (let attempt = 1; ; attempt++) {
		const confirmation = await read().catch((error: unknown) => { signal.throwIfAborted(); if (error instanceof GitHubError || attempt === CONFIRM_READS) throw error; return undefined; });
		if (confirmation) pull = await remember(confirmation);
		const known = confirmation && (pull.state === "CLOSED" || pull.headSha !== commit.sha || (pull.state === "MERGED" && pull.mergeCommit) || (pull.state === "OPEN" && refused));
		if (known || attempt === CONFIRM_READS) break;
		await session.ci.sleep(Math.min(session.ci.pollMs, 5000), signal);
	}
	const after = await landed(session, ctx, pull, commit.sha);
	if (after !== undefined) return after;
	await session.pause(ctx, refused
		? `GitHub no mergeó el PR #${pr.number}: ${refused}\nRevisá la protección de la rama, los conflictos o tus permisos y seguí con /omi-flow; mergearlo en GitHub también cuenta.`
		: `GitHub aceptó el merge del PR #${pr.number} pero todavía no lo muestra mergeado. /omi-flow lo vuelve a mirar antes de reintentar.`);
	return false;
}

/** El PR ya no espera a OMI: mergeado (afuera, o antes de un corte), cerrado o en otro HEAD. true: el step terminó; false: el
 * flujo se pausó; undefined: sigue abierto en el commit revisado. */
async function landed(session: FlowSession, ctx: ExtensionContext, pull: PullView, sha: string): Promise<boolean | undefined> {
	if (pull.state === "MERGED") {
		const merged = pull.mergeCommit;
		if (!merged) throw new Error(`GitHub dice que el PR #${pull.number} está mergeado pero no informa el commit del merge; /omi-flow lo vuelve a mirar`);
		const saved = await session.save((s) => { s.merge = { commit: merged, at: pull.mergedAt ?? session.now() }; moveOn(s, session.config(s)); });
		session.working(ctx, undefined);
		ctx.ui.notify(`Flujo #${saved.issue.number} · PR #${pull.number} mergeado · ${merged.slice(0, 12)}`, "info");
		return true;
	}
	if (pull.state === "CLOSED") {
		// Termina sin error: cerrar el PR es una decisión, no un fallo. Los steps que seguían ya no tienen sobre qué correr.
		await session.save((s) => { s.status = "done"; s.stage = "pending"; delete s.owner; if (s.pr) s.pr.closed = true; s.reason = `El PR #${pull.number} se cerró sin merge: ${pull.url}`; });
		session.working(ctx, undefined);
		return true;
	}
	if (pull.headSha !== sha) {
		await session.pause(ctx, `El PR #${pull.number} avanzó a ${pull.headSha.slice(0, 12)}: OMI mergea sólo el commit que pasó los gates (${sha.slice(0, 12)}). Volvé la rama a ese commit y seguí con /omi-flow, o mergealo en GitHub: también cuenta.`);
		return false;
	}
	return undefined;
}
