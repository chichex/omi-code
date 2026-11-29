// Frontera Pi: streamSimple normaliza sólo este contexto, sin crear Agent/AgentSession ni cargar settings.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DevelopmentSession } from "./development-session.ts";
import { profileModelKey } from "../harness/model-profiles.ts";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { localReviewModelBlock, type LocalReviewCall } from "../harness/lifecycle-local-review.ts";
export function localReviewModel(session: DevelopmentSession, ctx: ExtensionContext) {
 const model = session.isolatedModel(ctx, "reviewLocal");
 if (!model) throw new Error("Review local: elegí un modelo autenticado");
 const blocked = localReviewModelBlock({ provider: model.provider, id: model.id, contextWindow: model.contextWindow });
 if (blocked) throw new Error(`Review local · ${profileModelKey(model)}: ${blocked}`);
 return model;
}
interface ReviewRegistry<TModel> { streamSimple: (model: TModel, context: Context, options: SimpleStreamOptions) => { result: () => Promise<unknown> } }
export function createLocalReviewCall<TModel>(registry: ReviewRegistry<TModel>, model: TModel): LocalReviewCall {
 const blocked = localReviewModelBlock(model); if (blocked) throw new Error(blocked);
 return (context, options) => registry.streamSimple(model, context, { ...options, cacheRetention: "none", toolChoice: "none" }).result();
}
