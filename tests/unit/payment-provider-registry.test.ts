import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
    PaymentInitiationResult,
    PaymentProvider,
    PaymentProviderCapabilities,
    PaymentVerificationResult,
} from "@modules/money/services/payment-provider.js";
import {
    PaymentProviderRegistry,
    setPaymentProviderForTests,
    activePaymentProviderRegistry,
} from "@modules/money/services/payment-provider-registry.js";
import type { PaymentEnvironment, PaymentProviderId } from "@modules/money/payment.constants.js";

const capabilities: PaymentProviderCapabilities = {
    initiation: true,
    verification: true,
    cancellation: false,
    webhooks: false,
    currencies: ["BDT"],
    sandboxOnly: true,
};

const fakeProvider = (
    id: string,
    options: { configured?: boolean; environment?: PaymentEnvironment; displayName?: string } = {},
): PaymentProvider => ({
    id: id as PaymentProviderId,
    displayName: options.displayName ?? id,
    environment: options.environment ?? "sandbox",
    capabilities,
    isConfigured: () => options.configured ?? true,
    initiatePayment: async (input): Promise<PaymentInitiationResult> => ({
        providerOrderId: `${id}-${input.orderId}`,
        checkoutUrl: `https://${id}.example.test/checkout`,
    }),
    verifyPayment: async (input): Promise<PaymentVerificationResult> => ({
        status: "verified",
        providerOrderId: input.providerOrderId,
        orderId: input.orderId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        providerCode: "ok",
        providerTransactionId: null,
        paymentMethod: null,
    }),
});

describe("payment provider registry", () => {
    it("registers providers independently and rejects duplicate ids", () => {
        const registry = new PaymentProviderRegistry([fakeProvider("alpha")]);
        registry.register(fakeProvider("beta"));
        expect(registry.all().map((provider) => provider.id)).toEqual(["alpha", "beta"]);
        expect(() => registry.register(fakeProvider("alpha"))).toThrow(/already registered/i);
    });

    it("enables only configured providers and honours the configured enabled list", () => {
        const providers = [
            fakeProvider("alpha"),
            fakeProvider("beta", { configured: false }),
            fakeProvider("gamma"),
        ];
        expect(
            new PaymentProviderRegistry(providers, { enabledIds: [] })
                .enabled()
                .map((provider) => provider.id),
        ).toEqual(["alpha", "gamma"]);
        expect(
            new PaymentProviderRegistry(providers, { enabledIds: ["beta"] })
                .enabled()
                .map((provider) => provider.id),
        ).toEqual([]);
        expect(
            new PaymentProviderRegistry(providers, { enabledIds: ["gamma"] })
                .enabled()
                .map((provider) => provider.id),
        ).toEqual(["gamma"]);
    });

    it("picks the only enabled provider deterministically and fails safely when multiple have no default", () => {
        const single = new PaymentProviderRegistry([fakeProvider("alpha")], {
            enabledIds: [],
            defaultId: null,
        });
        expect(single.defaultProvider()?.id).toBe("alpha");
        expect(single.resolveForInitiation()).toMatchObject({
            ok: true,
            provider: { id: "alpha" },
        });

        const multiple = new PaymentProviderRegistry(
            [fakeProvider("alpha"), fakeProvider("beta")],
            { enabledIds: [], defaultId: null },
        );
        expect(multiple.defaultProvider()).toBeNull();
        expect(multiple.resolveForInitiation()).toEqual({ ok: false, reason: "ambiguous_default" });
        expect(multiple.resolveForInitiation("alpha")).toMatchObject({
            ok: true,
            provider: { id: "alpha" },
        });
    });

    it("selects the explicit default and exposes deterministic summaries", () => {
        const registry = new PaymentProviderRegistry(
            [
                fakeProvider("alpha", { displayName: "Alpha Pay" }),
                fakeProvider("beta", { displayName: "Beta Pay" }),
            ],
            { enabledIds: [], defaultId: "beta" },
        );
        expect(registry.defaultProvider()?.id).toBe("beta");
        expect(registry.resolveForInitiation()).toMatchObject({
            ok: true,
            provider: { id: "beta" },
        });
        expect(registry.summaries()).toMatchObject([
            { id: "alpha", isDefault: false, capabilities },
            { id: "beta", isDefault: true, capabilities },
        ]);
    });

    it("rejects unknown, disabled and unconfigured requested providers safely", () => {
        const registry = new PaymentProviderRegistry(
            [
                fakeProvider("alpha"),
                fakeProvider("beta", { configured: false }),
                fakeProvider("gamma"),
            ],
            { enabledIds: ["alpha", "beta"], defaultId: "alpha" },
        );
        expect(registry.resolveForInitiation("unknown")).toEqual({
            ok: false,
            reason: "unknown_provider",
        });
        expect(registry.resolveForInitiation("beta")).toEqual({
            ok: false,
            reason: "not_configured",
        });
        expect(registry.resolveForInitiation("gamma")).toEqual({
            ok: false,
            reason: "disabled_provider",
        });
        expect(
            new PaymentProviderRegistry([fakeProvider("alpha", { configured: false })], {
                enabledIds: [],
                defaultId: null,
            }).resolveForInitiation(),
        ).toEqual({ ok: false, reason: "no_provider" });
    });

    it("resolves an intent only through its stored provider and environment", () => {
        const registry = new PaymentProviderRegistry(
            [
                fakeProvider("alpha"),
                fakeProvider("beta", { environment: "live" }),
                fakeProvider("gamma", { configured: false }),
            ],
            { enabledIds: [], defaultId: "alpha" },
        );
        expect(registry.resolveForIntent("alpha", "sandbox")?.id).toBe("alpha");
        expect(registry.resolveForIntent("alpha", "live")).toBeNull();
        expect(registry.resolveForIntent("beta", "sandbox")).toBeNull();
        expect(registry.resolveForIntent("gamma", "sandbox")).toBeNull();
        expect(registry.resolveForIntent("unknown", "sandbox")).toBeNull();
        // D-M14-01 is conditional on legal clearance and a partner contract, so a live adapter never resolves.
        expect(registry.resolveForIntent("beta", "live")).toBeNull();
    });

    it("never authorises a live-environment provider (D-M14-01 conditional approval)", () => {
        const liveCapabilities: PaymentProviderCapabilities = {
            ...capabilities,
            sandboxOnly: false,
        };
        const live: PaymentProvider = {
            ...fakeProvider("livepay", { environment: "live" }),
            capabilities: liveCapabilities,
        };
        const sandbox = fakeProvider("sandboxpay");

        const registry = new PaymentProviderRegistry([sandbox, live], {
            enabledIds: [],
            defaultId: null,
        });

        // Excluded from the enabled set, from summaries and from deterministic default selection.
        expect(registry.enabled().map((provider) => provider.id)).toEqual(["sandboxpay"]);
        expect(registry.defaultProvider()?.id).toBe("sandboxpay");
        expect(registry.summaries().map((summary) => summary.id)).toEqual(["sandboxpay"]);

        // A client asking for it, or a configuration defaulting to it, fails closed with a named reason.
        expect(registry.resolveForInitiation("livepay")).toEqual({
            ok: false,
            reason: "live_not_authorized",
        });
        const defaultedLive = new PaymentProviderRegistry([sandbox, live], {
            enabledIds: [],
            defaultId: "livepay",
        });
        expect(defaultedLive.resolveForInitiation()).toEqual({
            ok: false,
            reason: "live_not_authorized",
        });
        expect(defaultedLive.defaultProvider()).toBeNull();

        // A live intent cannot be verified either, even if one were somehow stored.
        expect(registry.resolveForIntent("livepay", "live")).toBeNull();
    });

    it("authorises a live provider only when the live gate names that exact provider", () => {
        const live = fakeProvider("livepay", { environment: "live" });
        const authorised = new PaymentProviderRegistry([live], {
            enabledIds: [],
            defaultId: null,
            liveAuthorizedIds: ["livepay"],
        });
        expect(authorised.enabled().map((provider) => provider.id)).toEqual(["livepay"]);
        expect(authorised.resolveForInitiation("livepay")).toMatchObject({ ok: true });

        const otherProvider = new PaymentProviderRegistry([live], {
            enabledIds: [],
            defaultId: null,
            liveAuthorizedIds: ["different"],
        });
        expect(otherProvider.enabled()).toEqual([]);
        expect(otherProvider.resolveForInitiation("livepay")).toEqual({
            ok: false,
            reason: "live_not_authorized",
        });
    });

    it("test override swaps the active registry and restores the built-in registry", () => {
        setPaymentProviderForTests(fakeProvider("fake"));
        expect(activePaymentProviderRegistry().defaultProvider()?.id).toBe("fake");
        setPaymentProviderForTests(null);
        expect(
            activePaymentProviderRegistry()
                .all()
                .map((provider) => provider.id),
        ).toContain("shurjopay");
    });

    it("core payment service and routes never import the ShurjoPay SDK or adapter directly", () => {
        const coreFiles = [
            "src/modules/money/services/payment-provider.ts",
            "src/modules/money/services/payment.service.ts",
            "src/modules/money/payment.schemas.ts",
            "src/modules/money/payment.constants.ts",
            "src/modules/marketplace/routes/market.customer.routes.ts",
            "src/modules/marketplace/market.endpoints.ts",
        ];
        for (const file of coreFiles) {
            const source = readFileSync(file, "utf8");
            expect(source, file).not.toMatch(/from\s+["']shurjopay["']/);
            expect(source, file).not.toMatch(/providers\/shurjopay/);
        }
        const provider = readFileSync("src/modules/money/providers/shurjopay.provider.ts", "utf8");
        expect(provider).toMatch(/from\s+["']shurjopay["']/);
    });

    it("keeps provider branching out of core and only the registry imports a concrete adapter", () => {
        const service = readFileSync("src/modules/money/services/payment.service.ts", "utf8");
        expect(service).not.toMatch(/shurjopay/i);
        expect(service).not.toMatch(/providers\/[a-z0-9_-]+\.provider/);
        expect(service).not.toMatch(/provider\s*===\s*["']/);

        const core = [
            "src/modules/money/services/payment.service.ts",
            "src/modules/money/services/payment-provider.ts",
            "src/modules/money/payment.schemas.ts",
            "src/modules/money/models/payment-intent.model.ts",
            "src/modules/marketplace/routes/market.customer.routes.ts",
            "src/modules/marketplace/market.endpoints.ts",
        ];
        for (const file of core) {
            const source = readFileSync(file, "utf8");
            expect(source, file).not.toMatch(/providers\/[a-z0-9_-]+\.provider/);
            expect(source, file).not.toMatch(/provider\s*===\s*["']shurjopay["']/);
            expect(source, file).not.toMatch(/\bsp_code\b|\.sp_code\b/);
        }

        const registry = readFileSync(
            "src/modules/money/services/payment-provider-registry.ts",
            "utf8",
        );
        const adapterImports = registry.match(/providers\/[a-z0-9_-]+\.provider/g) ?? [];
        expect(adapterImports).toEqual(["providers/shurjopay.provider"]);

        const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
            dependencies?: Record<string, string>;
        };
        expect(pkg.dependencies?.shurjopay).toBeDefined();
    });
});
