// Un solo Guardar de /omi-foundations: compone las perillas con los dos bloques (Foundations y lifecycle), las guarda
// en la KB si cambiaron y acepta las dos revisiones en esta máquina. Sin UI, ejecución ni imports runtime de Pi.
// Guardas de siempre: la KB tiene que seguir como estaba al abrir (si no, nada se guarda), el guardado de Foundations
// verifica lo escrito y se reemplaza ante uno más nuevo, y el lifecycle se acepta sólo si la KB tiene exactamente el
// bloque que se guardó. Lo local (permitidos y perfiles) lo escribe el caller después.
import { createHash } from "node:crypto";
import { parseFoundations } from "../harness/foundations.ts";
import type { TrustKey } from "../harness/foundations-trust.ts";
import { lifecycleHash, parseLifecycleConfig } from "../harness/lifecycle-config.ts";
import { readLifecycle } from "../harness/lifecycle-kb.ts";
import { readLifecycleTrust, writeLifecycleTrust, type LifecycleTrust } from "../harness/lifecycle-trust.ts";
import { checkedProcess, type ProcessConfig } from "../harness/process-config.ts";
import { composeProcessPerillas } from "../harness/process-summary.ts";
import type { FoundationsPin } from "./development-foundations.ts";
import { commitFoundationsSave, FoundationsSaveError } from "./development-foundations-save.ts";
import { MAX_KB_DOCUMENT_LENGTH, type KbClient, type KbDoc } from "./kb-client.ts";

/** Cómo estaba cada bloque al abrir: el hash vigente, ausente (null) o, para Foundations, las perillas inválidas
 * que la persona abrió para reparar. `skip`: el lifecycle no se edita (sin base o inválido) y no se toca. */
export type FoundationsExpectation = string | null | { repair: Pick<KbDoc, "id" | "cuerpo"> };
export interface ProcessSaveInput {
	kb: KbClient; key: TrustKey; cwd: string; config: ProcessConfig;
	expected: { foundations: FoundationsExpectation; lifecycle: string | null | "skip" };
	foundationsDir: string; lifecycleDir: string;
	/** La revisión local del lifecycle al abrir: aceptar no pisa otra aceptación concurrente. */
	lifecycleRevision: number | undefined;
	/** Guardar sin tomar una recomendación es haberla visto: posterga esa revisión para que no se vuelva a ofrecer sola. */
	lifecycleDeferred?: { revision: string; at: string } | undefined;
	now: () => string; signal: AbortSignal;
	/** La sesión sigue siendo la misma: se llama antes de cada aceptación. */
	beforeAccept: () => Promise<void>;
	onFoundationsAccepted: (pin: FoundationsPin) => void;
}
export interface ProcessSaveResult { kb: "saved" | "unchanged"; lifecycle: "accepted" | "unchanged" | "skipped" }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const conflict = () => new FoundationsSaveError("conflict", "La configuración cambió en la KB mientras la editabas; no se guardó nada. Volvé a abrir /omi-foundations para verla.");
function checkExpected(previous: KbDoc | null, repo: string, expected: ProcessSaveInput["expected"]): void {
	const body = previous?.cuerpo ?? "", foundations = parseFoundations(body, repo), repair = expected.foundations && typeof expected.foundations === "object" ? expected.foundations.repair : undefined;
	const sameFoundations = repair ? foundations.status === "invalid" && previous?.id === repair.id && previous.cuerpo === repair.cuerpo
		: foundations.status !== "invalid" && (foundations.status === "valid" ? foundations.hash : null) === expected.foundations;
	if (!sameFoundations) throw conflict();
	if (expected.lifecycle === "skip") return;
	const lifecycle = parseLifecycleConfig(body, repo);
	if (lifecycle.status === "invalid" || (lifecycle.status === "valid" ? lifecycle.hash : null) !== expected.lifecycle) throw conflict();
}

async function acceptLifecycleSaved(input: ProcessSaveInput, docId: string | undefined, saved: boolean): Promise<ProcessSaveResult["lifecycle"]> {
	const block = input.config.lifecycle;
	if (!block) return "skipped";
	const hash = lifecycleHash(block), { signal } = input;
	const local = await readLifecycleTrust(input.lifecycleDir, input.key);
	if (local.kind === "invalid") throw new Error("El registro local del lifecycle no se puede leer; no se aceptó");
	const record = local.kind === "valid" ? local.record : undefined;
	if (record?.revision !== input.lifecycleRevision) throw new Error("La aceptación local del lifecycle cambió mientras editabas; no se aceptó");
	const deferred = input.lifecycleDeferred ?? record?.deferred ?? null;
	if (!saved && record?.accepted?.blockHash === hash && JSON.stringify(record.deferred) === JSON.stringify(deferred)) return "unchanged";
	signal.throwIfAborted();
	const latest = await readLifecycle(input.kb, input.key, input.cwd, signal);
	if (latest.kind !== "valid" || latest.hash !== hash || docId !== undefined && latest.perillas.id !== docId) throw new Error("La KB no tiene el lifecycle que se guardó: hay otra revisión. No se aceptó");
	await input.beforeAccept(); signal.throwIfAborted();
	const next: LifecycleTrust = { version: 1, ...input.key, revision: record ? record.revision + 1 : 0, deferred,
		accepted: { docId: latest.perillas.id, blockHash: hash, block: latest.block, author: latest.perillas.autor ?? "", date: latest.perillas.fecha ?? "", acceptedAt: input.now() } };
	await writeLifecycleTrust(input.lifecycleDir, input.key, input.lifecycleRevision, next);
	return "accepted";
}

/** Guarda la KB sólo si el documento cambia; acepta Foundations con lo guardado y el lifecycle con lo que quedó en la KB. */
export async function saveProcess(input: ProcessSaveInput): Promise<ProcessSaveResult> {
	const { kb, key, signal } = input, config = checkedProcess(input.config);
	if (config.repo !== key.repo) throw new Error("La configuración es de otro repo; no se guardó nada.");
	if (input.expected.lifecycle === "skip" && config.lifecycle) throw new Error("El lifecycle no se podía editar en este repo; no se guardó nada.");
	signal.throwIfAborted();
	const previous = await kb.currentPerillas(key.product, signal);
	signal.throwIfAborted();
	checkExpected(previous, key.repo, input.expected);
	const repairInvalid = !!input.expected.foundations && typeof input.expected.foundations === "object";
	const body = composeProcessPerillas(previous?.cuerpo, key.product, config, { repairInvalid });
	if (body.length > MAX_KB_DOCUMENT_LENGTH) throw new Error(`Las perillas resultantes exceden el límite legible de la KB (${MAX_KB_DOCUMENT_LENGTH} caracteres); no se guardó nada.`);
	let docId: string | undefined;
	const changed = body !== previous?.cuerpo;
	if (changed) {
		const prepared = { previous, body, clave: `omi-foundations|${key.repo.slice(0, 80)}|${previous?.id ?? "none"}|${sha256(body).slice(0, 40)}` };
		const pin = await commitFoundationsSave(kb, key, config.foundations, prepared, { trustDir: input.foundationsDir, now: input.now, signal, beforeAccept: input.beforeAccept, onAccepted: input.onFoundationsAccepted });
		docId = pin.docId ?? undefined;
	}
	try { return { kb: changed ? "saved" : "unchanged", lifecycle: await acceptLifecycleSaved(input, docId, changed) }; }
	catch (error) {
		const why = error instanceof Error ? error.message : "falló la aceptación";
		throw new Error(`${changed ? "Se guardó en la KB y se aceptó Foundations, pero" : "No cambió la KB y"} no se aceptó el lifecycle en esta máquina: ${why}. Volvé a abrir /omi-foundations para aceptarlo.`, { cause: error });
	}
}
