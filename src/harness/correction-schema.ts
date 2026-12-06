// Rondas de código post-PR y solicitud push fija. Datos host, nunca comandos o aprobaciones del modelo.
import { Type, type Static } from "typebox";
const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1, maxLength: 256 });
const sha = Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const CorrectionProposalSchema = Type.Object({ operationId: text, findingIds: Type.Array(text, { minItems: 1, maxItems: 1000, uniqueItems: true }),
 // decided: OMI decidió corregir sola porque Foundations dice Dudas = decidir solo (#115); exige su autoridad host.
 scope: Type.Object({ source: Type.Enum(["person", "policy", "decided"]), scopeHash: hash, withinScope: Type.Boolean(), risk: Type.Enum(["low", "high", "unknown"]), authorityHash: Type.Optional(hash) }, closed), at: text }, closed);
/** Lo que el corrector declaró de cada hallazgo de la ronda al marcar verified. refuted lleva su motivo. Es su palabra, no
 * evidencia: el host nunca lo convierte en refuted-with-evidence. */
export const DeclaredFindingSchema = Type.Object({ id: text, disposition: Type.Enum(["corrected", "refuted"]), reason: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, pattern: "\\S" })) }, closed);
export type DeclaredFinding = Static<typeof DeclaredFindingSchema>;
const fields = { operationId: text, subjectId: text, findings: Type.Array(Type.Object({ id: text, hash, sequence: Type.Integer({ minimum: 1 }), dispositionSequence: Type.Integer({ minimum: 1 }) }, closed), { minItems: 1, maxItems: 1000 }),
 startHead: sha, startFingerprint: hash, scopeHash: hash, scopeSource: Type.Enum(["person", "policy", "decided"]), authorityHash: Type.Optional(hash), evidenceOffset: Type.Integer({ minimum: 0, maximum: 1000 }), reviewOffset: Type.Integer({ minimum: 0, maximum: 100 }), at: text,
 // Opcional: una ronda guardada por una versión anterior no lo tiene y se cierra como antes, con todo corregido.
 declared: Type.Optional(Type.Array(DeclaredFindingSchema, { minItems: 1, maxItems: 1000 })) };
const verified = { stepId: text, newSubjectId: text, head: sha, fingerprint: hash };
export const CorrectionRoundSchema = Type.Union([
 Type.Object({ ...fields, status: Type.Literal("planned") }, closed),
 Type.Object({ ...fields, stepId: text, status: Type.Literal("coding") }, closed),
 Type.Object({ ...fields, stepId: text, status: Type.Literal("failed"), failedHead: sha, failedFingerprint: hash, reason: text }, closed),
 Type.Object({ ...fields, ...verified, status: Type.Literal("verified") }, closed),
 Type.Object({ ...fields, ...verified, pushOperationId: text, status: Type.Literal("pushed") }, closed),
]);
export type CorrectionRound = Static<typeof CorrectionRoundSchema>;
export const CorrectionPushRequestSchema = Type.Object({ repo: text, pr: Type.Integer({ minimum: 1 }), branch: text, base: text, beforeHead: sha, head: sha, fingerprint: hash, correctionId: text, correlationId: text }, closed);
export type CorrectionPushRequest = Static<typeof CorrectionPushRequestSchema>;
