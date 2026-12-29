import { env } from "@config/env.js";
import type {
    PaymentEnvironment,
    PaymentProvider,
    PaymentProviderCapabilities,
} from "@modules/money/services/payment-provider.js";
import { shurjopaySandboxProvider } from "@modules/money/providers/shurjopay.provider.js";

export interface PaymentProviderSummary {
    readonly id: string;
    readonly displayName: string;
    readonly environment: PaymentEnvironment;
    readonly configured: boolean;
    readonly isDefault: boolean;
    readonly capabilities: PaymentProviderCapabilities;
}

export type ProviderResolution =
    | { readonly ok: true; readonly provider: PaymentProvider }
    | {
          readonly ok: false;
          readonly reason:
              | "no_provider"
              | "unknown_provider"
              | "disabled_provider"
              | "not_configured"
              | "ambiguous_default"
              | "live_not_authorized";
      };

/**
 * D-M14-01 (owner, 2026-12-29, option A, conditional): client funds are held and moved by a licensed
 * partner, and the approval says "written legal clearance and partner contract first". Until that partner
 * is named and its live adapter is added deliberately, a live-environment adapter is never authorised: it
 * is excluded from the enabled set and cannot resolve for initiation or for a stored intent. Sandbox
 * adapters keep working exactly as before. This is the single place the rule lives; no provider id is
 * named and nothing provider-specific is assumed.
 */
const isAuthorized = (provider: PaymentProvider): boolean => provider.environment === "sandbox";

export interface PaymentProviderRegistryOptions {
    readonly enabledIds?: readonly string[];
    readonly defaultId?: string | null;
}

/**
 * Configuration-driven provider registry.
 *
 * Adapters register independently. A provider is enabled when it is configured and, if
 * `PAYMENT_ENABLED_PROVIDERS` is non-empty, listed there. The default for new payments is explicit:
 * `PAYMENT_DEFAULT_PROVIDER` when set, or the only enabled provider when exactly one is available.
 * With multiple enabled providers and no explicit default, default initiation fails safely; a caller
 * may request any enabled provider explicitly without bypassing milestone eligibility or verification
 * rules (verification always resolves the provider stored on the intent).
 */
export class PaymentProviderRegistry {
    private readonly providers = new Map<string, PaymentProvider>();
    private readonly enabledIds: readonly string[];
    private readonly defaultId: string | null;

    constructor(
        providers: readonly PaymentProvider[] = [],
        options: PaymentProviderRegistryOptions = {},
    ) {
        this.enabledIds = options.enabledIds ?? env.PAYMENT_ENABLED_PROVIDERS;
        this.defaultId =
            options.defaultId === undefined
                ? (env.PAYMENT_DEFAULT_PROVIDER ?? null)
                : options.defaultId;
        for (const provider of providers) this.register(provider);
    }

    public register(provider: PaymentProvider): this {
        if (this.providers.has(provider.id)) {
            throw new Error(`Payment provider already registered: ${provider.id}`);
        }
        this.providers.set(provider.id, provider);
        return this;
    }

    public get(id: string): PaymentProvider | undefined {
        return this.providers.get(id);
    }

    public all(): readonly PaymentProvider[] {
        return [...this.providers.values()];
    }

    /** Configured, authorised providers allowed by configuration. */
    public enabled(): readonly PaymentProvider[] {
        const configured = [...this.providers.values()].filter(
            (provider) => isAuthorized(provider) && provider.isConfigured(),
        );
        if (this.enabledIds.length === 0) return configured;
        return configured.filter((provider) => this.enabledIds.includes(provider.id));
    }

    public defaultProvider(): PaymentProvider | null {
        const enabled = this.enabled();
        if (this.defaultId)
            return enabled.find((provider) => provider.id === this.defaultId) ?? null;
        return enabled.length === 1 ? enabled[0]! : null;
    }

    /** Resolves a provider for a new payment. Unknown/disabled client choices fail closed. */
    public resolveForInitiation(requestedId?: string): ProviderResolution {
        const enabled = this.enabled();
        if (requestedId !== undefined) {
            const provider = enabled.find((candidate) => candidate.id === requestedId);
            if (provider) return { ok: true, provider };
            const registered = this.providers.get(requestedId);
            if (!registered) return { ok: false, reason: "unknown_provider" };
            if (!isAuthorized(registered)) return { ok: false, reason: "live_not_authorized" };
            if (!registered.isConfigured()) return { ok: false, reason: "not_configured" };
            return { ok: false, reason: "disabled_provider" };
        }
        if (this.defaultId) {
            const provider = enabled.find((candidate) => candidate.id === this.defaultId);
            if (provider) return { ok: true, provider };
            const registered = this.providers.get(this.defaultId);
            if (registered && !isAuthorized(registered)) {
                return { ok: false, reason: "live_not_authorized" };
            }
            return {
                ok: false,
                reason: registered?.isConfigured() ? "disabled_provider" : "not_configured",
            };
        }
        if (enabled.length === 0) return { ok: false, reason: "no_provider" };
        if (enabled.length === 1) return { ok: true, provider: enabled[0]! };
        return { ok: false, reason: "ambiguous_default" };
    }

    /**
     * Resolves the adapter persisted on an existing intent. Cross-provider or cross-environment
     * verification is impossible: both identity checks are against server-stored fields.
     */
    public resolveForIntent(
        providerId: string,
        environment: PaymentEnvironment,
    ): PaymentProvider | null {
        const provider = this.providers.get(providerId);
        if (!provider) return null;
        if (provider.environment !== environment || !provider.isConfigured()) return null;
        return isAuthorized(provider) ? provider : null;
    }

    public summaries(): readonly PaymentProviderSummary[] {
        const enabled = this.enabled();
        const defaultId = this.defaultProvider()?.id ?? null;
        return enabled.map((provider) => ({
            id: provider.id,
            displayName: provider.displayName,
            environment: provider.environment,
            configured: provider.isConfigured(),
            isDefault: provider.id === defaultId,
            capabilities: provider.capabilities,
        }));
    }
}

export const createDefaultPaymentProviderRegistry = (): PaymentProviderRegistry =>
    new PaymentProviderRegistry([shurjopaySandboxProvider]);

let active: PaymentProviderRegistry = createDefaultPaymentProviderRegistry();

/** Registry used by the payment service; tests may replace it with a deterministic fake provider. */
export const activePaymentProviderRegistry = (): PaymentProviderRegistry => active;

/** Test-only override; pass null to restore the configured built-in registry. */
export const setPaymentProviderForTests = (provider: PaymentProvider | null): void => {
    active = provider
        ? new PaymentProviderRegistry([provider], {
              enabledIds: [provider.id],
              defaultId: provider.id,
          })
        : createDefaultPaymentProviderRegistry();
};
