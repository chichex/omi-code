// Las rondas de `pr` (#143, Fase 3 de OMI Flow): después de abrir o reusar el PR draft, los lentes lo revisan, el verificador (#150)
// junta sus repetidos y revisa su severidad, y el Implementador corrige, hasta `max_rounds`. Cada lente, el verificador y el Implementador de la
// corrección ven el issue y las indicaciones de la persona ya entregadas (#158); la llamada que sólo clasifica comentarios, no. Una ronda es
// revisar y corregir; la última revisión sólo anota, así lo que se mergea es lo que se revisó. Con `max_rounds: 2`: revisar → corregir →
// revisar y anotar → `merge`. Si una revisión no deja nada que corregir, `pr` termina.
// El estado es la verdad: cada parte de la ronda (revisar, comentar, corregir, empujar, responder) queda guardada, y `/omi-flow`
// sigue en la que estaba sin repetir lo ya publicado: antes de publicar, OMI busca su marcador en GitHub (y si hay uno y no sabe qué cuenta usa `gh`, pausa: ver `ownComment`).
// Los comentarios del PR se leen en cada ronda. Los del issue, sólo en la ronda 1, salvo en un flujo con plan (#177): ahí también en las rondas siguientes y en `merge` (ver `issueScope`),
// así lo que una revisión del plan no trató (trata hasta 150) y lo que no cabe en el lote de 50 de una ronda no se pierde.
// Sólo `handled` dice qué comentarios ya se trataron.
// Las rondas de `plan` (#177, plan.ts) usan lo mismo que no es del diff, el push ni el PR: el verificador (`verifyRound`), la clasificación de comentarios (`classifyComments`), el tope
// de llamadas a la vez (`pooled`), los comentarios de OMI con su marcador (`ownComment`) y cada hallazgo de una persona (`asFinding`). Con `run.step.id === "plan"`, el verificador usa
// las filas `plan · <lens>` y sus prompts para un plan.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, type FlowStep } from "../../flow/config.ts";
import { intakeMaterial } from "../../flow/disambiguation.ts";
import { numbered, opensRound, PERSON, redact, safePath } from "../../flow/findings.ts";
import { assertBranch, headOf, pushBranch, readCommitDiff, remoteHead } from "../../flow/git.ts";
import { editBody, issueComments, lineComments, postComment, postedId, replyInThread, resolveThread, unreachable, viewer, type RemoteComment } from "../../flow/github-comments.ts";
import { readPull, type GitHub, type VerifyWrite } from "../../flow/github.ts";
import { classifierSystem, classifierUser, completenessComments, completenessContext, cutMarked, LENS_MAX_PARTS, lensParts, lensSystem, lensUser, readableByVerifier, verifierDiff, verifierSystem, verifierUser } from "../../flow/lenses.ts";
import { approvedExpansions, planContextOf } from "../../flow/plan.ts";
import { classesOf, commentUrl, markHandled, peopleComments, sortByClass, type CommentClass, type Person } from "../../flow/people.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { hasMarker, REPLY_MARKER, replyBody, ROUND_MARKER, roundComment } from "../../flow/review-comment.ts";
import type { Discarded, Finding, FlowState, Round, Unasked } from "../../flow/state.ts";
import { moveOn } from "../../flow/steps.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { applyVerdict, MAX_VERIFIED, VERIFIER } from "../../flow/verifier.ts";
import { runWorkflowLens, workflowLenses, type WorkflowLens } from "../../flow/workflow-lens.ts";
import { shorten } from "../../flow/words.ts";
import type { ModelProfile } from "../../profiles/catalog.ts";
import { resolveSessionProfile, sessionProfileName } from "../../profiles/session.ts";
import { canAsk } from "../questions/ask.ts";
import { ASK_TOOL } from "../questions/tool.ts";
import { ask } from "./ask.ts";
import { callLens, callVerifier, lensModel, type LensModel, type VerifierResult } from "./lens-call.ts";
import { readKit, type ToolKit } from "./lens-tools.ts";
import { correctionKickoff, FLOW_MESSAGE, IMPLEMENTER_TOOLS } from "./prompts.ts";
import type { FlowSession } from "./session.ts";

/** `lenses`: los lentes de OMI (los que llaman a un modelo). `workflows`: los de workflow (#174), aparte: no usan modelo ni fila de perfil y corren en GitHub Actions. */
export interface Run { session: FlowSession; ctx: ExtensionContext; signal: AbortSignal; step: FlowStep; max: number; lenses: string[]; workflows: WorkflowLens[] }
export const roundsOf = (state: FlowState): Round[] => state.rounds ?? [];
export function roundOf(state: FlowState, number: number): Round {
	const round = state.rounds?.find((item) => item.number === number);
	if (!round) throw new Error(`La ronda ${number} no está en el estado del flujo`);
	return round;
}
export const gitOf = (run: Run) => run.session.github(run.ctx, run.signal);
/** Dónde mira OMI un marcador y qué iba a publicar, para el mensaje de pausa: `where` (ej.: «El issue #42», «El PR #100»), `what` (ej.: «la ronda 2 del plan») y `flow`, el issue del flujo (para «/omi-flow #N»). */
export interface Marked { where: string; what: string; flow: number }
/** Lo que va a la pausa sale sin controles de terminal, con los secretos tapados y corto: puede traer texto de un comentario (un autor, una clave). */
const safe = (value: string, max = 160): string => shorten(redact(terminalSafe(value)), max);
/** El motivo de la pausa cuando ya hay un comentario con el marcador de OMI y GitHub no dice qué cuenta usa `gh` (`viewer` sin valor: el token de una app, o la consulta falló): no se puede comprobar de quién
 * es. Es uno solo para la ronda del plan, la de `pr`, las respuestas y la edición tardía de la ronda, y tiene las tres salidas. */
export const unknownAccount = (at: Marked): string =>
	`${safe(at.where)} ya tiene un comentario con el marcador de ${safe(at.what)} y GitHub no dice quién es la cuenta que usa gh: OMI no puede comprobar que sea suyo. Si el comentario no es de OMI, borralo y retomá con /omi-flow #${at.flow}. Si es de OMI, usá una credencial de gh que informe la cuenta. Si fue un error pasajero, /omi-flow #${at.flow} reintenta.`;
/** El error de `ownComment`: hay un comentario con el marcador y no se sabe quién es OMI. No es un fallo de GitHub que se avise y siga: el flujo pausa con el mensaje. */
export class UnknownAccount extends Error {}
/** El comentario de OMI con ese marcador: su marcador en la primera línea y escrito por quien usa `gh` (`me`). El marcador es HTML oculto y cualquiera puede escribirlo (y se puede predecir):
 * el de otro autor no cuenta, así no le impide a OMI publicar una ronda o una respuesta. Sin login (`me` sin valor) no se sabe de quién es un comentario que ya está: **tira** (el flujo pausa, ver
 * `unknownAccount`) en vez de creerle al marcador y darlo por publicado, o por editable. Sin ningún comentario con ese marcador no hay nada que atribuir: devuelve undefined y se puede publicar. Es la
 * única regla de qué comentario con marcador es de OMI: la usan `published`, el comentario del plan y la edición de la ronda (late.ts). */
export function ownComment(comments: readonly RemoteComment[], marker: string, me: string | undefined, at: Marked): RemoteComment | undefined {
	const marked = comments.filter((comment) => hasMarker(comment.body, marker));
	if (!marked.length) return undefined;
	if (me === undefined) throw new UnknownAccount(unknownAccount(at));
	return marked.find((comment) => comment.author === me);
}
export const published = (comments: readonly RemoteComment[], marker: string, me: string | undefined, at: Marked) => ownComment(comments, marker, me, at) !== undefined;

/** Tras un POST incierto, se puede repetir si la lectura descarta la marca aunque no se sepa el login. Si aparece, `ownComment` exige poder atribuirla. */
function verifyComment(load: (g: GitHub) => Promise<RemoteComment[]>, marker: string, me: string | undefined, at: Marked, output: (id: number) => string): VerifyWrite<string> {
	return async (g) => {
		const comments = await load(g), mine = ownComment(comments, marker, me, at);
		if (mine) return { arrived: output(mine.id) };
		const inconclusive = comments.some((c) => c.bodyUnavailable
			? me === undefined || !c.author || c.author === me
			: !c.author && hasMarker(c.body, marker));
		return inconclusive ? "unknown" : "absent";
	};
}
export function verifyPost(root: string, repo: string, target: Parameters<typeof postComment>[3], marker: string, me: string | undefined, at: Marked): VerifyWrite<string> {
	const area = target.kind === "pr" ? "pull" : "issues";
	return verifyComment((g) => issueComments(g, root, repo, target.number), marker, me, at, (id) => `https://github.com/${repo}/${area}/${target.number}#issuecomment-${id}`);
}
/** De dónde lee comentarios del issue una ronda de `pr` y la comprobación tardía de `merge` (`peopleComments`): la ronda 1 (`first`) siempre; con un plan guardado, también las siguientes y `merge`: una revisión
 * del plan trata hasta 150 comentarios y una ronda de `pr`, hasta `LOT`, y lo que no entró queda sin marcar en `handled` para la próxima lectura. Sin plan, el issue se lee sólo en la ronda 1, como siempre. */
export function issueScope(state: FlowState, first: boolean): { issue?: { number: number; since: string; request?: string } } {
	return first || state.plan ? { issue: { number: state.issue.number, since: state.createdAt, ...(state.intake ? { request: state.intake.request } : {}) } } : {};
}
const finish = (run: Run) => run.session.save((s) => moveOn(s, run.session.config(s)));
/** Los lentes de OMI de `pr`; los propios `.sh` y `.md` llegan en la Fase 6 (los de workflow, ver `workflowLenses`, ya corren). */
export const omiLenses = (step: FlowStep): string[] => step.lenses.filter((lens) => lens.kind === "omi").map((lens) => lens.id);
/** `pr` revisa si tiene algún lente que corra: de OMI o de workflow. Sin ninguno, el step termina sin rondas. */
export const hasLenses = (step: FlowStep): boolean => omiLenses(step).length + workflowLenses(step).length > 0;
/** Los ids de todos los lentes de una ronda, los de OMI primero. */
export const lensNames = (run: Pick<Run, "lenses" | "workflows">): string[] => [...run.lenses, ...run.workflows.map((lens) => lens.id)];
export const maxRounds = (step: FlowStep) => step.settings.max_rounds ?? DEFAULTS.max_rounds;
/** Lecturas del PR antes de decir que su HEAD no es el revisado: justo después de un push, GitHub puede mostrar todavía el anterior. */
const HEAD_READS = 3;
/** Cuántas llamadas de lentes corren a la vez: un diff por partes y varios lentes no tiran de golpe decenas de pedidos al proveedor. */
export const LENS_CALLS_AT_ONCE = 4;
/** Como Promise.all sobre `items`, pero con a lo sumo `limit` en vuelo; los resultados salen en el orden de `items`. */
export async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) { const at = next++; results[at] = await work(items[at]!); }
	}));
	return results;
}

/** `pr` después de abrir el PR: las rondas. Sin lentes de OMI ni de workflow, el step termina enseguida. true: el step terminó y el flujo sigue;
 * false: quedó pausado o el turno pasó al Implementador. `requested`: el /omi-flow que retomó es el sí a la primera pregunta. */
export async function reviewRounds(session: FlowSession, ctx: ExtensionContext, step: FlowStep, signal: AbortSignal, requested: boolean): Promise<boolean> {
	if (!hasLenses(step)) { await session.save((s) => moveOn(s, session.config(s))); return true; }
	const run: Run = { session, ctx, signal, step, max: maxRounds(step), lenses: omiLenses(step), workflows: workflowLenses(step) };
	let yes = requested, fresh = false;
	for (;;) {
		signal.throwIfAborted();
		const round = roundsOf(session.current()).at(-1);
		if (!round || round.stage === "done") {
			const began = await begin(run, yes);
			yes = false;
			if (began === "go") continue;
			return began === "end";
		}
		switch (round.stage) {
			case "review": if (!await review(run, round)) return false; break;
			case "found": {
				const next = await decide(run, round, yes);
				yes = false;
				if (next === "stop") return false;
				fresh = next === "fix";
				break;
			}
			case "fixing": await correct(run, round, !fresh); return false;
			case "fixed": if (!await push(run, round)) return false; break;
			case "pushed": await answer(run, round); if (await close(run, round)) return true; break;
		}
	}
}

/** Arranca la ronda siguiente: mira el PR, pregunta si `auto_review` es false y deja la ronda en `review`. */
async function begin(run: Run, yes: boolean): Promise<"go" | "end" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), { commit, pr } = state;
	if (!commit || !pr) { await session.pause(ctx, "No hay un PR del flujo para revisar"); return "stop"; }
	const number = roundsOf(state).length + 1, git = gitOf(run);
	if (number > run.max) { await finish(run); return "end"; }
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== commit.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de que pasaron los gates sobre ${commit.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return "stop"; }
	session.working(ctx, `leyendo el PR #${pr.number}`);
	let pull = await readPull(git, state.mainRoot, state.repo, pr.number, state.branch);
	for (let read = 1; read < HEAD_READS && pull.state === "OPEN" && pull.headSha !== commit.sha; read++) {
		await session.ci.sleep(Math.min(session.ci.pollMs, 5000), signal);
		pull = await readPull(git, state.mainRoot, state.repo, pr.number, state.branch);
	}
	session.working(ctx, undefined);
	// Mergeado o cerrado afuera: lo ve `merge`, que sabe terminar el flujo.
	if (pull.state !== "OPEN") { await finish(run); return "end"; }
	if (pull.headSha !== commit.sha) {
		// Atrás, no adelante: GitHub todavía no muestra el push de la corrección.
		const behind = roundsOf(state).some((item) => item.commit === pull.headSha);
		await session.pause(ctx, behind
			? `GitHub todavía muestra el PR #${pr.number} en ${pull.headSha.slice(0, 12)}, de antes de la corrección ${commit.sha.slice(0, 12)}. /omi-flow lo vuelve a mirar.`
			: `El PR #${pr.number} avanzó a ${pull.headSha.slice(0, 12)}: OMI revisa sólo el commit que pasó los gates (${commit.sha.slice(0, 12)}). Volvé la rama a ese commit y seguí con /omi-flow.`);
		return "stop";
	}
	if (!run.step.settings.auto_review && !yes) {
		const answered = await ask(session, ctx, "pr", `Revisión · issue #${state.issue.number} · ronda ${number} de ${run.max}\nPR #${pr.number} · ${commit.sha.slice(0, 7)}\nLentes: ${lensNames(run).join(", ")}\n¿Reviso el PR?`, { optional: true }, signal);
		if (answered === "stop") return "stop";
		if (answered === "skip") {
			await session.save((s) => { (s.rounds ??= []).push({ number, commit: commit.sha, stage: "done", findings: [], missing: [], skipped: true }); moveOn(s, session.config(s)); });
			ctx.ui.notify(`Flujo #${state.issue.number} · ronda ${number} salteada: sigue a merge sin revisar.`, "info");
			return "end";
		}
	}
	await session.save((s) => { (s.rounds ??= []).push({ number, commit: commit.sha, stage: "review", findings: [], missing: [] }); });
	return "go";
}

/** Hasta cuánto del comentario de una persona guarda un hallazgo (`text` del estado): lo que sobra o GitHub no trajo se avisa con la marca de corte. */
const FINDING_TEXT = 4000;
/** El texto de un hallazgo que sale de un comentario: entero si entra; si no, cortado y con la marca «… (+N caracteres)» que el Implementador lee, con lo que
 * faltó desde GitHub (`cut`) incluido. Nunca los primeros 4 000 caracteres en silencio. */
const requestText = (person: Person): string => {
	const text = redact(person.text);
	return text.length <= FINDING_TEXT && !person.cut ? text : cutMarked(text, FINDING_TEXT - 40, person.cut);
};
export const asFinding = (person: Person, id: string): Finding => {
	const path = person.path ? safePath(person.path) : undefined;
	return { id, source: PERSON, severity: "unknown", text: requestText(person), ...(path ? { path, ...(person.line ? { line: person.line } : {}) } : {}),
		comment: { key: person.key, kind: person.kind, id: person.id, author: person.author.slice(0, 100), ...(person.thread ? { thread: person.thread } : {}) } };
};

/** Cuántos comentarios de personas entran en una llamada de clasificación y, como mucho, en la lectura de una ronda: el estado tiene un tope de hallazgos. */
export const LOT = 50;

/** Resuelve el modelo de la fila `pr · verificador` (`plan · verificador`, en `plan`) y corre `call`. Cualquier fallo (un modelo que no está o no tiene autenticación, el
 * proveedor, el plazo, una respuesta cortada o sin ningún ítem que corresponda a lo que recibió) vuelve como `reason`; sólo un corte del
 * flujo tira. */
async function withVerifier(run: Run, profile: ModelProfile | null, status: { label: string; detail: string }, call: (model: LensModel) => Promise<VerifierResult>): Promise<VerifierResult> {
	const { session, ctx, signal } = run;
	try {
		const model = lensModel(ctx, profile, VERIFIER, run.step.id === "plan" ? "plan" : "pr");
		session.working(ctx, status.label, status.detail);
		return await call(model);
	} catch (error) {
		signal.throwIfAborted();
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Qué se sabe de los comentarios antes de preguntarle al verificador: la clase que ya se guardó de cada uno (`cached`, no se vuelve a
 * clasificar) y los que hay que mandarle (`send`). Uno que el verificador no ve entero no se le manda: entra sin clasificar. */
function toClassify(state: FlowState, people: readonly Person[]): { cached: Map<string, CommentClass>; send: Person[] } {
	const known = new Map((state.classified ?? []).map((item) => [item.key, item.class] as const)), cached = new Map<string, CommentClass>(), send: Person[] = [];
	for (const person of people) {
		const kind = known.get(person.key);
		if (kind) cached.set(person.key, kind);
		else if (readableByVerifier(person)) send.push(person);
	}
	return { cached, send };
}
/** Avisa de los comentarios que el verificador contestó sin clasificar: entran en la ronda como un pedido. */
function noteUnclassified(run: Run, sent: readonly Person[], classes: ReadonlyMap<string, CommentClass>): void {
	const left = sent.filter((person) => !classes.has(person.key)).length;
	if (left) run.ctx.ui.notify(`Flujo #${run.session.current().issue.number} · el verificador no clasificó ${left === 1 ? "un comentario" : `${left} de ${sent.length} comentarios`}: ${left === 1 ? "entra" : "entran"} sin clasificar.`, "warning");
}

/** Los comentarios que no piden nada, como los guarda la ronda: autor, link, un extracto con los secretos tapados y la clase. */
export function unaskedOf(state: FlowState, quiet: readonly Person[], classes: ReadonlyMap<string, CommentClass>): Unasked[] {
	return quiet.flatMap((person) => {
		const kind = classes.get(person.key);
		return kind ? [{ key: person.key, author: person.author.slice(0, 100), class: kind, excerpt: shorten(redact(person.text), 300), url: commentUrl(state.repo, { pr: state.pr?.number ?? 0, issue: state.issue.number }, person) }] : [];
	});
}

/** Clasifica comentarios de personas cuando no hay hallazgos de los lentes que verificar (#151): una llamada propia al verificador, con
 * su propio prompt, sin tools y sin el pedido ni el diff. Lo ya clasificado (`state.classified`) no se vuelve a preguntar. Lo que no
 * clasifica (un fallo, una respuesta sin ese comentario o con una clase que no vale) entra: ante la duda, entra, y se avisa. `failed`: por qué
 * no hubo resultado. Nunca frena el flujo; sólo un corte tira. */
export async function classifyComments(run: Run, people: readonly Person[]): Promise<{ classes: ReadonlyMap<string, CommentClass>; failed?: string }> {
	const { session, ctx, signal } = run, state = session.current(), { cached, send } = toClassify(state, people);
	if (!send.length) return { classes: cached };
	try {
		const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
		const many = send.length === 1 ? "el comentario" : `los ${send.length} comentarios`, planning = run.step.id === "plan";
		const result = await withVerifier(run, profile, { label: `clasificando ${many} de personas`, detail: `clasifico ${many} de personas ${planning ? `del issue #${state.issue.number}` : `del PR #${state.pr?.number ?? "?"}`}.` },
			(model) => callVerifier(ctx, { model, system: classifierSystem(planning), user: classifierUser(send), known: new Set() }, signal, session.lens));
		if (!result.ok) return failedClassifying(run, cached, send, result.reason);
		const classes = new Map([...cached, ...classesOf(send, result.classes ?? [])]);
		noteUnclassified(run, send, classes);
		return { classes };
	} catch (error) {
		signal.throwIfAborted();
		return failedClassifying(run, cached, send, error instanceof Error ? error.message : String(error));
	} finally { session.working(ctx, undefined); }
}
function failedClassifying(run: Run, cached: Map<string, CommentClass>, send: readonly Person[], reason: string): { classes: ReadonlyMap<string, CommentClass>; failed: string } {
	run.ctx.ui.notify(`Flujo #${run.session.current().issue.number} · el verificador no dio resultado: ${reason}. ${send.length === 1 ? "El comentario entra" : "Los comentarios entran"} sin clasificar.`, "warning");
	return { classes: cached, failed: reason };
}

/** Lo que deja el verificador en una ronda: los hallazgos de los lentes ya depurados, lo que descartó y la clase que le dio a cada
 * comentario de una persona (por su `key`; sin clase, el comentario entra). */
export interface Verified { findings: Finding[]; discarded: Discarded[]; classes: ReadonlyMap<string, CommentClass>; unverified?: string }

/** Lo que cambia al verificar un PR o un plan: de qué es la ronda en el aviso del panel (`where`, ej.: «del PR #7»), el prompt del sistema y lo que recibe, dados los comentarios de personas que clasifica. */
export interface VerifyInput { where: string; system: string; user: (comments: readonly Person[]) => string }

/** El verificador junta los repetidos de los lentes, revisa la severidad de cada uno y descarta lo que el material contradice (#150), y en
 * la misma llamada clasifica los comentarios de personas que van a entrar en la ronda (#151). Sin hallazgos de los lentes, los comentarios
 * van en una llamada que sólo los clasifica; sin ninguno de los dos no hay nada que verificar. Cualquier fallo del verificador deja la ronda
 * con los hallazgos como los dieron los lentes y los comentarios sin clasificar (entran todos), y lo dice: nunca la frena. Sólo un corte del
 * flujo tira. Es lo mismo para una ronda de `pr` y una de `plan`: `input` dice qué se le manda. */
export async function verifyRound(run: Run, number: number, found: Finding[], people: readonly Person[], input: VerifyInput, profile: ModelProfile | null, tools: ToolKit): Promise<Verified> {
	const { session, ctx, signal } = run, state = session.current();
	if (!found.length) {
		const done = await classifyComments(run, people);
		return { findings: found, discarded: [], classes: done.classes, ...(done.failed ? { unverified: done.failed.slice(0, 500) } : {}) };
	}
	const { cached, send } = toClassify(state, people), same: Verified = { findings: found, discarded: [], classes: cached };
	const items = `${found.length === 1 ? "el hallazgo" : `los ${found.length} hallazgos`} de los lentes${send.length ? ` y ${send.length === 1 ? "el comentario" : `los ${send.length} comentarios`} de personas` : ""}`;
	const result = await withVerifier(run, profile, { label: `verificando ${items}`, detail: `verifico ${items} ${input.where} (ronda ${number} de ${run.max}).` },
		(model) => callVerifier(ctx, { model, system: input.system, user: input.user(send), tools, known: new Set(found.map((finding) => finding.id)) }, signal, session.lens));
	if (!result.ok) {
		ctx.ui.notify(`Flujo #${state.issue.number} · el verificador no dio resultado: ${result.reason}. La ronda sigue con los hallazgos sin verificar${send.length ? " y los comentarios sin clasificar: entran todos" : ""}.`, "warning");
		return { ...same, unverified: result.reason.slice(0, 500) };
	}
	const verdict = applyVerdict(found, result), classes = new Map([...cached, ...classesOf(send, result.classes ?? [])]);
	noteUnclassified(run, send, classes);
	return { findings: numbered(verdict.findings), discarded: verdict.discarded, classes };
}

/** `verifyRound` para el diff de un PR: lo que recibe es el pedido, el plan vigente, los hallazgos y el diff. */
async function verify(run: Run, round: Round, found: Finding[], people: readonly Person[], parts: readonly string[], profile: ModelProfile | null, tools: ToolKit): Promise<Verified> {
	const state = run.session.current(), { diff, shown } = verifierDiff(parts);
	const expansions = approvedExpansions(state);
	const material = [...intakeMaterial(state), ...completenessContext(expansions, roundsOf(state), round.number)];
	return verifyRound(run, round.number, found, people, {
		where: `del PR #${state.pr?.number ?? "?"}`, system: verifierSystem(),
		user: (comments) => verifierUser({ issue: state.issue, material, indications: state.indications, plan: planContextOf(state), hasApprovedExpansions: expansions.length > 0, base: state.base.commit, commit: round.commit, findings: found, comments, diff, shown, total: parts.length }),
	}, profile, tools);
}

/** Cada lente revisa el diff del commit, el verificador depura sus hallazgos y las personas con escritura aportan sus comentarios:
 * todo queda en la ronda. El verificador clasifica los comentarios en la misma llamada (#151): el que informa o aprueba no es un
 * hallazgo, queda en `handled` y la ronda lo cuenta. false: ningún lente dio resultado y el flujo quedó pausado. */
async function review(run: Run, round: Round): Promise<boolean> {
	const { session, ctx, signal } = run, state = session.current(), pr = state.pr!, git = gitOf(run);
	const names = lensNames(run);
	session.working(ctx, `revisando el PR con ${names.length} ${names.length === 1 ? "lente" : "lentes"}`, `reviso el PR #${pr.number} (ronda ${round.number} de ${run.max}) con ${names.join(", ")}.`);
	// Cada parte es una llamada por lente de OMI: un diff enorme no se revisa entero, y la ronda dice cuánto quedó afuera. Un lente de workflow ve el diff entero en GitHub.
	const all = lensParts(await readCommitDiff(git, state.worktree, state.base.commit, round.commit)), parts = all.slice(0, LENS_MAX_PARTS), unread = run.lenses.length ? all.length - parts.length : 0;
	// El modelo de un lente que no está frena la revisión antes de gastar una sola llamada; el del verificador, no: lo resuelve `verify`.
	const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
	const models = run.lenses.map((lens) => ({ lens, model: lensModel(ctx, profile, lens) }));
	// Los lentes y el verificador leen el repo en el commit revisado, con un tope de llamadas por lente y por parte.
	const tools = readKit({ runner: session.runner, worktree: state.worktree, commit: round.commit });
	const people = await peopleComments(git, state.mainRoot, state.repo, { pr: pr.number, ...issueScope(state, round.number === 1), handled: state.handled ?? [] });
	const subject = { issue: state.issue, material: intakeMaterial(state), indications: state.indications, base: state.base.commit, commit: round.commit, total: all.length };
	const plan = planContextOf(state);
	const scope = run.lenses.includes("completeness") ? [...subject.material, ...completenessContext(approvedExpansions(state), roundsOf(state), round.number), ...completenessComments(people)] : subject.material;
	const calls = models.flatMap(({ lens, model }) => parts.map((part, index) => ({ lens, model, part, index })));
	// Los lentes de workflow se disparan junto con los de OMI y la ronda espera al último. Un lente de workflow nunca tira por un fallo suyo: sin resultado, queda anotado.
	const waiting = Promise.all(run.workflows.map((lens) => runWorkflowLens({ runner: git.runner, onRetry: git.onRetry, signal, root: state.mainRoot, repo: state.repo, lens, flow: state.issue.number, round: round.number, pr: pr.number, sha: round.commit, base: state.base.commit, clock: session.ci })));
	// Si los lentes de OMI cortan la ronda (un corte del flujo), el que espera no queda como un rechazo sin atender.
	waiting.catch(() => {});
	const results = await pooled(calls, LENS_CALLS_AT_ONCE, async ({ lens, model, part, index }) => ({
		lens, index, result: await callLens(ctx, { lens, model, system: lensSystem(lens), user: lensUser({ ...subject, part, index, ...(lens === "completeness" ? { material: scope } : { plan }) }), tools }, signal, session.lens),
	}));
	const flows = await waiting;
	// Sin un solo resultado (de un lente de OMI o de workflow) no hubo revisión: seguir a merge sería mergear algo que ningún lente leyó.
	if (!results.some(({ result }) => result.ok) && !flows.some((result) => result.ok)) {
		session.working(ctx, undefined);
		const why = [...new Set([...results.flatMap(({ result }) => result.ok ? [] : [result.reason]), ...flows.flatMap((result, index) => result.ok ? [] : [`${run.workflows[index]!.id}: ${result.reason}`])])].slice(0, 3).join("; ");
		await session.pause(ctx, `Ningún lente pudo revisar el PR #${pr.number} en la ronda ${round.number}: ${why}. Sin revisión no sigue a merge; /omi-flow la reintenta.`);
		return false;
	}
	// El estado tiene un tope de tamaño: una ronda guarda los más graves de los lentes (lo que pasa del tope, la ronda lo dice) y los primeros comentarios.
	const ranked = numbered([...results.flatMap(({ result }) => result.ok ? result.findings : []), ...flows.flatMap((result) => result.ok ? result.findings : [])]), sent = ranked.slice(0, MAX_VERIFIED), left = ranked.length - sent.length;
	const notes = flows.flatMap((result, index) => result.ok ? result.notes.map((text) => ({ lens: run.workflows[index]!.id, text: text.slice(0, 500) })) : []);
	// Los lentes que dieron resultado, aunque sea con cero hallazgos: el comentario de la ronda cuenta lo que dejó cada uno.
	const reviewed = [...run.lenses.filter((lens) => results.some((item) => item.lens === lens && item.result.ok)), ...run.workflows.filter((_lens, index) => flows[index]!.ok).map((lens) => lens.id)];
	const missing = [
		...(left ? [{ lens: "todos", reason: `${left} ${left === 1 ? "hallazgo" : "hallazgos"} de los lentes, los menos graves, ${left === 1 ? "queda afuera" : "quedan afuera"} de la ronda: pasa el tope de ${MAX_VERIFIED}` }] : []),
		...(unread ? [{ lens: "todos", reason: `${unread} de ${all.length} partes del diff sin revisar: pasa el tope de ${LENS_MAX_PARTS} partes por lente` }] : []),
		...results.flatMap(({ lens, index, result }) => result.ok ? [] : [{ lens, reason: `${all.length > 1 ? `parte ${index + 1} de ${all.length}: ` : ""}${result.reason}`.slice(0, 500) }]),
		...flows.flatMap((result, index) => result.ok ? [] : [{ lens: run.workflows[index]!.id, reason: result.reason.slice(0, 500) }]),
	];
	if (unread) ctx.ui.notify(`Flujo #${state.issue.number} · el diff del PR tiene ${all.length} partes y cada lente revisa hasta ${LENS_MAX_PARTS}: ${unread} quedan sin revisar, y la ronda lo dice.`, "warning");
	const asked = people.slice(0, LOT), checked = await verify(run, round, sent, asked, all, profile, tools), lensFindings = checked.findings;
	const { enter, quiet } = sortByClass(asked, checked.classes);
	// Lo que pasa del lote de `LOT` queda sin marcar y lo lee la próxima lectura: otra ronda (si ésta abre una corrección y quedan) o la comprobación de `merge`. Sin ninguna de las dos, nadie lo lee después (un flujo
	// con `plan` y `pr` pero sin `merge`, o la última ronda): la ronda lo dice, en vez de dejarlo sin tratar sin avisar.
	const leftover = people.length - asked.length, one = leftover === 1;
	const later = (round.number < run.max && (lensFindings.some(opensRound) || enter.length > 0)) || session.config(state).steps.some((step) => step.id === "merge");
	const nobody = leftover > 0 && !later ? [{ lens: "todos", reason: `${leftover} ${one ? "comentario" : "comentarios"} de personas, los más nuevos: una ronda de pr trata hasta ${LOT} y ${one ? "queda" : "quedan"} sin tratar ni marcar: no hay otra ronda ni merge que ${one ? "lo lea" : "los lea"}` }] : [];
	if (nobody.length) ctx.ui.notify(`Flujo #${state.issue.number} · hay ${people.length} comentarios de personas por tratar y una ronda de pr trata hasta ${LOT}: ${leftover} ${one ? "queda" : "quedan"} sin tratar ni marcar (no hay otra ronda ni merge que ${one ? "lo lea" : "los lea"}), y la ronda lo dice.`, "warning");
	await session.save((s) => {
		const open = roundOf(s, round.number), unasked = unaskedOf(s, quiet, checked.classes);
		open.findings = [...lensFindings, ...enter.map((person, index) => asFinding(person, `h${lensFindings.length + index + 1}`))]; open.missing = [...missing, ...nobody].slice(0, 50); open.stage = "found";
		if (notes.length) open.notes = notes.slice(0, 20);
		if (reviewed.length) open.reviewed = reviewed.slice(0, 40);
		// Hasta LOT (50) comentarios en la lectura de una ronda, sin lista previa: nunca pasan del tope de `unasked` del estado.
		if (unasked.length) open.unasked = unasked;
		if (checked.discarded.length) open.discarded = checked.discarded;
		if (checked.unverified) open.unverified = checked.unverified;
		markHandled(s, asked);
	});
	session.working(ctx, undefined);
	return true;
}

/** Publica el comentario de la ronda (si GitHub no lo tiene ya, por su marcador) y decide: corregir o sólo anotar. Con `auto_fix`
 * en false pregunta antes de corregir. */
async function decide(run: Run, round: Round, yes: boolean): Promise<"fix" | "noted" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), pr = state.pr!, git = gitOf(run);
	if (!round.commented) {
		session.working(ctx, `publicando la ronda ${round.number} en el PR #${pr.number}`);
		const marker = ROUND_MARKER(round.number), me = await viewer(git, state.mainRoot), at = { where: `El PR #${pr.number}`, what: `la ronda ${round.number} de pr`, flow: state.issue.number };
		if (!published(await issueComments(git, state.mainRoot, state.repo, pr.number), marker, me, at)) {
			// Sin la cuenta de OMI ni el link que imprime `gh` no hay cómo reconocer lo que se publicó: no se da por comentado. Al retomar, el marcador que ya está pausa en vez de repetirse.
			const target = { kind: "pr", number: pr.number } as const;
			const link = await postComment(git, state.mainRoot, state.repo, target, roundComment(round, run.max), verifyPost(state.mainRoot, state.repo, target, marker, me, at));
			if (me === undefined && postedId(link) === undefined) throw new Error(`Publiqué el comentario de la ronda ${round.number} pero no pude reconocerlo en el PR #${pr.number}: /omi-flow lo vuelve a mirar antes de repetirlo.`);
		}
		await session.save((s) => { roundOf(s, round.number).commented = true; });
		session.working(ctx, undefined);
	}
	const opening = round.findings.filter(opensRound), last = round.number >= run.max;
	if (last || !opening.length) {
		const why = last ? "es la última revisión del PR y sólo anota: lo que se mergea es lo que se revisó" : "no abre ronda";
		await session.save((s) => { const open = roundOf(s, round.number); for (const finding of open.findings) if (finding.comment && !finding.outcome) finding.outcome = { fixed: false, note: why }; open.stage = "pushed"; });
		return "noted";
	}
	if (!run.step.settings.auto_fix && !yes) {
		const told = state.indications.filter((item) => !item.delivered).length;
		const answered = await ask(session, ctx, "pr", `Corrección · issue #${state.issue.number} · ronda ${round.number} de ${run.max}\n${opening.length} ${opening.length === 1 ? "hallazgo abre" : "hallazgos abren"} ronda${told ? ` · ${told === 1 ? "tu indicación le llega" : `tus ${told} indicaciones le llegan`} al Implementador` : ""}\n¿Lo corrijo?`, { note: true }, signal);
		if (answered !== "yes") return "stop";
	}
	await session.save((s) => { roundOf(s, round.number).stage = "fixing"; s.attempts = 0; });
	return "fix";
}

/** El turno pasa al Implementador, con los hallazgos como datos. Al cerrar con omi_flow_done, la extensión vuelve a llamar a `drive`. */
async function correct(run: Run, round: Round, resumed: boolean): Promise<void> {
	const { session, ctx, signal } = run, state = session.current(), asks = canAsk(ctx);
	// Bajo el umbral de confianza el Implementador le pregunta a la persona con omi_ask, si hay pantalla.
	const model = await session.enterImplementer(ctx, asks ? [...IMPLEMENTER_TOOLS, ASK_TOOL] : IMPLEMENTER_TOOLS);
	if (signal.aborted) { await session.leaveImplementer(ctx); signal.throwIfAborted(); }
	ctx.ui.notify(`Flujo #${state.issue.number} · pr · corrección de la ronda ${round.number} · ${model}`, "info");
	const marked = await session.save((s) => { for (const item of s.indications) if (!item.delivered) { item.delivered = true; item.step = "pr"; item.round = round.number; } });
	// Todas las ya entregadas, también al retomar la corrección: el arranque nuevo no depende de que el chat conserve el anterior.
	session.pi.sendMessage({ customType: FLOW_MESSAGE, content: correctionKickoff(marked, roundOf(marked, round.number), session.config(marked), resumed, asks), display: true }, { triggerTurn: true });
}

/** Empuja el commit de la corrección al mismo PR, sin force. Desde acá es el commit revisado: `merge` mergea ese. */
async function push(run: Run, round: Round): Promise<boolean> {
	const { session, ctx } = run, state = session.current(), fix = round.fix, git = gitOf(run);
	if (!fix) throw new Error(`La ronda ${round.number} no tiene un commit de corrección`);
	session.working(ctx, "empujando la corrección", `empujo ${fix.sha.slice(0, 7)} al PR #${state.pr!.number}.`);
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== fix.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de la corrección ${fix.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return false; }
	if (await remoteHead(git, state.worktree, state.branch) !== head) await pushBranch(git, state.worktree, head, state.branch);
	await session.save((s) => { if (s.commit) s.commit.sha = fix.sha; roundOf(s, round.number).stage = "pushed"; });
	session.working(ctx, undefined);
	return true;
}

/** Actualiza el cuerpo del PR con las rondas y responde cada comentario de una persona con lo que se hizo. Si está en una línea del
 * diff y se corrigió, además cierra su hilo: uno que no se cambia queda abierto, así se ve. Un comentario general no se puede
 * cerrar: va una respuesta en el PR (o en el issue). */
export async function answer(run: Run, round: Round): Promise<void> {
	const { session, ctx } = run, state = session.current(), pr = state.pr!.number, git = gitOf(run), { mainRoot: root, repo } = state;
	const lists = new Map<string, Promise<RemoteComment[]>>(), me = await viewer(git, root);
	const listed = (key: string, load: () => Promise<RemoteComment[]>) => { if (!lists.has(key)) lists.set(key, load()); return lists.get(key)!; };
	const mark = (id: string, flag: "replied" | "resolved") => session.save((s) => { const finding = roundOf(s, round.number).findings.find((item) => item.id === id); if (finding) finding[flag] = true; });
	session.working(ctx, "publicando lo que se hizo en el PR", `actualizo el cuerpo del PR #${pr} y respondo los comentarios.`);
	await editBody(git, root, repo, pr, pullRequestBody(state));
	for (const finding of roundOf(session.current(), round.number).findings) {
		const comment = finding.comment;
		if (!comment) continue;
		const thread = comment.thread ?? comment.id, marker = REPLY_MARKER(comment.key);
		if (!finding.replied) {
			// Una edición del pedido se responde en el issue, como un comentario suyo.
			const onIssue = comment.kind === "issue" || comment.kind === "edit";
			const body = replyBody(finding, roundOf(session.current(), round.number).fix?.sha), target = onIssue ? state.issue.number : pr;
			const at = { where: onIssue ? `El issue #${target}` : `El PR #${pr}`, what: `su respuesta al comentario ${comment.key}`, flow: state.issue.number };
			const already = published(await (comment.kind === "line" ? listed("line", () => lineComments(git, root, repo, pr)) : listed(`issue:${target}`, () => issueComments(git, root, repo, target))), marker, me, at);
			try {
				if (!already && comment.kind === "line") {
					const verify = verifyComment(async (g) => (await lineComments(g, root, repo, pr)).filter((c) => c.thread === thread), marker, me, at, () => "");
					await replyInThread(git, root, repo, pr, thread, body, verify);
				} else if (!already) {
					const where = { kind: onIssue ? "issue" : "pr", number: target } as const;
					await postComment(git, root, repo, where, body, verifyPost(root, repo, where, marker, me, at));
				}
			} catch (error) {
				// Un comentario borrado o una conversación bloqueada: no hay a quién responder, y reintentar trabaría el flujo acá.
				if (!unreachable(error)) throw error;
				ctx.ui.notify(`Flujo #${state.issue.number} · no pude responder el comentario de @${comment.author} (${comment.key}): ${error instanceof Error ? error.message : "error"}. Sigo sin esa respuesta.`, "warning");
			}
			await mark(finding.id, "replied");
		}
		if (comment.kind === "line" && finding.outcome?.fixed && !finding.resolved) { await resolveThread(git, root, repo, pr, thread); await mark(finding.id, "resolved"); }
	}
	session.working(ctx, undefined);
}

/** La ronda terminó. Sin corrección no hay otro commit que revisar y `pr` termina; con una, sigue la ronda siguiente. */
async function close(run: Run, round: Round): Promise<boolean> {
	const ends = !round.fix;
	await run.session.save((s) => { roundOf(s, round.number).stage = "done"; if (ends) moveOn(s, run.session.config(s)); });
	return ends;
}

