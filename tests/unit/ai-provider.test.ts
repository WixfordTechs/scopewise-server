import { describe, expect, it, vi } from "vitest";
import { AiProviderError, OpenAiCompatibleProvider } from "@modules/ai/ai-provider.js";
import { ProviderEvaluator, parseFeatures, scoreCase } from "@modules/ai/ai-provider-evaluator.js";
import type { AiGoldenCaseDoc } from "@modules/ai/models/ai-golden-case.model.js";

const reply = (content: string, status = 200) =>
    new Response(
        JSON.stringify({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status },
    );

const provider = (fetchImpl: typeof fetch) =>
    new OpenAiCompatibleProvider({
        baseUrl: "https://ai.example.test/v1/",
        apiKey: "secret-key",
        defaultModel: "model-a",
        timeoutMs: 1000,
        fetchImpl,
    });

describe("OpenAI-compatible provider", () => {
    it("posts to chat/completions with the key, the model asked for and a token cap", async () => {
        const fetchMock = vi.fn().mockResolvedValue(reply('{"features":[]}'));
        const result = await provider(fetchMock).chat({
            model: "model-b",
            system: "s",
            user: "u",
            maxTokens: 50,
            json: true,
        });
        expect(result).toEqual({ text: '{"features":[]}', promptTokens: 10, completionTokens: 5 });
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://ai.example.test/v1/chat/completions");
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer secret-key");
        const body = JSON.parse(init.body as string);
        expect(body).toMatchObject({
            model: "model-b",
            max_tokens: 50,
            response_format: { type: "json_object" },
        });
    });

    it("turns a refusal or a network failure into an error that holds neither key nor prompt", async () => {
        const refused = provider(vi.fn().mockResolvedValue(reply("x", 401)));
        await expect(
            refused.chat({ model: "m", system: "s", user: "private brief", maxTokens: 5 }),
        ).rejects.toThrow(/refused the request \(401\)/);
        const down = provider(
            vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED secret-key")),
        );
        const error = await down
            .chat({ model: "m", system: "s", user: "u", maxTokens: 5 })
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AiProviderError);
        expect((error as Error).message).not.toMatch(/secret-key/);
    });
});

describe("feature mapping score", () => {
    it("keeps only keys that exist in the library and tolerates a code fence", () => {
        const allowed = new Set(["login", "payments"]);
        expect(
            parseFeatures('```json\n{"features":["login","made-up","login"]}\n```', allowed),
        ).toEqual(["login"]);
        expect(parseFeatures("not json", allowed)).toEqual([]);
    });

    it("scores precision and recall per case", () => {
        expect(scoreCase(["a", "b"], ["a", "c"])).toMatchObject({
            precision: 0.5,
            recall: 0.5,
            hits: 1,
        });
        expect(scoreCase([], [])).toMatchObject({ recall: 1 });
    });
});

describe("provider evaluator", () => {
    const cases = [
        {
            number: 1,
            brief: "An online shop with login and card payments",
            expectedFeatures: ["login", "payments"],
        },
        { number: 2, brief: "A blog", expectedFeatures: ["posts"] },
    ] as unknown as AiGoldenCaseDoc[];
    const config = {
        prompt: "p-1",
        primary: "model-a",
        fallback: "model-b",
        routing: [],
        version: 3,
    };
    const library = async () => [
        { key: "login", name: "Login" },
        { key: "payments", name: "Payments" },
        { key: "posts", name: "Posts" },
    ];

    it("scores a run, passes cases at the live gate, and meters every call", async () => {
        const usage = { record: vi.fn().mockResolvedValue(undefined) };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(reply('{"features":["login","payments"]}'))
            .mockResolvedValueOnce(reply('{"features":["login"]}'));
        const evaluator = new ProviderEvaluator(provider(fetchMock), library, usage);
        const outcome = await evaluator.evaluate(config, cases);
        expect(outcome.results).toEqual([
            { number: 1, passed: true },
            { number: 2, passed: false },
        ]);
        expect(outcome.precision).toBeCloseTo(66.7, 0);
        expect(outcome.recall).toBeCloseTo(66.7, 0);
        expect(usage.record).toHaveBeenCalledTimes(2);
        expect(usage.record).toHaveBeenCalledWith(
            expect.objectContaining({ configVersion: 3, ok: true }),
        );
    });

    it("falls back to the fallback model when the primary fails", async () => {
        const usage = { record: vi.fn().mockResolvedValue(undefined) };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(reply("x", 500))
            .mockResolvedValueOnce(reply('{"features":["posts"]}'));
        const evaluator = new ProviderEvaluator(provider(fetchMock), library, usage);
        const outcome = await evaluator.evaluate(config, [cases[1]!]);
        expect(outcome.results).toEqual([{ number: 2, passed: true }]);
        const models = fetchMock.mock.calls.map(
            (c) => JSON.parse((c[1] as RequestInit).body as string).model,
        );
        expect(models).toEqual(["model-a", "model-b"]);
    });
});
