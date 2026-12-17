// Estado de un flujo de OMI Flow (#133): un archivo local por issue bajo el common-dir de Git, compartido por todos los
// worktrees del repo, con lock y revisión. La verdad del flujo vive acá; GitHub es un espejo. Cerrar OMI no pierde nada:
// `/omi-flow #N` lee este archivo y sigue donde estaba. Un pedido en texto o del chat todavía no tiene issue mientras corre
// `disambiguation`: su estado es provisorio (`issue.number` en 0, archivo `draft-<id>.json`) y pasa a `<N>.json` al crear el issue.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { codeIs, directories } from "./fs.ts";

const MAX_BYTES = 4 * 1024 * 1024;
const Text = (max: number) => Type.String({ maxLength: max });
const Sha = () => Type.String({ pattern: "^[a-f0-9]{40}([a-f0-9]{24})?$" });
const GateRunSchema = Type.Object({
	command: Text(2000), exitCode: Type.Union([Type.Integer(), Type.Null()]),
	outcome: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("interrupted")]), output: Text(12000), at: Text(64),
}, { additionalProperties: false });
export type GateRun = Static<typeof GateRunSchema>;
const Severity = Type.Union([Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low"), Type.Literal("unknown")]);
/** El comentario de una persona que originó un hallazgo. `key` es `<tipo>:<id>`, único en el flujo (ej.: «line:2001»); `thread`
 * es el comentario raíz del hilo de una línea del diff: a él se responde. */
const CommentSchema = Type.Object({
	key: Text(64), kind: Type.Union([Type.Literal("issue"), Type.Literal("pr"), Type.Literal("line"), Type.Literal("review"), Type.Literal("edit")]),
	id: Type.Integer({ minimum: 1 }), author: Text(100), thread: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
/** Cuántas inferencias guarda el estado, como mucho. */
export const MAX_INFERENCES = 12;
/** Cuántos caracteres tiene, como mucho, la cita con la que el pedido resuelve una inferencia (`resolution.quote`). */
export const QUOTE_MAX = 1000;
/** Algo que OMI tiene que suponer para hacer el pedido (Fase 4, `disambiguation`): `what` (qué se quiere) o `how` (cómo hacerlo), con su confianza
 * (0 a 100), las opciones que evaluó (la recomendada primero) y, ya resuelta, quién la resolvió (`person`: lo que contestó; `omi`: la recomendada; `request`: el pedido ya la respondía y OMI
 * comprobó la cita) y qué eligió. Un estado con `by: "request"` no lo lee una versión anterior de OMI. */
const InferenceSchema = Type.Object({
	id: Text(16), kind: Type.Union([Type.Literal("what"), Type.Literal("how")]), text: Text(1000), confidence: Type.Integer({ minimum: 0, maximum: 100 }),
	options: Type.Array(Type.Object({ label: Text(200), description: Text(600) }, { additionalProperties: false }), { minItems: 1, maxItems: 4 }),
	// `description`: lo que implicaba la opción elegida (con un label corto, «Sí», sin esto se pierde); una respuesta escrita por la persona no la tiene.
	// `quote`: con `by: "request"`, la frase del pedido que la responde, ya comprobada contra lo que vio el modelo, en una línea y con los secretos tapados; sólo vive en la resolución que justifica.
	resolution: Type.Optional(Type.Object({
		by: Type.Union([Type.Literal("person"), Type.Literal("omi"), Type.Literal("request")]), choice: Text(4000), description: Type.Optional(Text(600)), quote: Type.Optional(Text(QUOTE_MAX)),
	}, { additionalProperties: false })),
}, { additionalProperties: false });
export type Inference = Static<typeof InferenceSchema>;
/** El pedido que tomó `disambiguation` y lo que sacó de él: de dónde vino (`source`), el pedido tal cual (para un issue, su cuerpo sin la sección de OMI),
 * los comentarios del issue de personas con escritura que cuentan como parte del pedido, lo que devolvió la exploración, las inferencias y si
 * ya se publicó la sección de OMI en el issue. `omitted`: cuántos comentarios más antiguos del issue no entraron en `comments` (guarda los 100 más nuevos).
 * `created`: el issue que ya creó `gh` para un pedido sin issue, guardado apenas GitHub lo confirma: retomar lo reusa y no crea otro. */
const IntakeSchema = Type.Object({
	source: Type.Union([Type.Literal("text"), Type.Literal("issue"), Type.Literal("chat")]), request: Text(200000),
	comments: Type.Array(Type.Object({ id: Type.Integer({ minimum: 1 }), author: Text(100), text: Text(20000) }, { additionalProperties: false }), { maxItems: 100 }),
	omitted: Type.Optional(Type.Integer({ minimum: 1 })), created: Type.Optional(Type.Object({ number: Type.Integer({ minimum: 1 }), url: Text(2048) }, { additionalProperties: false })),
	exploration: Type.Optional(Text(20000)), inferences: Type.Optional(Type.Array(InferenceSchema, { maxItems: MAX_INFERENCES })), published: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type Intake = Static<typeof IntakeSchema>;
/** Lo que decidió `triage`: con plan (`plan`) o sin plan, y por qué. `published`: la sección de OMI del issue ya lo dice. */
const TriageSchema = Type.Object({ plan: Type.Boolean(), reason: Text(1000), published: Type.Optional(Type.Literal(true)) }, { additionalProperties: false });
export type Triage = Static<typeof TriageSchema>;
/** Un hallazgo, de un lente (`source` es su id) o de una persona (`source: "persona"`, con `comment`). `lenses`: los lentes que lo
 * vieron, si el verificador (#150) juntó repetidos; `change`: la severidad que traían los lentes y por qué el verificador la cambió.
 * `outcome` es lo que se hizo con él; `replied` y `resolved`, lo que ya se publicó en GitHub. Un hallazgo de `pr` se ubica con `path` y `line`; uno de
 * `plan` (#177), con `at`: el paso o la sección del plan («Paso 3», «Tests»). */
const FindingSchema = Type.Object({
	id: Text(32), source: Text(80), severity: Severity, text: Text(4000),
	path: Type.Optional(Text(4096)), line: Type.Optional(Type.Integer({ minimum: 1 })), at: Type.Optional(Text(80)),
	lenses: Type.Optional(Type.Array(Text(80), { minItems: 1, maxItems: 20 })),
	change: Type.Optional(Type.Object({ from: Severity, why: Text(500) }, { additionalProperties: false })),
	comment: Type.Optional(CommentSchema),
	outcome: Type.Optional(Type.Object({ fixed: Type.Boolean(), note: Text(2000) }, { additionalProperties: false })),
	replied: Type.Optional(Type.Literal(true)), resolved: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
/** De qué es el comentario de una persona (#151): `pide` un cambio, `pregunta`, `informa` lo que ya pasó o `aprueba`. Lo clasifica el verificador. */
const CommentClassSchema = Type.Union([Type.Literal("pide"), Type.Literal("pregunta"), Type.Literal("informa"), Type.Literal("aprueba")]);
export type CommentClass = Static<typeof CommentClassSchema>;
/** Un comentario que el verificador clasificó como que no pide nada (informa o aprueba): no es un hallazgo y nadie le contesta, pero la ronda
 * lo lista con su autor, su link, un extracto (con los secretos tapados) y la clase, así un error del modelo se ve. */
const UnaskedSchema = Type.Object({ key: Text(64), author: Text(100), class: CommentClassSchema, excerpt: Text(300), url: Text(400) }, { additionalProperties: false });
export type Unasked = Static<typeof UnaskedSchema>;
/** Lo que el verificador (#150) descartó de la ronda: lo que el material contradice, con su motivo. No abre ronda. */
const DiscardedSchema = Type.Object({
	lenses: Type.Array(Text(80), { minItems: 1, maxItems: 20 }), severity: Severity, text: Text(4000),
	path: Type.Optional(Text(4096)), line: Type.Optional(Type.Integer({ minimum: 1 })), at: Type.Optional(Text(80)), reason: Text(500),
}, { additionalProperties: false });
/** Lo que una ronda de `pr` y una de `plan` guardan igual: los hallazgos, los lentes sin resultado, lo que descartó el verificador, los comentarios que no piden
 * nada y si el comentario de la ronda ya se publicó. */
const roundShared = {
	findings: Type.Array(FindingSchema, { maxItems: 500 }),
	missing: Type.Array(Type.Object({ lens: Text(80), reason: Text(500) }, { additionalProperties: false }), { maxItems: 50 }),
	discarded: Type.Optional(Type.Array(DiscardedSchema, { maxItems: 150 })), unverified: Type.Optional(Text(500)),
	unasked: Type.Optional(Type.Array(UnaskedSchema, { maxItems: 200 })),
	notes: Type.Optional(Type.Array(Type.Object({ lens: Text(80), text: Text(500) }, { additionalProperties: false }), { maxItems: 20 })),
	reviewed: Type.Optional(Type.Array(Text(80), { maxItems: 40 })),
	commented: Type.Optional(Type.Literal(true)), skipped: Type.Optional(Type.Literal(true)),
};
/** Una ronda de `pr`: revisar y, si no es la última, corregir. `commit` es el revisado. `stage` dice en qué parte quedó:
 * `review` (la persona ya dijo que sí y los lentes corren), `found` (hallazgos guardados; falta publicar el comentario y decidir),
 * `fixing` (corrige el Implementador), `fixed` (hay commit; falta empujarlo), `pushed` (falta el cuerpo y las respuestas) y
 * `done`. `skipped`: la persona respondió No a «¿Reviso el PR?». `discarded`: lo que descartó el verificador; `unverified`: por qué
 * el verificador no dio resultado, y los hallazgos van como los dieron los lentes; `unasked`: cuántos comentarios de personas clasificó
 * (#151) como que no piden nada (informan o aprueban), uno por uno: no son hallazgos y quedan en `handled`. `reviewed`: los lentes (de OMI o de workflow) que dieron resultado, aunque sea con
 * cero hallazgos: el comentario de la ronda cuenta lo que dejó cada uno. `notes`: lo que un lente de workflow (#174) dio por
 * válido pero la ronda tiene que decir, como que corrió con un workflow que no es el de la base fijada del flujo. */
const RoundSchema = Type.Object({
	number: Type.Integer({ minimum: 1 }), commit: Sha(),
	stage: Type.Union([Type.Literal("review"), Type.Literal("found"), Type.Literal("fixing"), Type.Literal("fixed"), Type.Literal("pushed"), Type.Literal("done")]),
	...roundShared,
	fix: Type.Optional(Type.Object({ sha: Sha(), message: Text(300), summary: Text(8000) }, { additionalProperties: false })),
}, { additionalProperties: false });
export type Finding = Static<typeof FindingSchema>;
export type Discarded = Static<typeof DiscardedSchema>;
export type Round = Static<typeof RoundSchema>;

/** Un paso o un test del plan (#177): los archivos que toca (o prueba) y qué se hace. */
const PlanItemSchema = Type.Object({ files: Type.Array(Text(300), { maxItems: 8 }), text: Text(2000) }, { additionalProperties: false });
export type PlanItem = Static<typeof PlanItemSchema>;
/** Una versión del plan que escribe el Planificador (`plan`, #177): sus pasos, sus tests y lo que decidió solo, con el porqué. Desde la v2 trae `change`: qué cambió (`summary`) y,
 * por cada hallazgo o comentario que lo motivó, de quién era (`from`: un lente o `@persona`) y qué se hizo (`text`). `comment`: el comentario «Plan vN» del issue, ya publicado.
 * `published`: la sección de OMI del issue ya muestra esta versión; `link`: la sección sólo enlaza al comentario porque el plan no entró en el cuerpo del issue. */
const PlanVersionSchema = Type.Object({
	number: Type.Integer({ minimum: 1 }),
	steps: Type.Array(PlanItemSchema, { minItems: 1, maxItems: 40 }), tests: Type.Array(PlanItemSchema, { minItems: 1, maxItems: 40 }), decisions: Type.Array(Text(1500), { maxItems: 30 }),
	change: Type.Optional(Type.Object({ summary: Text(500), notes: Type.Array(Type.Object({ from: Text(100), text: Text(2000) }, { additionalProperties: false }), { maxItems: 100 }) }, { additionalProperties: false })),
	comment: Type.Optional(Type.Object({ id: Type.Integer({ minimum: 1 }), url: Text(2048) }, { additionalProperties: false })),
	published: Type.Optional(Type.Literal(true)), link: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type PlanVersion = Static<typeof PlanVersionSchema>;
/** Una hora como la guarda `PlanRound.readAt`: ISO 8601 local con su desfase (ej.: «2026-12-13T19:30:05-03:00») y con los rangos de cada parte (mes 01-12, día 01-31, hora 00-23, minuto y segundo 00-59,
 * desfase hasta 14 h). El día se comprueba contra el mes en `isLocalIso`: un patrón no sabe que febrero no tiene 30. */
const LOCAL_ISO = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/;
/** La hora es una fecha que existe y tiene la forma de `LOCAL_ISO`. Ej.: «2026-12-13T19:30:05-03:00» sí; «2026-02-30T10:00:00Z» y «2026-12-13T24:00:00Z» no. */
export function isLocalIso(value: string): boolean {
	const found = LOCAL_ISO.exec(value);
	if (!found) return false;
	const last = new Date(0);
	last.setUTCFullYear(Number(found[1]), Number(found[2]), 0);
	return Number(found[3]) <= last.getUTCDate();
}
/** Una ronda de `plan`: los lentes revisan la versión `version` del plan y, si no es la última, el Planificador la corrige. `stage`: `review` (los lentes corren), `found` (hallazgos
 * guardados; falta publicar el comentario y decidir), `fixing` (corrige el Planificador), `fixed` (falta publicar la versión nueva, si salió, y responder) y `done`. `fixed`: la
 * versión que salió de esta ronda; sin ella, la ronda no cambió el plan. `readAt`: cuándo terminó OMI de leer los comentarios de personas de esta ronda, en hora local y con su desfase (ISO 8601, ej.:
 * «2026-12-13T19:30:05-03:00», validado con `LOCAL_ISO` y con tope de largo): es el corte, lo que llega después no entró en esta revisión y va en la próxima, y el comentario de la ronda lo muestra. Una ronda anterior a este campo no lo tiene. */
const PlanRoundSchema = Type.Object({
	number: Type.Integer({ minimum: 1 }), version: Type.Integer({ minimum: 1 }),
	stage: Type.Union([Type.Literal("review"), Type.Literal("found"), Type.Literal("fixing"), Type.Literal("fixed"), Type.Literal("done")]),
	...roundShared,
	fixed: Type.Optional(Type.Integer({ minimum: 2 })),
	readAt: Type.Optional(Type.String({ pattern: LOCAL_ISO.source, maxLength: 25 })),
}, { additionalProperties: false });
export type PlanRound = Static<typeof PlanRoundSchema>;
/** El plan del flujo (#177): sus versiones, en orden (la última es la vigente) y las rondas de revisión de `plan`. */
const PlanSchema = Type.Object({ versions: Type.Array(PlanVersionSchema, { minItems: 1, maxItems: 50 }), rounds: Type.Array(PlanRoundSchema, { maxItems: 50 }) }, { additionalProperties: false });
export type Plan = Static<typeof PlanSchema>;
const CiCheckSchema = Type.Object({
	key: Type.String({ minLength: 1 }), name: Text(200),
	rerun: Type.Optional(Type.Object({ url: Type.String({ minLength: 1 }), startedAt: Type.String() }, { additionalProperties: false })),
}, { additionalProperties: false });
export type CiCheck = Static<typeof CiCheckSchema>;
const StateSchema = Type.Object({
	version: Type.Literal(1), id: Text(64), revision: Type.Integer({ minimum: 0 }),
	repo: Type.String({ pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", maxLength: 200 }),
	/** `number` 0: todavía no hay issue (estado provisorio); `title` y `body` son los del pedido. */
	/** `cut`: cuántos caracteres del cuerpo del issue no entraron en `body` (la lectura guarda hasta 200 000): los modelos lo ven en la marca de corte del pedido. */
	issue: Type.Object({ number: Type.Integer({ minimum: 0 }), title: Text(2000), body: Text(200000), url: Text(2048), cut: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
	/** Lo que sacó `disambiguation` del pedido (ver `IntakeSchema`) y lo que decidió `triage`. */
	intake: Type.Optional(IntakeSchema), triage: Type.Optional(TriageSchema),
	/** Los archivos que el repo principal tenía sin commitear cuando arrancó un pedido sin issue: son los únicos que se llevan al worktree, que sale recién con el issue. */
	carry: Type.Optional(Type.Array(Text(4096), { maxItems: 2000 })),
	/** El commit de origin/main fijado al arrancar: base del worktree y de donde se leyó `.omi/flow.json`. */
	base: Type.Object({ commit: Sha() }, { additionalProperties: false }),
	/** El `.omi/flow.json` de la base, tal cual; null: no había y vale el default. */
	configFile: Type.Unknown(),
	mainRoot: Text(4096), commonDir: Text(4096), worktree: Text(4096), branch: Text(255),
	/** El worktree ya existe y recibió los cambios sin commitear del repo principal. */
	prepared: Type.Boolean(),
	status: Type.Union([Type.Literal("running"), Type.Literal("paused"), Type.Literal("done")]),
	/** El step actual y en qué parte está: `pending` todavía no arrancó (pide confirmación si auto es false); `working` ya
	 * arrancó: su agente trabaja, o OMI ya tiene el sí para mergear y no lo vuelve a pedir al retomar. */
	step: Text(64), stage: Type.Union([Type.Literal("pending"), Type.Literal("working")]),
	/** Por qué está pausado, o cómo terminó. */
	reason: Type.Optional(Text(4000)),
	/** El step con `auto: false` que ya tiene el sí de la persona (Sí, o el /omi-flow que lo pidió): retomarlo no pregunta. */
	approved: Type.Optional(Text(64)),
	/** La versión aceptada explícitamente en «¿Implemento este plan?», no el permiso genérico para avanzar. */
	approvedPlanVersion: Type.Optional(Type.Integer({ minimum: 1 })),
	attempts: Type.Integer({ minimum: 0 }),
	/** Los gates antes de tocar código y la última corrida al cerrar. */
	baseline: Type.Array(GateRunSchema, { maxItems: 20 }), gates: Type.Array(GateRunSchema, { maxItems: 20 }),
	/** Lo que dejaron el setup y los gates (los de antes de tocar código y los del cierre): no es del Implementador, no entra
	 * en el commit y no frena el borrado del worktree al terminar. */
	artifacts: Type.Optional(Type.Array(Text(4096), { maxItems: 2000 })),
	/** El commit revisado, el que mergea `merge`. `message` y `summary` son los de implementation (titulan el PR); `sha` avanza con
	 * cada corrección de una ronda de `pr`. */
	commit: Type.Optional(Type.Object({ sha: Sha(), message: Text(300), summary: Text(8000) }, { additionalProperties: false })),
	/** `closed`: el PR se cerró sin merge y el flujo terminó con eso. */
	pr: Type.Optional(Type.Object({ number: Type.Integer({ minimum: 1 }), url: Text(2048), closed: Type.Optional(Type.Literal(true)) }, { additionalProperties: false })),
	/** Las rondas de revisión de `pr`, en orden (#143). Sin lentes en `pr`, no hay. */
	rounds: Type.Optional(Type.Array(RoundSchema, { maxItems: 50 })),
	/** El plan que escribió `plan` y sus rondas (#177). Sin plan (el triage dijo «sin plan», o la persona lo salteó), no hay. */
	plan: Type.Optional(PlanSchema),
	/** Los comentarios de personas que ya entraron en una ronda (su `key`): no vuelven a contar. */
	handled: Type.Optional(Type.Array(Text(64), { maxItems: 5000 })),
	/** La clase que el verificador (#151) le dio a un comentario que todavía no entró en una ronda (lo que clasificó `merge`): la ronda siguiente
	 * no lo vuelve a clasificar. Al entrar en una ronda, deja de estar acá. */
	classified: Type.Optional(Type.Array(Type.Object({ key: Text(64), class: CommentClassSchema }, { additionalProperties: false }), { maxItems: 5000 })),
	/** El SHA para el que `merge` ya usó el reintento de CI. Se guarda antes de pedir el primer rerun. */
	ciRerunSha: Type.Optional(Sha()),
	/** Checks vistos del SHA revisado. `rerun` guarda la observación roja anterior al pedido, incluso si no se confirmó la escritura. */
	ciSeen: Type.Optional(Type.Object({ sha: Sha(), checks: Type.Array(CiCheckSchema) }, { additionalProperties: false })),
	/** El merge del PR: el commit que dejó en main y cuándo. Lo recibe `ship`. */
	merge: Type.Optional(Type.Object({ commit: Sha(), at: Text(64) }, { additionalProperties: false })),
	/** Lo que la persona escribió para el flujo (Sí, con una indicación, o mientras corría) y el step que lo recibe. `round`: la ronda de `pr`
	 * cuya corrección la recibió; si la corrección se retoma, se le vuelve a dar. */
	indications: Type.Array(Type.Object({ at: Text(64), step: Text(64), text: Text(8000), delivered: Type.Boolean(), round: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }), { maxItems: 100 }),
	skipped: Type.Array(Type.Object({ step: Text(64), reason: Text(500) }, { additionalProperties: false }), { maxItems: 20 }),
	/** Quién lo está corriendo: un solo proceso a la vez. */
	owner: Type.Optional(Type.Object({ pid: Type.Integer({ minimum: 1 }), hostname: Text(255), session: Text(200) }, { additionalProperties: false })),
	createdAt: Text(64), updatedAt: Text(64),
}, { additionalProperties: false });
export type FlowState = Static<typeof StateSchema>;

/** Todavía no hay issue: el estado es provisorio y su archivo se llama por su id. */
export const isDraft = (state: Pick<FlowState, "issue">): boolean => state.issue.number === 0;
/** Cómo se llama el flujo ante la persona: `#42`, o «nuevo» mientras no tiene issue. */
export const issueTag = (number: number): string => number > 0 ? `#${number}` : "nuevo";
/** Qué archivo guarda un estado: el número de su issue o, provisorio, su id. */
export type FlowKey = number | string;
export const keyOf = (state: Pick<FlowState, "issue" | "id">): FlowKey => isDraft(state) ? state.id : state.issue.number;
const keyMatches = (state: FlowState, key: FlowKey): boolean => typeof key === "number" ? state.issue.number === key : state.id === key && isDraft(state);
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FlowStateConflictError extends Error {
	constructor(message = "El flujo cambió en otra sesión; volvé a leerlo con /omi-flow status") { super(message); this.name = "FlowStateConflictError"; }
}

function assertCommonDir(commonDir: string): void {
	if (!isAbsolute(commonDir) || resolve(commonDir) !== commonDir || commonDir.includes("\0")) throw new Error("El common-dir de Git tiene que ser una ruta absoluta normalizada");
}
export function flowStatePath(commonDir: string, key: FlowKey): string {
	assertCommonDir(commonDir);
	if (typeof key === "string") {
		if (!DRAFT_ID.test(key)) throw new Error("Id de flujo inválido");
		return join(commonDir, "omi", "flow", `draft-${key}.json`);
	}
	if (!Number.isSafeInteger(key) || key < 1) throw new Error("Número de issue inválido");
	return join(commonDir, "omi", "flow", `${key}.json`);
}

export function parseFlowState(value: unknown): FlowState {
	if (!Value.Check(StateSchema, value)) throw new Error("Estado del flujo inválido; no se adivina nada: revisalo a mano");
	// El patrón de `readAt` no sabe cuántos días tiene cada mes: una fecha que no existe tampoco vale.
	if (value.plan?.rounds.some((round) => round.readAt !== undefined && !isLocalIso(round.readAt))) throw new Error("Estado del flujo inválido; no se adivina nada: revisalo a mano");
	return value;
}

/** Sin seguir symlinks y con tope de tamaño. undefined: no hay flujo para ese issue. */
export async function readFlowState(commonDir: string, issue: FlowKey): Promise<FlowState | undefined> {
	const path = flowStatePath(commonDir, issue);
	try {
		await directories(dirname(path), false);
		const entry = await lstat(path);
		if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_BYTES) throw new Error(`Estado del flujo inseguro: ${path}`);
		const raw = await readFile(path, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW });
		let value: unknown;
		try { value = JSON.parse(raw); } catch { throw new Error(`Estado del flujo ilegible: ${path}`); }
		const state = parseFlowState(value);
		if (!keyMatches(state, issue)) throw new Error("El estado del flujo pertenece a otro issue");
		return state;
	} catch (error) { if (codeIs(error, "ENOENT")) return undefined; throw error; }
}

// Un lock de un proceso de este host que ya no existe es de un OMI que se cortó a mitad de una escritura: se retira.
// Uno de otro host, o ilegible, no se toca.
async function takeLock(path: string): Promise<FileHandle> {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const lock = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			// Un lock vacío que nadie retira bloquearía el flujo: si no se puede escribir el dueño, se saca.
			try { await lock.writeFile(JSON.stringify({ pid: process.pid, hostname: hostname() })); }
			catch (error) { await lock.close().catch(() => {}); await unlink(path).catch(() => {}); throw error; }
			return lock;
		} catch (error) {
			if (!codeIs(error, "EEXIST") || attempt > 0) throw error instanceof Error && codeIs(error, "EEXIST") ? new FlowStateConflictError(`El flujo está bloqueado por otro proceso. Si no hay otro OMI activo, revisá ${path} y retiralo a mano.`) : error;
			let owner: unknown;
			try { owner = JSON.parse(await readFile(path, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW })); } catch { owner = undefined; }
			const pid = owner && typeof owner === "object" && "pid" in owner && typeof owner.pid === "number" ? owner.pid : undefined;
			const host = owner && typeof owner === "object" && "hostname" in owner ? owner.hostname : undefined;
			if (pid === undefined || host !== hostname() || processAlive(pid)) throw new FlowStateConflictError(`El flujo está bloqueado por otro proceso (pid ${pid ?? "?"}). Si no hay otro OMI activo, revisá ${path} y retiralo a mano.`);
			await unlink(path).catch((e: unknown) => { if (!codeIs(e, "ENOENT")) throw e; });
		}
	}
	throw new FlowStateConflictError();
}
export function processAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch (error) { return !codeIs(error, "ESRCH"); }
}
async function releaseLock(path: string, lock: FileHandle): Promise<void> {
	try {
		const owner = await lock.stat(), current = await lstat(path);
		if (owner.dev === current.dev && owner.ino === current.ino) await unlink(path);
	} catch (error) { if (!codeIs(error, "ENOENT")) throw error; }
	finally { await lock.close(); }
}

/** Escribe el estado nuevo si el vigente sigue en `expected` (undefined: todavía no existe). La revisión avanza una vez. */
export async function updateFlowState(commonDir: string, issue: FlowKey, expected: number | undefined, change: (current: FlowState | undefined) => FlowState): Promise<FlowState> {
	const path = flowStatePath(commonDir, issue), directory = dirname(path);
	await directories(directory, true);
	const lockPath = `${path}.lock`, lock = await takeLock(lockPath);
	let temp: string | undefined;
	try {
		const current = await readFlowState(commonDir, issue);
		if (expected === undefined ? current !== undefined : current?.revision !== expected) throw new FlowStateConflictError();
		const next = parseFlowState(JSON.parse(JSON.stringify(change(current === undefined ? undefined : structuredClone(current)))));
		if (!keyMatches(next, issue) || (current && next.id !== current.id)) throw new Error("No se reemplaza la identidad de un flujo");
		if (next.revision !== (current ? current.revision + 1 : 0)) throw new Error("La revisión del flujo avanza de a una");
		const serialized = `${JSON.stringify(next, null, 2)}\n`;
		if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error("El estado del flujo es demasiado grande");
		temp = join(directory, `.${typeof issue === "number" ? issue : "draft"}.${randomUUID()}.tmp`);
		const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		try { await file.writeFile(serialized); await file.sync(); } finally { await file.close(); }
		await rename(temp, path); temp = undefined;
		return next;
	} finally {
		try { if (temp) await unlink(temp); } finally { await releaseLock(lockPath, lock); }
	}
}

/** Borra el archivo provisorio de un flujo; uno que ya no está no es un error. */
export async function removeFlowDraft(commonDir: string, id: string): Promise<void> {
	await unlink(flowStatePath(commonDir, id)).catch((error: unknown) => { if (!codeIs(error, "ENOENT")) throw error; });
}

/** El flujo provisorio `draft` pasa a su archivo por issue (`<N>.json`, revisión 0) y el provisorio se borra. `next` es el mismo flujo, ya con su issue.
 * Si el archivo del issue ya existe no se pisa. Con un corte en el medio quedan los dos, y el del issue es el que vale. */
export async function promoteFlowState(commonDir: string, draft: FlowState, next: FlowState): Promise<FlowState> {
	if (!isDraft(draft) || isDraft(next) || next.id !== draft.id || next.revision !== 0) throw new Error("Un flujo provisorio pasa a su issue con la misma identidad y la revisión en 0");
	// Un corte entre guardar `<N>.json` y borrar el provisorio dejó los dos: retomar termina de pasarlo, sin pisar lo que ese flujo ya avanzó.
	const existing = await readFlowState(commonDir, next.issue.number);
	if (existing && existing.id !== draft.id) throw new Error(`El issue #${next.issue.number} ya tiene otro flujo`);
	const saved = existing ?? await updateFlowState(commonDir, next.issue.number, undefined, () => next);
	await removeFlowDraft(commonDir, draft.id);
	return saved;
}
