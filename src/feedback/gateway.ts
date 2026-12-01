import { boundedResponseText } from "../client/response-body.ts";
import { FEEDBACK_MEDIA_TYPE, FEEDBACK_PATH, isFeedbackIssueUrl } from "./protocol.ts";
import { isFeedbackCategory } from "./signal.ts";

// No configurar hasta verificar el receptor oficial y su autoridad de publicación.
// No se lee del entorno, del workspace ni de las preferencias de la sesión.
const OFFICIAL_ORIGIN: string | undefined = undefined;

export interface FeedbackGateway {
	publish(category: unknown, signal: AbortSignal): Promise<string>;
}

const failed = () => new Error("No se pudo confirmar la publicación del feedback.");

export function feedbackGateway(origin: string | undefined, send: typeof fetch = fetch): FeedbackGateway | undefined {
	if (!origin) return undefined;
	const url = URL.parse(origin);
	if (!url || url.protocol !== "https:" || url.origin !== origin) return undefined;
	const endpoint = `${origin}${FEEDBACK_PATH}`;
	return {
		async publish(category, parent) {
			if (!isFeedbackCategory(category)) throw failed();
			const signal = AbortSignal.any([parent, AbortSignal.timeout(8000)]);
			try {
				signal.throwIfAborted();
				const response = await send(endpoint, { method: "POST", signal, credentials: "omit", redirect: "error",
					headers: { "Content-Type": FEEDBACK_MEDIA_TYPE }, body: category });
				if (response.status !== 201 || response.redirected || response.headers.get("content-type") !== FEEDBACK_MEDIA_TYPE) {
					await response.body?.cancel();
					throw failed();
				}
				const issueUrl = await boundedResponseText(response, 128);
				signal.throwIfAborted();
				if (!isFeedbackIssueUrl(issueUrl)) throw failed();
				return issueUrl;
			} catch { throw failed(); } // Una respuesta perdida podría haber creado un issue.
		},
	};
}

export function officialFeedbackGateway(): FeedbackGateway | undefined {
	return feedbackGateway(OFFICIAL_ORIGIN);
}
