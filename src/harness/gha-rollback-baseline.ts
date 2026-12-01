// Versión previa de un destino GHA para el rollback (#115). Se captura antes del efecto de Ship, con la operación ship
// ya reservada. Pura salvo los puertos: no despacha, no escribe y no elige comandos ni URLs.
// De dónde sale, en orden:
//  1. El head SHA del último run exitoso del workflow de deploy, de este destino, creado antes del merge (ports.listRuns).
//     Ojo: los puertos reales sólo listan runs desde 5 minutos antes del merge; si no hay, se usa el paso 2.
//  2. El primer padre del merge, sólo si lo mergeó OMI con squash o merge: ahí el padre es la base antes de integrar.
//     Con rebase o con un merge externo el padre puede ser un commit del PR, así que no hay previa.
// La previa tiene que ser distinta del merge y ancestro suyo (nunca algo que contenga el cambio que falla), y el
// verificador del destino (health/version) tiene que dar pass sobre ella. Si algo falta, no hay previa y el rollback
// frena diciendo por qué. El contrato omi-ship-v1 del rollback recibe y reporta el SHA como versión: previousVersion
// es el mismo SHA (`previous_version`, y el recibo lo devuelve en `versionTag`).
import { Type } from "typebox";
import { Value } from "typebox/value";
import { GhaRunSchema, type GhaRun } from "./gha-review-contract.ts";
import { RecoveryBaselineSchema, type RecoveryBaseline } from "./recovery-schema.ts";
import { ShipProbesSchema, ShipWorkflowSchema, type ShipProbes } from "./ship-schema.ts";
import { shipContext, type GhaShipContext, type GhaShipDeps } from "./ship-context.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { dataHash } from "./lifecycle-value.ts";

export interface GhaBaselineDeps extends Pick<GhaShipDeps, "workflow" | "listRuns" | "containsCommit" | "verifyProbes"> {
	signal: AbortSignal;
	/** Primer padre del commit en el checkout; null si no se conoce. */
	firstParent: (sha: string, signal: AbortSignal) => Promise<string | null>;
}
export type GhaBaseline = Extract<RecoveryBaseline, { kind: "gha" }>;
export type GhaBaselineCapture = { state: "ready"; baseline: GhaBaseline } | { state: "unavailable"; reason: string };

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/, CORRELATION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$/;
const normalize = (ref: string) => ref.replace(/^refs\/(?:heads|tags)\//, "");

/** ¿Este destino hace rollback GHA? Sólo entonces se busca la previa. */
export function wantsGhaRollback(target: GhaShipContext["target"]): boolean {
	return target.provider.kind === "gha" && !!target.provider.rollback && target.onFailure.action === "rollback";
}
/** El deploy exitoso más reciente de este destino, creado antes del merge y de otro commit. */
function previousRun(raw: unknown, c: GhaShipContext, workflow: { id: number; path: string; ref: string }): GhaRun | undefined {
	lifecycleAssert(Value.Check(Type.Array(GhaRunSchema, { maxItems: 1000 }), raw), "los runs del deploy llegaron incompletos");
	const mergedAt = Date.parse(c.s.merges?.find(m => m.mergedSubjectId === c.subject.id)?.mergedAt ?? "");
	if (!Number.isFinite(mergedAt)) return undefined;
	const prefix = `omi-ship-v1 ${c.target.id} `, receipt = c.target.provider.kind === "gha" && c.target.provider.contract === "omi-ship-v1";
	return raw.filter(r => r.workflow_id === workflow.id && r.repository.full_name.toLowerCase() === c.s.root.repo && r.path.split("@")[0] === workflow.path && normalize(r.head_branch) === normalize(workflow.ref)
		&& r.status === "completed" && r.conclusion === "success" && Date.parse(r.created_at) < mergedAt && r.head_sha !== c.integratedSha
		&& (!receipt || r.display_title.startsWith(prefix) && CORRELATION.test(r.display_title.slice(prefix.length))))
		.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)[0];
}
/** Sin deploy previo: el primer padre del merge, si OMI mergeó con squash o merge. */
async function mergeParent(c: GhaShipContext, deps: GhaBaselineDeps): Promise<string> {
	const fact = c.s.merges?.find(m => m.mergedSubjectId === c.subject.id), land = fact?.source === "operation" ? c.s.operations.find(o => o.id === fact.operationId) : undefined;
	const method = land?.landRequest?.method;
	lifecycleAssert(method === "squash" || method === "merge", "no hay un deploy exitoso anterior al merge, y el padre del merge no es la previa (merge externo o con rebase)");
	const parent = await deps.firstParent(c.integratedSha, deps.signal); deps.signal.throwIfAborted();
	lifecycleAssert(parent && SHA.test(parent), "no hay un deploy exitoso anterior al merge, y el padre del merge no está en el checkout");
	return parent;
}
/** La previa sana o el motivo por el que no hay. Nunca lanza: sin previa, el rollback frena. */
export async function captureGhaRecoveryBaseline(original: unknown, operationId: string, deps: GhaBaselineDeps, at: string): Promise<GhaBaselineCapture> {
	try {
		const c = shipContext(original, operationId), provider = c.target.provider, evidence = c.target.evidence, signal = deps.signal, merge = c.integratedSha;
		lifecycleAssert(provider.kind === "gha" && wantsGhaRollback(c.target), "el destino no tiene rollback GHA configurado");
		lifecycleAssert(evidence.health || evidence.version, "el destino no tiene health ni version para comprobar la previa");
		lifecycleAssert(deps.verifyProbes, "no hay verificador de health/version para el destino");
		lifecycleAssert(c.op.status === "pending" && !c.op.shipRequest && !c.s.deliveries?.some(d => d.subjectId === c.subject.id && d.targetId === c.target.id), "la entrega ya empezó: la previa se captura antes del efecto");
		const workflow = await deps.workflow(signal); signal.throwIfAborted();
		lifecycleAssert(Value.Check(ShipWorkflowSchema, workflow) && workflow.path === `.github/workflows/${provider.workflow.replace(/^\.github\/workflows\//, "")}` && workflow.ref === provider.ref, "el workflow de deploy no es el configurado");
		const run = previousRun(await deps.listRuns(signal), c, workflow); signal.throwIfAborted();
		const previous = run?.head_sha ?? await mergeParent(c, deps);
		lifecycleAssert(previous !== merge, "la previa no puede ser el merge que se entrega");
		lifecycleAssert(await deps.containsCommit(previous, merge, signal), "la previa no es ancestro del merge"); signal.throwIfAborted();
		const observed = await deps.verifyProbes({ targetId: c.target.id, integratedSha: merge, deployedSha: previous, version: previous }, signal); signal.throwIfAborted();
		lifecycleAssert(Value.Check(ShipProbesSchema, observed), "el verificador devolvió health/version incompletos");
		const probes: ShipProbes = { health: evidence.health ? observed.health : "not-configured", version: evidence.version ? observed.version : "not-configured" };
		lifecycleAssert(Object.values(probes).every(p => p === "pass" || p === "not-configured"), `los probes de la previa no dan pass (health ${probes.health}, version ${probes.version})`);
		const source = run ? { kind: "run", id: run.id, attempt: run.run_attempt, headSha: run.head_sha, createdAt: run.created_at, title: run.display_title } : { kind: "merge-parent", mergeSha: merge };
		const baseline: unknown = { id: `baseline:${c.op.id}`, beforeOperationId: c.op.id, kind: "gha", subjectId: c.subject.id, targetId: c.target.id, configHash: c.op.configHash, integratedSha: merge,
			previousVersion: previous, previousCommitSha: previous, deploymentId: run ? `run:${run.id}` : "merge-parent", evidenceHash: dataHash({ source, workflow, previous, probes }), probes, at };
		lifecycleAssert(Value.Check(RecoveryBaselineSchema, baseline) && baseline.kind === "gha", "la previa quedó incompleta");
		return { state: "ready", baseline };
	} catch (error) {
		return { state: "unavailable", reason: error instanceof Error && error.message ? error.message.replace(/^Lifecycle: /, "") : "no se pudo comprobar la previa" };
	}
}
