// omi-review-v1: identidad host separada del veredicto del reviewer. Sin efectos ni credenciales.
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
const GhaReviewModelSchema = Type.Enum(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-haiku-4-5"]);
const GhaReviewEffortSchema = Type.Enum(["low", "medium", "high", "xhigh", "max"]);
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
}
const sameData = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const closed = { additionalProperties: false } as const;
const text = (maxLength = 256) => Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const sha = Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" });
const Repo = Type.String({ maxLength: 200, pattern: "^[a-z0-9_.-]+/[a-z0-9_.-]+$" });
const Correlation = Type.String({ maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$" });
export const MAX_REVIEW_ARTIFACT_BYTES = 8 * 1024 * 1024 - 65536;
export const ReviewFindingSchema = Type.Object({ id: text(128), severity: Type.Enum(["low", "medium", "high", "critical", "unknown"]), message: text(4000), path: Type.Union([text(4096), Type.Null()]), line: Type.Union([id, Type.Null()]) }, closed);
export const ModelReviewSchema = Type.Object({ verdict: Type.Enum(["pass", "findings", "unknown"]), findings: Type.Array(ReviewFindingSchema, { maxItems: 1000 }) }, closed);
export const ReviewMetadataSchema = Type.Object({ repo: Repo, pr: id, headSha: sha, baseSha: sha, diffBaseSha: sha, workflowSha: sha,
	materialHash: Type.String({ pattern: "^[a-f0-9]{64}$" }), materialComplete: Type.Boolean(), fileCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	correlationId: Correlation, runId: id, runAttempt: id }, closed);
/** Por qué un review no terminó, de una lista cerrada: sin texto del PR ni del modelo, así el artefacto lo lee OMI sin traer nada de afuera. Ej.: `max_turns`, el reviewer agotó los turnos.
 * `undeclared_tool` (el SDK declaró una tool fuera de la lista) y `tool_denied` (el modelo usó una) no acreditan nunca; `incomplete_stop`, un corte antes de responder; `schema`, una respuesta que
 * el host no acepta (la del SDK o sus hallazgos); `aborted`, el tiempo o una cancelación; `sdk_error`, una falla del SDK o del runner sin resultado; `unknown_verdict`, un review que terminó
 * bien pero dijo `unknown`; `revalidation`, un review que terminó bien pero el PR ya no es el mismo al cerrar. */
const ReviewReasonSchema = Type.Enum(["max_turns", "undeclared_tool", "tool_denied", "incomplete_stop", "schema", "aborted", "sdk_error", "unknown_verdict", "revalidation"]);
export type ReviewReason = Static<typeof ReviewReasonSchema>;
export const REVIEW_REASONS: readonly ReviewReason[] = ReviewReasonSchema.enum;
const counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
/** Lo que se sabe de cómo corrió el reviewer, todo opcional (un artefacto de antes no lo trae): `reason`, sólo si no terminó; `turns`, los turnos que usó, siempre que se conozca; `maxTurns`, el tope
 * que tenía; `durationSeconds`, cuánto tardó el SDK. Son números y un código de la lista: nunca texto libre. */
export const ReviewDiagnosticsSchema = Type.Object({ reason: Type.Optional(ReviewReasonSchema), turns: Type.Optional(counter), maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })), durationSeconds: Type.Optional(counter) }, closed);
export type ReviewDiagnostics = Static<typeof ReviewDiagnosticsSchema>;
export const GhaReviewArtifactSchema = Type.Object({ version: Type.Literal(1), contract: Type.Literal("omi-review-v1"), ...ReviewMetadataSchema.properties, state: Type.Enum(["complete", "incomplete", "error"]), verdict: Type.Enum(["pass", "findings", "unknown"]), findings: Type.Array(ReviewFindingSchema, { maxItems: 1000 }), ...ReviewDiagnosticsSchema.properties }, closed);
export type GhaReviewArtifact = Static<typeof GhaReviewArtifactSchema>;
// `sha` es el nombre que le da el contrato de #133 al HEAD exacto del PR que OMI Flow pasa a este workflow (junto con `correlation_id`).
const InputsSchema = Type.Object({ pr: Type.String({ pattern: "^[1-9][0-9]*$", maxLength: 16 }), sha: Type.Optional(Type.String({ maxLength: 64 })), correlation_id: Type.Optional(Type.String({ maxLength: 128 })),
	model: Type.Optional(GhaReviewModelSchema), effort: Type.Optional(GhaReviewEffortSchema) }, closed);
export function parseReviewDispatchInputs(input: unknown): { kind: "legacy"; pr: number } | { kind: "strong"; pr: number; headSha: string; correlationId: string } {
	if (!Value.Check(InputsSchema, input)) throw new Error("Inputs de review inválidos");
	const pr = Number(input.pr); if (!Number.isSafeInteger(pr) || pr < 1) throw new Error("PR inválido");
	const head = input.sha ?? "", correlationId = input.correlation_id ?? "";
	if (!head && !correlationId) return { kind: "legacy", pr };
	if (!Value.Check(sha, head) || !Value.Check(Correlation, correlationId)) throw new Error("sha y correlation_id se requieren juntos y válidos");
	return { kind: "strong", pr, headSha: head, correlationId };
}
export function uniqueReviewFindings(findings: Static<typeof ReviewFindingSchema>[]): { valid: boolean; findings: Static<typeof ReviewFindingSchema>[] } {
	const unique = new Map<string, Static<typeof ReviewFindingSchema>>();
	for (const finding of findings) {
		if (finding.path && (finding.path.startsWith("/") || finding.path.includes("\\") || finding.path.split("/").some(p => p === ".." || p === ".") || /[\x00-\x1f\x7f]/.test(finding.path))) return { valid: false, findings };
		const previous = unique.get(finding.id);
		if (previous && !sameData(previous, finding)) return { valid: false, findings };
		unique.set(finding.id, finding);
	}
	return { valid: true, findings: [...unique.values()] };
}
/** Los diagnósticos que trae el host (no el modelo), campo por campo: lo que no es de la forma del contrato se descarta, sin tirar el resto. */
function diagnosed(value: unknown): ReviewDiagnostics {
	const out: ReviewDiagnostics = {};
	if (!value || typeof value !== "object") return out;
	const { reason, turns, maxTurns, durationSeconds } = value as Record<string, unknown>;
	if (Value.Check(ReviewReasonSchema, reason)) out.reason = reason;
	if (Value.Check(counter, turns)) out.turns = turns;
	if (Value.Check(counter, maxTurns) && maxTurns > 0) out.maxTurns = maxTurns;
	if (Value.Check(counter, durationSeconds)) out.durationSeconds = durationSeconds;
	return out;
}
/** El reviewer sólo controla verdict/findings; nunca SHA, run/attempt, repo ni estado de ejecución. `diagnostics` también viene del host: `turns`, `maxTurns` y `durationSeconds` se publican siempre
 * que se conozcan (el reviewer corrió: con el material incompleto no). `reason` sólo si el review no acredita: el que informa el host cuando `conclusion` no es `success`, o el que decide acá cuando el
 * reviewer terminó pero su salida no vale (`schema`: no cumple el schema, trae hallazgos que el host rechaza o un `findings` sin hallazgos; `unknown_verdict`: dijo `unknown`). Con el material
 * incompleto no hay motivo: el reviewer ni corrió. Un recibo que no acredita lleva `findings: []`: nada de lo que dijo el modelo se publica si el host no lo aceptó entero. */
export function buildReviewArtifact(metadata: unknown, output: unknown, conclusion: string, diagnostics?: unknown): GhaReviewArtifact {
	if (!Value.Check(ReviewMetadataSchema, metadata)) throw new Error("Metadata host de review incompleta");
	const receipt: GhaReviewArtifact = { version: 1, contract: "omi-review-v1", ...structuredClone(metadata), state: !metadata.materialComplete || conclusion === "success" ? "incomplete" : "error", verdict: "unknown", findings: [] };
	const given = diagnosed(diagnostics);
	if (metadata.materialComplete) {
		if (given.turns !== undefined) receipt.turns = given.turns;
		if (given.maxTurns !== undefined) receipt.maxTurns = given.maxTurns;
		if (given.durationSeconds !== undefined) receipt.durationSeconds = given.durationSeconds;
	}
	/** El review no acredita: su motivo es `own` si el reviewer terminó (`success`) y el host no acepta lo que dijo, o el que informó el host si no terminó. */
	const reject = (own: ReviewReason): GhaReviewArtifact => {
		const reason = conclusion === "success" ? own : given.reason;
		if (reason && metadata.materialComplete) receipt.reason = reason;
		return receipt;
	};
	try {
		if (typeof output !== "string" || Buffer.byteLength(output) > MAX_REVIEW_ARTIFACT_BYTES) return reject("schema");
		const raw: unknown = JSON.parse(output);
		if (!Value.Check(ModelReviewSchema, raw)) return reject("schema");
		// Sin `success` o sin material completo no se acredita nada; el motivo es el del host (o ninguno).
		if (conclusion !== "success" || !metadata.materialComplete) return reject("schema");
		const normalized = uniqueReviewFindings(raw.findings);
		if (!normalized.valid || raw.verdict === "findings" && !raw.findings.length) return reject("schema");
		if (raw.verdict === "unknown") return reject("unknown_verdict");
		// Los hallazgos se asignan recién acá, con todo validado: un recibo que no acredita no publica texto del modelo que el host rechazó.
		receipt.findings = normalized.findings;
		receipt.state = "complete"; receipt.verdict = receipt.findings.length ? "findings" : "pass"; return receipt;
	} catch { return reject("schema"); }
}
/** La línea de log de un review que no acredita: `label`, el motivo (`sdk_error` si no hay) y, si se conocen, los turnos y la duración. Sólo un código de la lista y números, nunca texto del PR ni del modelo.
 * Con `max_turns` muestra el tope aunque el SDK haya contado un turno de más. Ej.: «Reviewer sin resultado: max_turns (80 de 80 turnos, 612 s)»; sin el tope, «(12 turnos)»; sin nada, sin paréntesis. */
export function reviewLine(label: string, diagnostics: ReviewDiagnostics): string {
	const { reason = "sdk_error", turns, maxTurns, durationSeconds } = diagnostics, parts: string[] = [];
	const shown = reason === "max_turns" && maxTurns !== undefined ? Math.min(turns ?? maxTurns, maxTurns) : turns;
	if (shown !== undefined) parts.push(maxTurns !== undefined && shown <= maxTurns ? `${shown} de ${maxTurns} turnos` : `${shown} ${shown === 1 ? "turno" : "turnos"}`);
	if (durationSeconds !== undefined) parts.push(`${durationSeconds} s`);
	return `${label}: ${reason}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}
