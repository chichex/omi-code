// Bloque 6 · Ship: cómo se entrega después del merge, a qué destino, si OMI dispara la entrega u observa, cómo
// comprueba que funcionó, qué hace si falla y cuánto espera. Los reintentos salen de Intentos y el modo de la etapa
// sale de Autonomía. Configurar no dispara workflows ni deploys: sólo propone lo detectado en el checkout.
import { REVIEW_CONTRACT } from "../harness/gha-review-contract.ts";
import { defaultLifecycleTarget, type LifecycleTarget } from "../harness/lifecycle-config.ts";
import type { LifecycleDetection } from "../harness/lifecycle-detect.ts";
import type { LifecycleConfig } from "../harness/lifecycle-schema.ts";
import { applyShipStatus, applyShipTarget } from "../harness/process-knobs.ts";
import { FAILURE_LABELS, minutes, SHIP_STATUS_LABELS, targetLabel } from "../harness/process-summary.ts";
import { askAll, askOne, askPaged, type Ask, type Choice, type OneOf } from "./development-process-ask.ts";
import type { ProcessBlock, ProcessDraft, ProcessFacts } from "./development-process-draft.ts";

type Delivery = "target" | "manual" | "not-applicable" | "unconfigured";
type Destination = { kind: "existing"; id: string } | { kind: "gha"; workflow: string } | { kind: "omi"; service: string; environment: "stage" | "prod" };
type Failure = LifecycleTarget["onFailure"]["action"];
const WORKFLOW = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/, ENDPOINT = /^\/(?!\/)[A-Za-z0-9_./~-]*$/;
const RECEIPT = "receipt";
const workflowValid = (text: string) => WORKFLOW.test(text.trim()) ? undefined : "Nombre de un workflow .yml de .github/workflows, por ejemplo deploy.yml";
const sameDestination = (a: Destination, b: Destination) => JSON.stringify(a) === JSON.stringify(b);
const FAILURES: Record<Failure, string> = { stop: "Para con el merge hecho y te avisa", rollback: "Vuelve a la versión anterior con un workflow de rollback", "fix-forward": "Abre un PR nuevo con la corrección, que pasa por todo el proceso" };

function deliveryPick(ship: LifecycleConfig["ship"]): OneOf<Delivery> {
	const choices: Choice<Delivery>[] = [
		{ label: "Configurar destino", description: "Elegís a dónde se entrega y cómo se comprueba", value: "target" },
		{ label: SHIP_STATUS_LABELS.manual, description: "Sin destino que OMI compruebe: la entrega la declarás vos", value: "manual" },
		{ label: SHIP_STATUS_LABELS["not-applicable"], description: "El trabajo termina en el merge", value: "not-applicable" },
	];
	const current = ship.status === "configured" ? { value: "target" as const, label: "Configurar destino", description: `Hoy: ${ship.targets.map(targetLabel).join(" / ")}` }
		: ship.status === "unconfigured" ? { value: "unconfigured" as const, label: SHIP_STATUS_LABELS.unconfigured, description: "Hoy la entrega no se verifica" }
		: choices.find((choice) => choice.value === ship.status);
	return { id: "entrega", header: "Entrega", question: "¿Cómo se entrega después del merge?", choices, current };
}
function destinationPick(current: LifecycleTarget | undefined, detection: LifecycleDetection | undefined): OneOf<Destination> {
	const workflows = [...detection?.workflows ?? []].filter((w) => w.contract !== REVIEW_CONTRACT).sort((a, b) => Number(b.release) - Number(a.release));
	const services = detection?.omi && detection.omi !== "invalid" ? detection.omi.services : [];
	const choices: Choice<Destination>[] = [
		...workflows.map((w): Choice<Destination> => ({ label: `GitHub Actions · ${w.file}`, description: w.release ? "Parece de release o deploy" : "Workflow del repo", value: { kind: "gha", workflow: w.file } })),
		...services.flatMap((service) => (["stage", "prod"] as const).map((environment): Choice<Destination> => ({ label: `OMI · ${service} · ${environment}`, description: `El servicio ${service} en ${environment}`, value: { kind: "omi", service, environment } }))),
	];
	return {
		id: "destino", header: "Destino", question: "¿Qué destino?", detail: "Propuesto por lo detectado en el checkout: nada se ejecutó. También podés escribir un workflow, por ejemplo deploy.yml.",
		choices, same: sameDestination, current: current ? { value: { kind: "existing", id: current.id }, label: targetLabel(current), description: "El destino de hoy" } : undefined,
		free: { validate: workflowValid, parse: (text) => ({ kind: "gha", workflow: text.trim() }) },
	};
}
/** El destino a editar: el de hoy, o uno nuevo con los defaults. Los reintentos salen de Intentos. */
function baseTarget(destination: Destination, existing: readonly LifecycleTarget[], base: string, retries: number): LifecycleTarget {
	if (destination.kind === "existing") { const found = existing.find((target) => target.id === destination.id); if (found) return structuredClone(found); }
	const input = destination.kind === "gha"
		? { id: `gha-${destination.workflow.replace(/\.ya?ml$/, "").toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}`, provider: { kind: "gha", workflow: destination.workflow, ref: base, mode: "observe", contract: "omi-ship-v1" }, evidence: { kind: "receipt" } }
		: destination.kind === "omi" ? { id: `omi-${destination.service}-${destination.environment}`, provider: { kind: "omi", service: destination.service, environment: destination.environment, mode: "observe" }, evidence: { kind: "omi", provenance: "publication-receipt" } }
		: undefined;
	if (!input) throw new Error("Destino de Ship inválido; no se guardó nada.");
	const made = defaultLifecycleTarget({ ...input, maxRetries: retries });
	if ("reason" in made) throw new Error(`Destino inválido: ${made.reason}; no se guardó nada.`);
	const known = existing.find((target) => target.id === made.target.id);
	return known ? structuredClone(known) : made.target;
}
function detailPicks(target: LifecycleTarget) {
	const gha = target.provider.kind === "gha" ? target.provider : undefined, health = target.evidence.health?.path;
	const picks: OneOf<string | number>[] = [];
	if (gha) picks.push({ id: "disparo", header: "Disparo", question: "¿OMI dispara la entrega o sólo la observa?", choices: [
		{ label: "Observar", description: `Espera el run de ${gha.workflow} que dispara el merge`, value: "observe" }, { label: "Disparar", description: `Corre ${gha.workflow} con gh workflow run después del merge`, value: "dispatch" },
	], current: { value: gha.mode, label: gha.mode === "dispatch" ? "Disparar" : "Observar", description: "Lo de hoy" } } as OneOf<string>);
	picks.push({ id: "comprueba", header: "Comprueba", question: "¿Cómo comprueba que la entrega funcionó?", detail: "Para un health check, escribí el path relativo al destino, por ejemplo /health.",
		choices: [{ label: "Recibo del proveedor", description: gha ? "El recibo que deja el workflow" : "El recibo de publicación de OMI", value: RECEIPT }],
		current: health ? { value: health, label: `Health check ${health}`, description: "Pide el path y espera un 200" } : { value: RECEIPT, label: "Recibo del proveedor", description: "Lo de hoy" },
		free: { validate: (text) => ENDPOINT.test(text.trim()) && !text.includes("..") ? undefined : "Un path relativo al destino, por ejemplo /health", parse: (text) => text.trim() } } as OneOf<string>);
	picks.push({ id: "falla", header: "Si falla", question: "¿Qué hace si la entrega falla?", choices: (Object.keys(FAILURE_LABELS) as Failure[]).map((value) => ({ label: FAILURE_LABELS[value], description: FAILURES[value], value })),
		current: { value: target.onFailure.action, label: FAILURE_LABELS[target.onFailure.action], description: FAILURES[target.onFailure.action] } } as OneOf<string>);
	picks.push({ id: "espera", header: "Espera", question: "¿Cuánto espera la entrega?", detail: "Los reintentos salen de Intentos.",
		choices: [30, 15, 60].map((value) => ({ label: `${value} min`, description: value === 30 ? "La espera de siempre" : `Espera ${value} minutos`, value: value * 60 })),
		current: { value: target.timeoutSeconds, label: minutes(target.timeoutSeconds), description: "La espera de hoy" } } as OneOf<number>);
	return picks;
}
async function askRollback(ask: Ask, title: string, target: LifecycleTarget, detection: LifecycleDetection | undefined): Promise<string> {
	const current = target.provider.kind === "gha" ? target.provider.rollback?.workflow : undefined;
	const workflows = (detection?.workflows ?? []).filter((w) => w.contract !== REVIEW_CONTRACT && w.dispatch);
	return askPaged(ask, `${title} · Rollback`, {
		id: "rollback", header: "Rollback", question: "¿Qué workflow hace el rollback?", detail: "Tiene que aceptar workflow_dispatch y dejar el recibo omi-ship-v1. Podés escribir otro, por ejemplo rollback.yml.",
		choices: workflows.map((w) => ({ label: w.file, description: "Workflow del repo con workflow_dispatch", value: w.file })),
		current: current ? { value: current, label: current, description: "El de hoy" } : undefined,
		free: { validate: workflowValid, parse: (text) => text.trim() },
	});
}
function withEvidence(target: LifecycleTarget, verify: string): LifecycleTarget {
	const next = structuredClone(target), evidence = next.evidence as LifecycleTarget["evidence"] & { provenance?: "publication-receipt" };
	if (verify === RECEIPT) { delete evidence.health; if (evidence.kind === "omi" && !evidence.version) evidence.provenance = "publication-receipt"; }
	else evidence.health = { path: verify, status: 200 };
	return next;
}

async function editShip(draft: ProcessDraft, facts: ProcessFacts, ask: Ask, title: string, lifecycle: LifecycleConfig): Promise<ProcessDraft> {
	const delivery = await askOne(ask, title, deliveryPick(lifecycle.ship));
	if (delivery !== "target") return delivery === lifecycle.ship.status ? draft : { ...draft, config: applyShipStatus(draft.config, delivery) };
	const existing = lifecycle.ship.status === "configured" ? lifecycle.ship.targets : [];
	const destination = await askPaged(ask, `${title} · Destino`, destinationPick(existing[0], facts.detection));
	let target = baseTarget(destination, existing, lifecycle.land.base, draft.config.foundations.intentos ?? 0);
	const picks = detailPicks(target), answers = await askAll(ask, `${title} · ${targetLabel(target)}`, picks);
	const answer = (id: string) => answers[picks.findIndex((pick) => pick.id === id)];
	target = withEvidence(target, String(answer("comprueba")));
	const failure = answer("falla") as Failure, trigger = answer("disparo");
	if (target.provider.kind === "gha" && (trigger === "observe" || trigger === "dispatch")) target.provider.mode = trigger;
	target.timeoutSeconds = Number(answer("espera"));
	target.onFailure = { ...target.onFailure, action: failure };
	if (failure === "rollback" && target.provider.kind === "gha") target.provider.rollback = { workflow: await askRollback(ask, title, target, facts.detection), ref: target.provider.ref, contract: "omi-ship-v1" };
	const before = existing.find((item) => item.id === target.id);
	return before && JSON.stringify(before) === JSON.stringify(target) ? draft : { ...draft, config: applyShipTarget(draft.config, target) };
}

export const shipBlock: ProcessBlock = {
	label: "Ship",
	unavailable: (draft, facts) => facts.kbBlocked ?? (draft.config.lifecycle ? undefined : facts.lifecycleBlocked ?? "falta el lifecycle"),
	today({ config }) {
		const ship = config.lifecycle?.ship;
		if (!ship) return "sin lifecycle";
		if (ship.status !== "configured") return SHIP_STATUS_LABELS[ship.status].toLowerCase();
		return ship.targets.map((target) => `${targetLabel(target)} · ${target.evidence.health ? `health ${target.evidence.health.path}` : "recibo"} · si falla: ${FAILURE_LABELS[target.onFailure.action].toLowerCase()} · espera ${minutes(target.timeoutSeconds)}`).join(" / ");
	},
	edit: (draft, facts, ask, title) => {
		if (!draft.config.lifecycle) throw new Error("Ship necesita el lifecycle; no se guardó nada.");
		return editShip(draft, facts, ask, title, draft.config.lifecycle);
	},
};
