/**
 * Profile hooks: which architecture profile a model or conversation selects, from the built-in table and the owner's
 * overrides, with local facts. Profiles never load a model or contact a provider.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentState, ConversationId } from "@earendil-works/pi-durable";
import type { ModelLike, ProfileSelection, Profiles } from "../profiles/store.ts";
import type { ConversationState } from "./state.ts";

export interface ProfilesContext {
    state: ConversationState;
    profiles: Profiles;
    models(): ModelRuntime | undefined;
    agentState(id: ConversationId): Promise<AgentState | undefined>;
}

export class ProfileSelections {
    readonly #ctx: ProfilesContext;

    constructor(ctx: ProfilesContext) {
        this.#ctx = ctx;
    }

    /** The local profile facts for a model object, through the profile table and its overrides. */
    ofModel(model: ModelLike): ProfileSelection {
        return this.#ctx.profiles.selectForModel({
            provider: model.provider,
            id: model.id,
            ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
            ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
            ...(model.baseUrl === undefined ? {} : { baseUrl: model.baseUrl }),
            ...(model.api === undefined ? {} : { api: model.api }),
        });
    }

    /** The profile of a conversation from the loaded agent state; default when it has no loaded model. */
    ofConversation(id: ConversationId): ProfileSelection {
        const ref = this.#ctx.state.agentOf(id)?.model;
        const models = this.#ctx.models();
        const model =
            ref === undefined || models === undefined
                ? undefined
                : models.getModel(ref.provider, ref.modelId);

        return model === undefined ? this.#ctx.profiles.defaultSelection() : this.ofModel(model);
    }

    /** The active profile for `provider/modelId` (or a bare id), with local facts and the reason for the choice. */
    forSpec(spec: string): ProfileSelection {
        const trimmed = spec.trim();
        const slash = trimmed.indexOf("/");
        const models = this.#ctx.models();
        const model =
            slash > 0 && models !== undefined
                ? models.getModel(trimmed.slice(0, slash), trimmed.slice(slash + 1))
                : undefined;

        return model === undefined
            ? this.#ctx.profiles.selectForSpec(trimmed)
            : this.ofModel(model);
    }

    /** The active profile for a conversation's current model; never loads a model or contacts a provider. */
    async forConversation(conversationId: ConversationId): Promise<ProfileSelection> {
        const ref = (await this.#ctx.agentState(conversationId))?.model;
        const models = this.#ctx.models();
        const model =
            ref === undefined || models === undefined
                ? undefined
                : models.getModel(ref.provider, ref.modelId);

        return model === undefined ? this.#ctx.profiles.defaultSelection() : this.ofModel(model);
    }
}
