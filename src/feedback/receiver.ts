import { FEEDBACK_MEDIA_TYPE, FEEDBACK_PATH, FEEDBACK_REPO, FEEDBACK_REPO_ID, isFeedbackIssueUrl } from "./protocol.ts";
import { feedbackReport, isFeedbackCategory, type FeedbackCategory } from "./signal.ts";

const TARGET = Object.freeze({ id: FEEDBACK_REPO_ID, name: FEEDBACK_REPO, visibility: "PUBLIC" as const });
type FeedbackReport = NonNullable<ReturnType<typeof feedbackReport>>;

export interface FeedbackReceiverPorts {
	/** Atomically apply admission and the shared global and per-category attempt limits. */
	reserve?(category: FeedbackCategory, signal: AbortSignal): Promise<boolean>;
	/** Must enforce the target and its public visibility at the write, not just in a preflight. */
	createPublicIssue?(target: typeof TARGET, report: FeedbackReport, signal: AbortSignal): Promise<unknown>;
}

const MAX_CATEGORY_BYTES = 16;
const empty = (status: number, headers?: Record<string, string>) => new Response(null, headers ? { status, headers } : { status });

async function readCategory(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<FeedbackCategory | 400 | 413> {
	if (!body) return 400;
	signal.throwIfAborted();
	const reader = body.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const bytes = new Uint8Array(MAX_CATEGORY_BYTES);
		let length = 0;
		while (true) {
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) break;
			if (chunk.value.byteLength > bytes.length - length) return 413;
			bytes.set(chunk.value, length);
			length += chunk.value.byteLength;
		}
		const category = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
		return isFeedbackCategory(category) ? category : 400;
	} catch (error) {
		if (signal.aborted) throw error;
		return 400;
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

/** Un manejador, no un servidor desplegable: no conecta puertos de producción por defecto. */
export function feedbackReceiver({ reserve, createPublicIssue }: FeedbackReceiverPorts = {}) {
	return async (request: Request): Promise<Response> => {
		const reject = (status: number, headers?: Record<string, string>) => {
			void request.body?.cancel().catch(() => {});
			return empty(status, headers);
		};
		const url = new URL(request.url);
		if (url.protocol !== "https:" || url.href !== `${url.origin}${FEEDBACK_PATH}`) return reject(404);
		if (request.method !== "POST") return reject(405, { Allow: "POST" });
		if (request.headers.get("content-type") !== FEEDBACK_MEDIA_TYPE || request.headers.has("content-encoding")) return reject(415);
		if (!reserve || !createPublicIssue) return reject(503);

		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
		let report: FeedbackReport;
		try {
			const category = await readCategory(request.body, signal);
			if (typeof category === "number") return empty(category);
			const fixed = feedbackReport(category);
			if (!fixed) return empty(400);
			signal.throwIfAborted();
			if (await reserve(category, signal) !== true) return empty(429);
			signal.throwIfAborted();
			report = fixed;
		} catch { return reject(503); }

		try {
			// El puerto debe imponer la identidad y visibilidad al escribir. Una URL válida no las demuestra.
			const issueUrl = await createPublicIssue(TARGET, report, signal);
			if (signal.aborted || !isFeedbackIssueUrl(issueUrl)) return empty(502);
			return new Response(issueUrl, { status: 201, headers: { "Content-Type": FEEDBACK_MEDIA_TYPE } });
		} catch { return empty(502); } // La reserva queda consumida: el issue pudo haberse creado.
	};
}
