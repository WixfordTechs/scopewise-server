import { env } from "@config/env.js";

export interface AiChatRequest {
    readonly model: string;
    readonly system: string;
    readonly user: string;
    /** Hard stop on the reply length. */
    readonly maxTokens: number;
    /** Ask for a JSON object reply. */
    readonly json?: boolean;
}

export interface AiChatReply {
    readonly text: string;
    readonly promptTokens: number;
    readonly completionTokens: number;
}

/** A chat model behind an HTTP API. The only provider-specific code in the server. */
export interface AiProvider {
    readonly configured: boolean;
    /** The default model name from the environment, if any. */
    readonly defaultModel: string | null;
    chat(request: AiChatRequest): Promise<AiChatReply>;
}

export class AiProviderError extends Error {
    constructor(
        message: string,
        public readonly status: number | null = null,
    ) {
        super(message);
        this.name = "AiProviderError";
    }
}

export interface OpenAiCompatibleOptions {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly defaultModel: string | null;
    readonly timeoutMs: number;
    readonly fetchImpl?: typeof fetch;
}

/**
 * Any provider that speaks the OpenAI chat-completions shape (DeepSeek, OpenAI, OpenRouter, a local server…).
 * Address, key and model come from the environment; nothing here names a vendor.
 */
export class OpenAiCompatibleProvider implements AiProvider {
    public readonly configured = true;

    constructor(private readonly options: OpenAiCompatibleOptions) {}

    public get defaultModel(): string | null {
        return this.options.defaultModel;
    }

    public async chat(request: AiChatRequest): Promise<AiChatReply> {
        const call = this.options.fetchImpl ?? fetch;
        const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
        let response: Response;
        try {
            response = await call(url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.options.apiKey}`,
                },
                body: JSON.stringify({
                    model: request.model,
                    temperature: 0,
                    max_tokens: request.maxTokens,
                    ...(request.json ? { response_format: { type: "json_object" } } : {}),
                    messages: [
                        { role: "system", content: request.system },
                        { role: "user", content: request.user },
                    ],
                }),
                signal: AbortSignal.timeout(this.options.timeoutMs),
            });
        } catch (error) {
            // The message never carries the key or the prompt.
            throw new AiProviderError(
                error instanceof Error && error.name === "TimeoutError"
                    ? "The AI provider did not answer in time."
                    : "The AI provider could not be reached.",
            );
        }
        if (!response.ok) {
            throw new AiProviderError(
                `The AI provider refused the request (${response.status}).`,
                response.status,
            );
        }
        const body = (await response.json().catch(() => null)) as {
            choices?: { message?: { content?: string | null } }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
        } | null;
        const text = body?.choices?.[0]?.message?.content;
        if (typeof text !== "string" || text.length === 0) {
            throw new AiProviderError("The AI provider returned an empty answer.");
        }
        return {
            text,
            promptTokens: body?.usage?.prompt_tokens ?? 0,
            completionTokens: body?.usage?.completion_tokens ?? 0,
        };
    }
}

export const unconfiguredProvider: AiProvider = {
    configured: false,
    defaultModel: null,
    chat: () => Promise.reject(new AiProviderError("No AI provider is configured.")),
};

/** The provider the environment describes, or none. */
export const providerFromEnv = (): AiProvider =>
    env.AI_BASE_URL && env.AI_API_KEY
        ? new OpenAiCompatibleProvider({
              baseUrl: env.AI_BASE_URL,
              apiKey: env.AI_API_KEY,
              defaultModel: env.AI_MODEL ?? null,
              timeoutMs: env.AI_TIMEOUT_MS,
          })
        : unconfiguredProvider;
