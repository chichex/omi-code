// Host del lifecycle post-PR: comandos humanos /omi-work adopt | review | fix | land | ship sobre el mismo trabajo.
// Cada efecto remoto pasa por una decisión (ask pregunta; auto avisa) y por las funciones de src/harness.
// El modelo no tiene tools para esto: ni bash ni omi_workflow pueden reservar, mergear, despachar ni desplegar.
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { issueRepository, type WorkflowV2 } from "../harness/model.ts";
import { recipeApprovalHash } from "../harness/state.ts";
import { inspectCheckout } from "../harness/git.ts";
import { evaluateLifecycle, lifecycleDiff, readLifecycle, type LifecycleEvaluation } from "../harness/lifecycle-kb.ts";
import { lifecycleTrustDir, readLifecycleTrust, type LifecycleKey } from "../harness/lifecycle-trust.ts";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { PullSchema, githubChecked } from "../harness/lifecycle-github-schema.ts";
import { readGitHubReview } from "../harness/lifecycle-github-review.ts";
import { readGitHubLand, readGitHubLandProgress } from "../harness/lifecycle-github-land.ts";
import { awaitLandFacts, landWaitExpired, LandPrChanged, LandUnreadable, LAND_WAIT_POLICY, type LandWaitPolicy } from "../harness/land-wait.ts";
import { prBaseSha } from "../harness/pr-base.ts";
import { PrChangedOutside, pullChange } from "../harness/pr-changed.ts";
import type { LandFacts } from "../harness/land-schema.ts";
import { adoptPostPrWorkflow } from "../harness/lifecycle-corrections.ts";
import { applyLifecyclePin, type EnabledLifecycle, type LifecycleDecision, type LifecycleIntent } from "../harness/lifecycle-state.ts";
import type { LifecyclePin, OperationKind } from "../harness/lifecycle-state-schema.ts";
import { currentLifecyclePin } from "../harness/lifecycle-budget.ts";
import { subjectIdentity } from "../harness/lifecycle-invariants.ts";
import { performLifecycleOperation, type LifecycleActivityControls } from "../harness/lifecycle-operations.ts";
import { recordLifecycleReview, type ReviewFacts } from "../harness/lifecycle-review-facts.ts";
import { reviewLocalChange } from "../harness/lifecycle-local-review.ts";
import { landReadiness, prepareLand, landPullRequest, acceptObservedMerge, landAuthorityHash, landWaitVerdict } from "../harness/lifecycle-land.ts";
import { markDraftReady } from "../harness/draft-ready.ts";
import { operationRetries } from "../harness/process-rules.ts";
import { lifecycleBlocks } from "../harness/lifecycle-progress.ts";
import { heldOnClosedHead, SAME_HEAD_HELD } from "../harness/correction-round.ts";
import { stackUnsupportedText } from "../harness/continuity-pause-text.ts";
import type { GhaShipDeps } from "../harness/ship-context.ts";
import type { GhaRecoveryDeps } from "../harness/gha-recovery.ts";
import type { ToolRuntime } from "../tools/types.ts";
import { createLocalReviewCall, localReviewer, type LocalReviewer } from "./development-local-review.ts";
import { HARNESS_KB_URL } from "./defaults.ts";
import type { DevelopmentSession } from "./development-session.ts";
import type { ChainConsent } from "./development-lifecycle-chain.ts";
import { confirmationMessage, landCheck, plain } from "./confirmation-text.ts";
import { settleAbandonedActivities } from "./development-lifecycle-settle.ts";
import { reconcileLandOrReady } from "./development-lifecycle-land-reconcile.ts";
import { assertReviewMaterialReady, ghaReviewOutcome, reconcileGhaReview } from "./development-lifecycle-review-gha.ts";
import type { GhaReviewPorts } from "../harness/lifecycle-gha-review.ts";
import type { GhaReviewRequest } from "../harness/gha-review-contract.ts";
import { LAND_NOTE_RETRY, noteReviewInPr, REVIEW_NOTE_RETRY } from "./development-review-comment.ts";
import { LAND_REFUTED_RETRY, noteRefutedFindings } from "./development-refuted-note.ts";

/** Puertos de prueba. Sin ellos se usan los transportes acotados de src/harness. */
export interface LifecyclePorts {
	monotonic?: () => number;
	/** Esperas entre lecturas del PR tras un push (ms). Sin ellas, las de `PUSH_READ_DELAYS`. */
	pushReadDelays?: readonly number[];
	ghaShip?: (state: WorkflowV2, operationId: string) => GhaShipDeps;
	/** Puertos del rollback GHA de un destino (#115). Sin ellos, los reales: workflow de rollback, runs y recibo por GitHub. */
	ghaRollback?: (state: WorkflowV2, operationId: string) => GhaRecoveryDeps;
	/** Request y puertos de la Review GHA (sin red). Sin ellos, los reales: resolución del workflow y GETs de GitHub. */
	ghaReview?: (state: WorkflowV2, operationId: string) => { request: GhaReviewRequest; ports: GhaReviewPorts } | undefined;
	omi?: (ctx: ExtensionContext) => { runtime: ToolRuntime; fetch?: typeof fetch };
	/** Espera de Land a que GitHub termine los checks y calcule la mergeability. Sin ella, `LAND_WAIT_POLICY` (20 s, 30 min). */
	landWait?: LandWaitPolicy;
}
export const LIFECYCLE_COMMANDS = ["adopt", "review", "fix", "land", "ship"] as const;
/** Un no de la persona: se informa, no es un error ni deja efectos. */
export class LifecycleDeclined extends Error {}
/** Land no está listo: falló una precondición antes del merge, sin efecto que reconciliar. `reason` es la pausa de la continuidad. */
export class LandNotReady extends Error {
	readonly reason: "land-not-ready" | "land-risk-exceeded";
	constructor(message: string, reason: LandNotReady["reason"]) { super(message); this.reason = reason; }
}

export function lifecycleRepo(state: WorkflowV2): string { return issueRepository(state.source.url, state.source.number).toLowerCase(); }
export function githubClient(session: DevelopmentSession, state: WorkflowV2): GitHubReadClient {
	return new GitHubReadClient({ repo: lifecycleRepo(state), cwd: state.checkout.root, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
}
export async function readPull(client: GitHubReadClient, number: number, signal: AbortSignal) {
	return githubChecked(PullSchema, await client.json(`repos/${client.repo}/pulls/${number}`, signal));
}
export function enabledWork(session: DevelopmentSession, ctx: ExtensionContext): { state: WorkflowV2; s: EnabledLifecycle } {
	const state = session.current(ctx);
	if (state.version !== 2 || state.lifecycle.status !== "enabled") throw new Error("El lifecycle no está habilitado en este trabajo. Con el PR draft abierto, /omi-work adopt.");
	if (session.offline) throw new Error("El lifecycle necesita leer GitHub; quitá --offline o PI_OFFLINE.");
	return { state, s: state.lifecycle };
}
export function currentSubject(s: EnabledLifecycle) {
	const subject = s.subjects.find(x => x.id === s.currentSubject); if (!subject) throw new Error("Falta el sujeto adoptado del PR"); return subject;
}
/** Si el PR ya cambió fuera de OMI (otro HEAD, otra base), lo dice antes de reservar: ni Review ni el paso a listo lo arreglan. */
function assertSamePull(s: EnabledLifecycle, subject: ReturnType<typeof currentSubject>, pull: Parameters<typeof pullChange>[0]): void {
	const changed = pullChange(pull, { repo: subject.repo, number: subject.number, headSha: subject.headSha, baseSha: prBaseSha(s, subject), branch: subject.branch, base: subject.base });
	if (changed) throw new PrChangedOutside(subject.number, changed);
}
// En la TUI, lo que falta configurar o aceptar se resuelve con /omi-foundations.
const UNREADY: Record<Exclude<LifecycleEvaluation["status"], "accepted">, string> = {
	missing: "sin configurar para {repo}: configuralo con /omi-foundations",
	pending: "con cambios sin aceptar para {repo}: aceptalo con /omi-foundations",
	unavailable: "no disponible para {repo}: revisá el login de la KB en /mcp o la red",
	invalid: "inválido para {repo}: revisá el bloque lifecycle de las perillas en la KB",
};
/** La configuración aceptada vigente (KB + aceptación local). Pendiente, ausente o caída nunca inicia efectos. */
export async function acceptedPin(session: DevelopmentSession, state: WorkflowV2): Promise<LifecyclePin> {
	const repo = lifecycleRepo(state);
	const key: LifecycleKey = { kbUrl: session.kb?.url ?? HARNESS_KB_URL, product: repo.split("/")[1] ?? "", repo };
	const reading = await readLifecycle(session.kb, key, state.checkout.root, session.lifecycle.signal);
	const evaluation = evaluateLifecycle(reading, await readLifecycleTrust(lifecycleTrustDir(session.io.homeDir), key));
	if (!evaluation.canStartEffects || !evaluation.observationPin) {
		const status = evaluation.status === "accepted" ? "invalid" : evaluation.status;
		throw new Error(`Lifecycle ${UNREADY[status].replace("{repo}", repo)}. No se inició ningún efecto.`);
	}
	return { key, accepted: evaluation.observationPin };
}
/** Fija la revisión aceptada vigente antes de un efecto; cambiar de KB/repo no se acepta. */
export async function freshPin(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	await settleAbandonedActivities(session, ctx);
	const validate = session.continuationGuard(ctx);
	const { state, s } = enabledWork(session, ctx); const pin = await acceptedPin(session, state);
	validate();
	if (pin.accepted.blockHash === s.pinHash) return;
	await session.update(ctx, saved => { validate(); return { ...saved, lifecycle: applyLifecyclePin(saved.lifecycle, pin) }; });
	ctx.ui.notify("Lifecycle: se fijó la revisión aceptada vigente de la configuración.", "info");
}
/** Retry sólo de un efecto confirmado como fallido; pendiente o incierto lo rechaza la reserva (reconciliar). */
function retryOf(s: EnabledLifecycle, kind: OperationKind, targetId: string | null): string | null {
	const subject = currentSubject(s), key = JSON.stringify(kind === "land" ? [kind, subject.repo, subject.number] : [kind, subjectIdentity(subject), targetId]);
	const previous = s.operations.findLast(o => { const sub = s.subjects.find(x => x.id === o.subjectId); return !!sub && JSON.stringify(o.kind === "land" ? [o.kind, sub.repo, sub.number] : [o.kind, subjectIdentity(sub), o.targetId]) === key; });
	return previous?.status === "confirmed" && previous.receipt.outcome === "failed" ? previous.id : null;
}
export function newIntent(s: EnabledLifecycle, kind: OperationKind, targetId: string | null = null): LifecycleIntent {
	const id = randomUUID(); return { id: `${kind}:${id}`, key: `${kind}:${id}`, kind, subjectId: currentSubject(s).id, targetId, correlationId: id, retryOf: retryOf(s, kind, targetId) };
}
/** El merge es de la persona si Land no es auto o si es el retry de un merge fallido: nunca se reusa ni se automatiza la decisión vieja. */
export const landIsHuman = (auto: boolean, retryOf: string | null): boolean => !auto || retryOf !== null;
/** `chain`: el sí de continuidad ask pendiente de la etapa. Lo resuelve este diálogo si pregunta; si no, se pregunta aparte. */
export interface DecideOptions { mode: "ask" | "auto" | undefined; human?: boolean; effectHash?: string; activity?: LifecycleActivityControls; chain?: ChainConsent | undefined }
/** ask (o un efecto que siempre es humano) pregunta; auto sólo avisa. Esperar a la persona no gasta tiempo activo. */
export async function decide(session: DevelopmentSession, ctx: ExtensionContext, intent: LifecycleIntent, s: EnabledLifecycle, title: string, description: string, options: DecideOptions): Promise<LifecycleDecision> {
	const human = options.human === true || options.mode !== "auto", chain = options.chain;
	if (human || chain?.pending) {
		await options.activity?.setMode("human-wait");
		let approved = true;
		try {
			if (human) approved = chain ? await chain.confirmEffect(title, description) : await session.confirm(ctx, title, description);
			// El efecto no pregunta: la continuidad pendiente se pide sola y no se vuelve permiso del efecto.
			else await chain?.ensure();
		} finally { await options.activity?.setMode("active"); }
		if (!approved) throw new LifecycleDeclined(`${title}: no. No se ejecutó nada.`);
	}
	if (!human) ctx.ui.notify(`Lifecycle · ${intent.kind} auto: ${title}, sin preguntar.`, "info");
	return { id: `decision:${randomUUID()}`, kind: intent.kind, subjectId: intent.subjectId, targetId: intent.targetId, configHash: s.pinHash, source: human ? "person" : "policy", ...(options.effectHash ? { effectHash: options.effectHash } : {}), at: session.now() };
}
/** Actividad → decisión → reserva → una invocación → recibo, por el coordinador raíz. El estado vuelve siempre a la sesión. */
export async function operate(session: DevelopmentSession, ctx: ExtensionContext, intent: LifecycleIntent,
	authorize: (activity: LifecycleActivityControls) => Promise<LifecycleDecision>, execute: (reserved: WorkflowV2) => Promise<unknown>): Promise<void> {
	const state = session.current(ctx), validate = session.continuationGuard(ctx);
	try {
		validate();
		await performLifecycleOperation({ checkout: state.checkout, issue: state.source.number, owner: session.owner, now: session.now, monotonic: session.lifecyclePorts.monotonic ?? (() => performance.now()), signal: AbortSignal.any([session.lifecycle.signal, ...(ctx.signal ? [ctx.signal] : [])]),
			authorize: async (_state, _intent, activity) => { validate(); const decision = await authorize(activity); validate(); return decision; }, execute: (reserved) => { validate(); return execute(reserved); } }, intent);
	} finally { await session.reload(ctx); }
}
export const receipt = (intent: LifecycleIntent, externalId: string, at: string, outcome: "succeeded" | "failed" = "succeeded") =>
	({ operationId: intent.id, correlationId: intent.correlationId, subjectId: intent.subjectId, targetId: intent.targetId, externalId: externalId.slice(0, 256), outcome, verifiedSubjectId: intent.subjectId, at });

/** Qué sigue al habilitar a mano: con continuity.review auto o ask, la cadena sigue con Review después del sí. */
function afterManualAdopt(review: "auto" | "ask" | "manual" | undefined): string {
	if (review === "auto") return "Al habilitar, la continuidad sigue sola con Review (continuity.review: auto). ";
	if (review === "ask") return "Al habilitar, la continuidad pregunta antes de seguir con Review (continuity.review: ask). ";
	return "Habilitar no ejecuta nada ahora. ";
}
/** `consent`: entrada ask. Su único sí es el de la adopción, con lo que se fija, y va antes de leer GitHub. */
export async function adoptLifecycle(session: DevelopmentSession, ctx: ExtensionContext, publication?: { head: string; number: number; revision: number; pinHash: string }, consent?: ChainConsent): Promise<boolean> {
	const state = session.current(ctx); const signal = session.lifecycle.signal;
	const origin = session.observationOrigin();
	if (state.version !== 2) throw new Error("Estado del harness sin migrar; retomalo con /omi-work resume.");
	if (state.lifecycle.status === "enabled") { ctx.ui.notify(session.status(), "info"); return false; }
	if (state.phase !== "done" || state.publication.status !== "opened" || state.pullRequest?.ownership !== "unadopted") throw new Error("Adoptar requiere el PR draft que abrió este trabajo (etapa «PR draft abierto»).");
	if (state.publication.stack) throw new Error(stackUnsupportedText(state.publication.stack.length));
	if (session.offline) throw new Error("Adoptar necesita leer el PR en GitHub; quitá --offline.");
	const pin = await acceptedPin(session, state), client = githubClient(session, state), pr = state.pullRequest;
	if (publication && publication.pinHash !== pin.accepted.blockHash) throw new Error("La configuración de entrada cambió; hay que revisar su continuidad antes de adoptar.");
	// PR, rama, base y HEAD del trabajo: la lectura de GitHub de abajo exige los mismos antes de adoptar.
	const title = `Habilitar Review, Land y Ship en el PR #${pr.number}`;
	const description = [`PR #${pr.number} · ${state.checkout.branch} → ${pr.base} · HEAD ${pr.head.slice(0, 12)}`, "", "Configuración aceptada:", lifecycleDiff(undefined, pin.accepted.block, pin.key), "",
		`${consent ? "" : afterManualAdopt(pin.accepted.block.continuity?.review)}Review, correcciones, push, merge y Ship piden su propio permiso según esta configuración (ask pregunta antes).`].join("\n");
	if (consent?.pending) {
		if (!(await consent.confirmEffect(title, description))) throw new LifecycleDeclined(`${title}: no. No se habilitó nada.`);
		// El sí vale para la configuración mostrada: si cambió mientras esperaba, no se adopta con otra.
		if ((await acceptedPin(session, state)).accepted.blockHash !== pin.accepted.blockHash) throw new Error("La configuración de entrada cambió mientras esperaba el sí; no se adopta.");
		await session.assertUnchanged(state, ctx);
	}
	const pull = await readPull(client, pr.number, signal), snapshot = await inspectCheckout(state.checkout, session.runner, signal);
	if (pull.state !== "open" || pull.merged || pull.number !== pr.number || pull.head.sha !== pr.head || pull.head.ref !== state.checkout.branch || pull.base.ref !== pr.base || pull.base.repo.full_name.toLowerCase() !== client.repo || pull.head.repo?.full_name.toLowerCase() !== client.repo)
		throw new Error(`El PR #${pr.number} cambió (HEAD, rama, base o estado) desde que se abrió; no se adopta.`);
	if (!snapshot.clean || snapshot.head !== pull.head.sha) throw new Error("El checkout no está limpio o no coincide con el HEAD del PR; no se adopta.");
	signal.throwIfAborted(); ctx.signal?.throwIfAborted();
	if (session.observationOrigin()?.epoch !== origin?.epoch) throw new Error("La sesión cambió mientras se comprobaba el draft; no se adopta.");
	const subject = { id: `pr:${pr.number}:${pull.head.sha}`, repo: client.repo, number: pr.number, branch: pull.head.ref, base: pull.base.ref, headSha: pull.head.sha, baseSha: pull.base.sha, contentHash: snapshot.fingerprint, mergedSha: null };
	if (!publication && !(await session.confirm(ctx, title, description))) { ctx.ui.notify("No se habilitó nada.", "info"); return false; }
	await session.update(ctx, saved => adoptPostPrWorkflow(saved, pin, subject, { id: `adopt:${randomUUID()}`, source: publication ? "publication" : "person", at: session.now() }, publication));
	ctx.ui.notify(`${session.status()}\nSeguí con /omi-work review.`, "info");
	return true;
}

async function reviewFacts(session: DevelopmentSession, ctx: ExtensionContext, reserved: WorkflowV2, intent: Pick<LifecycleIntent, "id">, reviewer?: LocalReviewer): Promise<{ externalId: string; facts: Omit<ReviewFacts, "operationId" | "at"> }> {
	const s = reserved.lifecycle; if (s.status !== "enabled") throw new Error("lifecycle deshabilitado");
	const config = currentLifecyclePin(s).accepted.block, provider = config.review.provider, subject = currentSubject(s), signal = session.lifecycle.signal, client = githubClient(session, reserved);
	const store = { checkout: reserved.checkout, issue: reserved.source.number, operationId: intent.id };
	if (provider.kind === "github") {
		// La base que GitHub informa del PR: la del sujeto, o la que fijó el push de OMI si main había avanzado.
		const observed = await readGitHubReview(client, { repo: subject.repo, number: subject.number, headSha: subject.headSha, baseSha: prBaseSha(s, subject), branch: subject.branch, base: subject.base, contentHash: subject.contentHash }, provider.reviewers, config.land.requiredChecks, signal);
		if (!observed.complete) throw observed.changed ? new PrChangedOutside(subject.number, observed.changed) : new Error(observed.problems.join("; ") || "Review GitHub incompleta");
		return { externalId: `github:${subject.number}:${subject.headSha}`, facts: { provider: "github",
			findings: observed.findings.map(f => ({ externalId: f.externalId, text: f.body, severity: "unknown", resolved: f.resolved === true, outdated: f.outdated })),
			checks: observed.checks.map(c => ({ context: c.context, appId: c.appId, state: c.state, externalId: `${c.source}:${c.id}` })),
			approval: observed.approval === "unknown" ? null : { reviewer: provider.reviewers.join(","), state: observed.approval, externalId: `github:${subject.number}:${subject.headSha}` } } };
	}
	if (provider.kind === "local") {
		if (!reviewer) throw new Error("Review local: falta el modelo validado para este intento");
		const { model, thinking, maxTokens } = reviewer;
		const result = await reviewLocalChange(reserved, intent.id, { model: { provider: model.provider, id: model.id, contextWindow: model.contextWindow }, maxTokens, timeoutSeconds: config.review.timeoutSeconds, signal, now: () => performance.now(), beforeReview: async () => {},
			snapshot: async (abort) => { const snap = await inspectCheckout(reserved.checkout, session.runner, abort); return { repo: subject.repo, pr: subject.number, headSha: snap.head, baseSha: subject.baseSha, contentHash: snap.fingerprint, clean: snap.clean }; },
			call: createLocalReviewCall(ctx.modelRegistry, model, thinking), workflowStore: store });
		if (result.status === "unknown" || !result.receipt) throw new Error(result.reason);
		const local = result.receipt;
		return { externalId: `local:${local.materialHash}`, facts: { provider: "local", checks: [], findings: local.findings.map(f => ({ externalId: f.id, text: f.message, severity: f.severity, resolved: false, outdated: false })),
			approval: { reviewer: `${model.provider}/${model.id}`, state: local.verdict === "pass" ? "approved" : "changes-requested", externalId: `local:${intent.id}` } } };
	}
	throw new Error("Review GHA: sus hechos salen de ghaReviewOutcome");
}
export interface ObservedLifecycleReview { operationId: string; subjectId: string }
export async function reviewLifecycle(session: DevelopmentSession, ctx: ExtensionContext, chain?: ChainConsent): Promise<ObservedLifecycleReview> {
	await freshPin(session, ctx);
	const { s } = enabledWork(session, ctx); const config = currentLifecyclePin(s).accepted.block, subject = currentSubject(s), provider = config.review.provider;
	if (s.stage !== "review") throw new Error(`Review corre en la etapa Review; ahora: ${s.stage}.`);
	// GitHub sólo se lee: con una Review ya confirmada de este HEAD, releer comentarios y checks no es otro efecto.
	const done = s.operations.findLast(o => o.kind === "review" && o.subjectId === subject.id && o.status === "confirmed" && o.receipt.outcome === "succeeded");
	if (provider.kind === "github" && done && done.status === "confirmed") {
		await chain?.ensure(); // Releer no pregunta: si la cadena llegó con ask pendiente, se pide antes de avanzar.
		const { state } = enabledWork(session, ctx);
		const { facts } = await reviewFacts(session, ctx, state, done);
		await session.update(ctx, saved => ({ ...saved, lifecycle: recordLifecycleReview(saved.lifecycle, { ...facts, operationId: done.id, at: session.now() }) }));
		ctx.ui.notify(`Relectura de GitHub del mismo HEAD: sin otro intento.\n${session.status()}`, "info"); return { operationId: done.id, subjectId: subject.id };
	}
	// Una Review previa sin cerrar (incierta o pendiente), del proveedor que sea, no se rechaza ni se repite: se lee su estado y se cierra.
	const unsettled = s.operations.findLast(o => o.kind === "review" && o.subjectId === subject.id && o.status !== "confirmed");
	if (unsettled) {
		await chain?.ensure(); // Releer no pregunta: si la cadena llegó con ask pendiente, se pide antes de avanzar.
		const { state } = enabledWork(session, ctx);
		ctx.ui.notify(`Hay una Review sin cerrar (${unsettled.id}): se lee su estado para cerrarla, sin despachar otra.`, "info");
		const closed = await reconcileGhaReview(session, ctx, state, unsettled, githubClient(session, state));
		ctx.ui.notify(`Review reconciliada leyendo su estado.\n${session.status()}`, "info"); return closed;
	}
	// Antes de reservar y gastar un intento: sin poder leer el PR no hay evidencia, y lo decide la Review misma.
	const pull = await readPull(githubClient(session, enabledWork(session, ctx).state), subject.number, session.lifecycle.signal).catch(() => undefined);
	if (pull) assertSamePull(s, subject, pull);
	if (provider.kind === "gha") await assertReviewMaterialReady(session, enabledWork(session, ctx).state, subject);
	const reviewer = provider.kind === "local" ? localReviewer(session, ctx) : undefined, model = reviewer?.model;
	if (reviewer) await assertReviewMaterialReady(session, enabledWork(session, ctx).state, subject, { contextWindow: reviewer.model.contextWindow, maxTokens: reviewer.maxTokens });
	const intent = newIntent(s, "review"); let observed: Omit<ReviewFacts, "operationId" | "at"> | undefined; let failure: string | undefined;
	const dispatch = provider.kind === "gha";
	await operate(session, ctx, intent,
		activity => decide(session, ctx, intent, s, `Review del PR #${subject.number}`, `${provider.kind === "github" ? `Lee reviews, comentarios y checks de GitHub (${provider.reviewers.join(", ")})` : provider.kind === "local" ? `Revisor aislado con ${model?.provider}/${model?.id} sobre el diff fijo` : `Dispara ${provider.workflow}@${provider.ref} (workflow_dispatch) y espera su recibo`} para HEAD ${subject.headSha.slice(0, 12)}. Consume 1 intento del presupuesto.`,
			{ mode: config.review.mode, activity, chain }),
		async reserved => {
			if (provider.kind === "gha") {
				const out = await ghaReviewOutcome(session, reserved, intent.id, githubClient(session, reserved), "dispatch");
				if (out.kind === "failed") { failure = out.reason; return receipt(intent, out.externalId, session.now(), "failed"); }
				observed = out.facts; return receipt(intent, out.externalId, session.now());
			}
			const result = await reviewFacts(session, ctx, reserved, intent, reviewer); observed = result.facts; return receipt(intent, result.externalId, session.now());
		});
	if (failure) throw new Error(`La Review ${intent.id} quedó cerrada como fallida: ${failure}. Repetí /omi-work review.`);
	if (!observed) throw new Error("Review sin hechos observados");
	const facts = observed;
	const next = await session.update(ctx, saved => ({ ...saved, lifecycle: recordLifecycleReview(saved.lifecycle, { ...facts, operationId: intent.id, at: session.now() }) }));
	// GHA o local: la Review queda legible en el PR, con lo que abre ronda y lo anotado. Con GitHub no hace nada.
	await noteReviewInPr(session, ctx, { operationId: intent.id, retry: REVIEW_NOTE_RETRY });
	const blocks = lifecycleBlocks(next);
	ctx.ui.notify(`${session.status()}\n${blocks.length ? "Con hallazgos pendientes: /omi-work fix." : "Sin hallazgos pendientes: /omi-work land cuando checks y reviews estén listos."}`, blocks.length ? "warning" : "info");
	return { operationId: intent.id, subjectId: subject.id };
}

/** Tras el push corren a la vez la Review y el CI requerido: Land suele llegar antes de que GitHub termine (#119, #122).
 * Mientras la lectura sea «pendiente», espera y relee, con plazo. Va fuera de operate(): mirar GitHub no reserva nada ni
 * gasta el presupuesto del lifecycle. Al vencer el plazo, la misma pausa «Land no listo» con lo que faltó. */
async function waitForLand(session: DevelopmentSession, ctx: ExtensionContext, client: GitHubReadClient, state: WorkflowV2, number: number): Promise<LandFacts> {
	const policy = session.lifecyclePorts.landWait ?? LAND_WAIT_POLICY, guard = session.continuationGuard(ctx);
	const signal = AbortSignal.any([session.lifecycle.signal, ...(ctx.signal ? [ctx.signal] : [])]), runner = session.githubRunner ? { runner: session.githubRunner } : {};
	let shown = "";
	try {
		const outcome = await awaitLandFacts(policy, { signal, guard,
			readFull: () => readGitHubLand(client, state, { signal, ...runner }),
			readLight: facts => readGitHubLandProgress(client, facts, signal),
			classify: (facts, blockedGrace) => landWaitVerdict(state, facts, { blockedGrace }),
			// Espera a GitHub, no a la persona. Ej.: «Land espera a GitHub: `cierre` en curso (3 min de 30)».
			progress: text => { if (text !== shown) { shown = text; session.emit(text, true); } } });
		if (outcome.expired) throw new LandNotReady(`Land no está listo: ${landWaitExpired(outcome, policy)}`, "land-not-ready");
		return outcome.facts;
	} catch (error) {
		// Land sólo leyó: no hay efecto incierto. La misma pausa «Land no listo», con la causa, y volver a correr land alcanza.
		if (error instanceof LandUnreadable) throw new LandNotReady(`Land no está listo: ${error.message}`, "land-not-ready");
		// El PR cambió fuera de OMI: volver a correr land no lo arregla. La salida es mergear en GitHub o salir.
		if (error instanceof LandPrChanged) throw new PrChangedOutside(number, error.message);
		throw error;
	} finally { if (shown) session.emit(); }
}
export async function landLifecycle(session: DevelopmentSession, ctx: ExtensionContext, chain?: ChainConsent): Promise<boolean> {
	await freshPin(session, ctx);
	let { state, s } = enabledWork(session, ctx); const config = currentLifecyclePin(s).accepted.block, signal = session.lifecycle.signal, client = githubClient(session, state);
	if (!["review", "ready", "land"].includes(s.stage)) throw new Error(s.merges?.length ? "El merge ya se observó: seguí con /omi-work ship." : `Land no corresponde en la etapa ${s.stage}.`);
	const subject = currentSubject(s);
	const pull = await readPull(client, subject.number, signal);
	// Un Land o un Ready sin cerrar se cierra leyendo este PR: jamás se repite el efecto ni se reusa su decisión.
	const unsettled = s.operations.findLast(o => (o.kind === "land" || o.kind === "ready") && o.subjectId === subject.id && o.status !== "confirmed");
	if (unsettled) {
		await chain?.ensure(); // Releer no pregunta: si la cadena llegó con ask pendiente, se pide antes de avanzar.
		if (await reconcileLandOrReady(session, ctx, unsettled, pull) === "merged") return true;
		({ state, s } = enabledWork(session, ctx));
	}
	if (pull.merged) {
		await chain?.ensure(); // Registrar un merge externo no pregunta, pero la cadena no pasa de Land sin el sí de continuidad.
		await session.update(ctx, saved => acceptObservedMerge(saved, pull, { source: "external", at: session.now() }));
		ctx.ui.notify(`Merge externo observado: Land hecho, la entrega todavía no está verificada. /omi-work ship.\n${session.status()}`, "info"); return true;
	}
	// El PR cambió fuera de OMI: se corta antes de abrir el paso a listo, que se cerraba como fallido en cada land.
	assertSamePull(s, subject, pull);
	// Si el comentario de la Review o la nota de lo refutado no llegaron al PR (GitHub falló, o la sesión se cortó), se
	// reintentan antes del merge: lo anotado tiene que verse en el PR. El marcador evita duplicarlos y un fallo no frena Land.
	// Van antes de esperar el CI: nunca se meten entre la última lectura de GitHub (waitForLand) y el merge.
	await noteReviewInPr(session, ctx, { retry: LAND_NOTE_RETRY });
	await noteRefutedFindings(session, ctx, { retry: LAND_REFUTED_RETRY });
	const blocks = lifecycleBlocks(state);
	if (blocks.length) throw new Error(heldOnClosedHead(s) ? `Land bloqueado: ${blocks.join("; ")}. ${SAME_HEAD_HELD}` : `Land bloqueado por hallazgos u operaciones pendientes: ${blocks.join("; ")}. Usá /omi-work fix o /omi-work review.`);
	if (pull.draft) {
		const intent = newIntent(s, "ready");
		await operate(session, ctx, intent, activity => decide(session, ctx, intent, s, `Marcar el PR #${subject.number} listo para review`, "Sale de draft. No mergea ni autoriza el merge.", { mode: config.land.mode, activity, chain }),
			async reserved => {
				const result = await markDraftReady(reserved, intent.id, { ...(session.githubRunner ? { runner: session.githubRunner } : {}), signal, beforeReady: async () => {}, readPull: abort => client.json(`repos/${client.repo}/pulls/${subject.number}`, abort), workflowStore: { checkout: reserved.checkout, issue: reserved.source.number, operationId: intent.id } });
				if (result.status !== "ready") throw new Error(result.reason);
				return receipt(intent, `ready:${subject.number}:${subject.headSha}`, session.now());
			});
		({ state, s } = enabledWork(session, ctx));
	}
	const facts = await waitForLand(session, ctx, client, state, subject.number);
	// Firmado con la política vigente, como Fix: sin firma, land.mode auto nunca mergeaba solo (#115).
	const risk = { risk: state.recipe?.classification.risk ?? "unknown", source: state.approval?.by === "foundations" ? "policy" as const : "person" as const, scopeHash: recipeApprovalHash(state), authorityHash: landAuthorityHash(state) };
	const readiness = landReadiness(state, facts, risk);
	if (!readiness.ready) throw new LandNotReady(`Land no está listo: ${readiness.reasons.join("; ")}`, readiness.riskExceeded ? "land-risk-exceeded" : "land-not-ready");
	await session.update(ctx, saved => prepareLand(saved, facts, risk, session.now()));
	({ state, s } = enabledWork(session, ctx));
	const intent = newIntent(s, "land"); let merged: unknown;
	// Con reintentos de operaciones (#115: Intentos, o Acción incierta = repetir), repetir un merge que GitHub rechazó no pide otro sí; sin ellos, como siempre.
	const retries = operationRetries(await session.foundations.rules(ctx, state), config.corrections.maxRounds);
	// Como toda confirmación (design/README.md «Confirmaciones»): el efecto con la base y el destino primero; después la identidad
	// exacta (el SHA entero es el que se mergea), los checks (los que fallaron primero) y las reviews; las advertencias de la
	// readiness, al final y con su marca, para que ninguna preceda a lo que se mergea. El título sigue siendo «Mergear el PR #N».
	// Rama, base y logins vienen de GitHub: se muestran como texto plano, en una línea.
	const base = plain(subject.base);
	const description = confirmationMessage({
		effect: `Integra el PR #${subject.number} en ${base} con ${config.land.method}. No lo entrega: Ship se verifica después.`, destination: `${client.repo} · rama \`${base}\``,
		identity: [`${plain(subject.branch)} → ${base} · ${config.land.method}`, `HEAD ${subject.headSha}`], checks: facts.checks.map(landCheck),
		reviews: facts.reviews.map(r => plain(`${r.user?.login ?? "?"} ${r.state}`)).join(", ") || "ninguna",
		warnings: readiness.attention.map(reason => plain(`${reason}.`)),
	});
	try {
		await operate(session, ctx, intent, activity => decide(session, ctx, intent, s, `Mergear el PR #${subject.number}`, description, { mode: config.land.mode, human: landIsHuman(readiness.auto, retries > 0 ? null : intent.retryOf), effectHash: readiness.hash, activity, chain }),
			async reserved => {
				const result = await landPullRequest(reserved, intent.id, { ...(session.githubRunner ? { runner: session.githubRunner } : {}), signal, beforeLand: async () => {},
					readFacts: async () => { const again = await readGitHubLand(client, reserved, { signal, ...(session.githubRunner ? { runner: session.githubRunner } : {}) }); return again.status === "observed" ? again.facts : undefined; },
					readPull: abort => client.json(`repos/${client.repo}/pulls/${subject.number}`, abort), workflowStore: { checkout: reserved.checkout, issue: reserved.source.number, operationId: intent.id } });
				if (result.status !== "merged") throw new Error(result.reason);
				merged = result.pull; return receipt(intent, `merge:${subject.number}:${subject.headSha}`, session.now());
			});
	} catch (error) { if (error instanceof LifecycleDeclined) { ctx.ui.notify(`${error.message} El PR quedó listo para merge (no es permiso).`, "info"); return false; } throw error; }
	await session.update(ctx, saved => acceptObservedMerge(saved, merged, { source: "operation", operationId: intent.id, at: session.now() }));
	ctx.ui.notify(`Merge confirmado por lectura del PR/SHA. Integrado, todavía no entregado: /omi-work ship.\n${session.status()}`, "info");
	return true;
}
