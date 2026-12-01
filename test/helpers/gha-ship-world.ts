// GitHub Actions falso para Ship y su rollback (#115), sin red: el workflow de deploy y el de rollback, runs que
// aparecen al despachar con `gh workflow run` y recibos omi-ship-v1. `log` guarda el orden de probes y dispatches.
import type { WorkflowV2 } from "../../src/harness/model.ts";
import { defaultLifecycleTarget, type LifecycleTarget } from "../../src/harness/lifecycle-config.ts";
import type { GhaShipRequest } from "../../src/harness/ship-schema.ts";
import type { GhaRollbackRequest } from "../../src/harness/recovery-schema.ts";
import type { LifecyclePorts } from "../../src/tui/development-lifecycle.ts";
import { fakeRunner } from "./runner.ts";

export const DEPLOY = { id: 21, path: ".github/workflows/deploy.yml", ref: "main", sha: "a1".repeat(20) };
export const ROLLBACK = { id: 22, path: ".github/workflows/rollback.yml", ref: "main", sha: "b2".repeat(20) };
/** El commit que estaba desplegado antes del merge. */
export const PREVIOUS = "c3".repeat(20);
type Probes = { health: string; version: string };
interface Run { id: number; workflow_id: number; path: string; head_sha: string; head_branch: string; event: string; display_title: string; run_attempt: number; status: string; conclusion: string | null; created_at: string; updated_at: string; repository: { full_name: string } }

/** Destino GHA por dispatch con contrato omi-ship-v1; con `rollback`, también su workflow de rollback y health. */
export function shipTarget(onFailure: { action: "stop" | "rollback" | "fix-forward"; mode: "ask" | "auto" }, rollback = false): LifecycleTarget {
	const target = defaultLifecycleTarget({ id: "prod", mode: "auto", timeoutSeconds: 60, onFailure,
		provider: { kind: "gha", workflow: "deploy.yml", ref: "main", mode: "dispatch", contract: "omi-ship-v1", ...(rollback ? { rollback: { workflow: "rollback.yml", ref: "main", contract: "omi-ship-v1" } } : {}) },
		evidence: { kind: "receipt", ...(rollback ? { health: { path: "/health", status: 200 } } : {}) } });
	if (!("target" in target)) throw new Error(target.reason);
	return target.target;
}
/** `previousRun`: un deploy exitoso del commit previo, creado antes del merge. `probes`: el verificador de health/version
 * (sin él, no hay). `previous`: el commit previo, si no es PREVIOUS (por ejemplo el padre real del merge en el checkout). */
export function ghaShipWorld(repo: string, options: { previousRun?: boolean; probes?: (deployedSha: string) => Probes; previous?: () => string } = {}) {
	const log: string[] = [], runs: Run[] = [], previous = options.previous ?? (() => PREVIOUS);
	const run = (id: number, wf: typeof DEPLOY, headSha: string, title: string, createdAt: string): Run => ({ id, workflow_id: wf.id, path: wf.path, head_sha: headSha, head_branch: "main", event: "workflow_dispatch", display_title: title, run_attempt: 1, status: "completed", conclusion: "success", created_at: createdAt, updated_at: createdAt, repository: { full_name: repo } });
	if (options.previousRun) runs.push(run(900, DEPLOY, PREVIOUS, "omi-ship-v1 prod 00000000-prev-4000-8000-000000000000", "2025-12-31T23:58:00Z"));
	const runner = fakeRunner((command, args) => {
		if (command !== "gh" || args[0] !== "workflow" || args[1] !== "run") return {};
		const input = (name: string) => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
		const rollback = input("action") === "rollback", wf = rollback ? ROLLBACK : DEPLOY;
		log.push(rollback ? `dispatch rollback ${input("expected_previous_sha")}` : "dispatch ship");
		runs.push(run(1000 + runs.length, wf, wf.sha, `omi-ship-v1 ${rollback ? "rollback " : ""}${input("target_id")} ${input("correlation_id")}`, "2026-01-01T00:05:00Z"));
		return {};
	});
	let clock = 0;
	const base = { timeoutSeconds: 60, signal: AbortSignal.timeout(30000), now: () => clock, wait: async () => { clock += 1000; }, runner, beforeDispatch: async () => {} };
	const verifyProbes = options.probes ? { verifyProbes: async (expected: { deployedSha: string }) => { log.push(`probes ${expected.deployedSha}`); return options.probes?.(expected.deployedSha); } } : {};
	const receipt = (found: Run, request: { repo: string; pr: number; targetId: string; integratedSha: string; correlationId: string }, deployedSha: string, state: "delivered" | "failed", versionTag: string | null) =>
		JSON.stringify({ version: 1, contract: "omi-ship-v1", repo: request.repo, pr: request.pr, targetId: request.targetId, integratedSha: request.integratedSha, deployedSha, workflowSha: found.head_sha, correlationId: request.correlationId, runId: found.id, runAttempt: found.run_attempt, state, versionTag, deploymentId: `dep-${found.id}` });
	const store = (state: WorkflowV2, operationId: string) => ({ workflowStore: { checkout: state.checkout, issue: state.source.number, operationId } });
	const ports: LifecyclePorts = {
		// La entrega del merge falla: el recibo del run de deploy lo informa.
		ghaShip: (state, operationId) => ({ ...base, ...verifyProbes, ...store(state, operationId), workflow: async () => DEPLOY, listRuns: async () => runs.filter(r => r.workflow_id === DEPLOY.id),
			listReleases: async () => [], resolveTag: async () => { throw new Error("sin tags"); }, containsCommit: async (ancestor, descendant) => ancestor === descendant || ancestor === previous(),
			downloadAsset: async () => { throw new Error("sin assets"); }, loadReceipt: async (found, request: GhaShipRequest) => receipt(found as Run, request, request.integratedSha, "failed", null) }),
		// El rollback vuelve al commit previo y lo reporta como versión (contrato omi-ship-v1 del rollback). El claim
		// durable lo pone el host, como en producción.
		ghaRollback: () => ({ ...base, ...verifyProbes, workflow: async () => ROLLBACK, listRuns: async () => runs.filter(r => r.workflow_id === ROLLBACK.id),
			loadReceipt: async (found, request: GhaRollbackRequest) => receipt(found as Run, request, request.previousCommitSha, "delivered", request.previousVersion) }),
	};
	return { ports, runner, runs, log, dispatches: () => runner.commands.filter(c => c.command === "gh" && c.args[0] === "workflow" && c.args[1] === "run") };
}
