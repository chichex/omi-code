// Frontera Pi: streamSimple normaliza sólo este contexto, sin crear Agent/AgentSession ni cargar settings.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DevelopmentSession } from "./development-session.ts";
import { profileModelKey, type ProfileThinking } from "../harness/model-profiles.ts";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { LOCAL_REVIEW_MAX_TOKENS, localReviewModelBlock, type LocalReviewCall } from "../harness/lifecycle-local-review.ts";
// Con effort, pensar y responder comparten el tope de salida: se agranda hasta lo que el modelo admita, sin bajar del
// tope de siempre (el que ya se mandaba sin effort, aun a un modelo de salida más corta).
const REASONING_MAX_TOKENS = 16384;
/** El revisor de un intento: modelo, effort que fija el perfil (si fija alguno) y el tope de salida que reserva. */
export interface LocalReviewer { model: NonNullable<ExtensionContext["model"]>; thinking: ProfileThinking | undefined; maxTokens: number }
export function localReviewer(session: DevelopmentSession, ctx: ExtensionContext): LocalReviewer {
 const { model, thinking } = session.isolatedTarget(ctx, "reviewLocal");
 if (!model) throw new Error("Review local: elegí un modelo autenticado");
 const blocked = localReviewModelBlock({ provider: model.provider, id: model.id, contextWindow: model.contextWindow });
 if (blocked) throw new Error(`Review local · ${profileModelKey(model)}: ${blocked}`);
 const reasoning = thinking && thinking !== "off" ? thinking : undefined;
 const maxTokens = reasoning ? Math.max(LOCAL_REVIEW_MAX_TOKENS, model.maxTokens > 0 ? Math.min(REASONING_MAX_TOKENS, model.maxTokens) : REASONING_MAX_TOKENS) : LOCAL_REVIEW_MAX_TOKENS;
 return { model, thinking: reasoning, maxTokens };
}
interface ReviewRegistry<TModel> { streamSimple: (model: TModel, context: Context, options: SimpleStreamOptions) => { result: () => Promise<unknown> } }
/** Sin effort explícito la llamada es la de siempre: no se manda `reasoning`. */
export function createLocalReviewCall<TModel>(registry: ReviewRegistry<TModel>, model: TModel, thinking?: ProfileThinking): LocalReviewCall {
 const blocked = localReviewModelBlock(model); if (blocked) throw new Error(blocked);
 return (context, options) => registry.streamSimple(model, context, { ...options, ...(thinking && thinking !== "off" ? { reasoning: thinking } : {}), cacheRetention: "none", toolChoice: "none" }).result();
}
