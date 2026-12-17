/**
 * Model providers for tests that need no key and no network: `scriptedModel` plays back the turns you
 * script, in order, and `functionModel` answers every call from one function of the request. Both
 * record a snapshot of every request, so a test can check what the model was shown.
 */
import type { Modality, ModelProvider, ModelRequest, ModelResponse } from "../types.js";
/** What a scripted turn returns: a `ModelResponse` whose `content` may be left out (it defaults to `""`). */
export type ScriptedReply = Omit<ModelResponse, "content"> & {
    readonly content?: ModelResponse["content"];
};
/** Context passed to a turn function. */
export interface ScriptedCallContext {
    /** The 1-based number of this model call. */
    readonly call: number;
}
/** A turn function: reads the request (for example the tool results the runtime just sent back) and returns the reply. */
export type ScriptedTurnFunction = (request: ModelRequest, context: ScriptedCallContext) => ScriptedReply | string | Error | Promise<ScriptedReply | string | Error>;
/**
 * One scripted model call: a reply, a string (shorthand for `{ content }`), an Error (thrown, to simulate a
 * failing provider), or a function of the request that returns any of those.
 */
export type ScriptedTurn = ScriptedReply | string | Error | ScriptedTurnFunction;
/** The options both scripted providers share. */
interface ScriptedProviderOptions {
    /**
     * Add a `stream()` method that yields the reply as word deltas, then its tool calls, then a completed
     * event. It is opt-in because the runtime prefers `stream()` whenever a provider has one.
     *
     * @default false
     */
    readonly stream?: boolean;
    /**
     * The modalities the provider accepts.
     *
     * @default ["text"]
     */
    readonly supports?: readonly Modality[];
}
/** Any other `ModelProvider` field, such as `billing` or `capabilities`, copied onto the provider as is. */
type ExtraProviderFields = Partial<Omit<ModelProvider, "id" | "supports" | "generate" | "stream">>;
/** Options for {@link scriptedModel}. Any other `ModelProvider` field (for example `billing`) is copied onto the provider as is. */
export type ScriptedModelOptions = ScriptedProviderOptions & ExtraProviderFields & {
    /**
     * The provider id. An agent selects the provider with `model: provider.id`.
     *
     * @default "scripted"
     */
    readonly id?: string;
    /** One entry per model call, in order. At least one. */
    readonly turns: readonly ScriptedTurn[];
};
/** Options for {@link functionModel}. Any other `ModelProvider` field is copied onto the provider as is. */
export type FunctionModelOptions = ScriptedProviderOptions & ExtraProviderFields & {
    /**
     * The provider id. An agent selects the provider with `model: provider.id`.
     *
     * @default "function"
     */
    readonly id?: string;
    /** Answers every model call; the same return forms as a {@link ScriptedTurn} function. Throw to fail the call. */
    readonly respond: ScriptedTurnFunction;
};
/** A provider that records what it was asked. */
export interface ScriptedModel extends ModelProvider {
    /** A snapshot of every request in call order; `messages` and `tools` are copied when the call is made. */
    readonly requests: readonly ModelRequest[];
    /** How many times the runtime has called this model. */
    readonly calls: number;
}
/**
 * A model that plays back scripted turns in order and records every request.
 *
 * Each call takes the next entry of `turns`. The provider keeps a snapshot of every request on
 * `requests` (the runtime keeps appending to its message list after the call, so the snapshot is what
 * the model actually saw) and throws a clear error when the run asks for more calls than you scripted.
 */
export declare function scriptedModel(options: ScriptedModelOptions): ScriptedModel;
/**
 * A model whose every reply comes from one function of the request. It never runs out, and records every
 * request the way {@link scriptedModel} does.
 */
export declare function functionModel(options: FunctionModelOptions): ScriptedModel;
interface ScriptedProviderOptions {
    /**
     * Milliseconds to wait before yielding each `model.stream.delta` event when `stream` is `true`, so a
     * demo shows incremental streaming. Tool-call and completed events are not delayed, and an aborted
     * `request.signal` stops the wait promptly. Omit or set `0` for no timer.
     *
     * @default 0
     */
    readonly streamDelayMs?: number;
}
export {};
//# sourceMappingURL=scripted-model.d.ts.map