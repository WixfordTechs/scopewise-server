import { env } from "@config/env.js";

/**
 * Live payment readiness (D-M14-01).
 *
 * The owner approved the funds-holding **model** on 2026-12-29 (option A: a licensed Bangladeshi partner
 * collects, holds and splits) with the condition *"written legal clearance and partner contract first"*.
 * This module is the single gate that answers "may live money move yet?". It is deliberately **reference
 * based**: every prerequisite is an attestation the owner records (a contract reference, a legal-clearance
 * reference, an approval reference) and none of them is satisfied by a credential, by `NODE_ENV=production`
 * or by a demo document.
 *
 * `liveAuthorized` is the only thing the payment registry / settlement bridge check; when it is false the
 * system stays in the sandbox-only state it is in today. The function is pure and environment-driven so
 * every combination can be tested.
 */

export type PaymentReadinessOwner = "owner" | "legal" | "accountant" | "engineering";

export interface PaymentReadinessCheck {
    readonly id: string;
    readonly ok: boolean;
    /** Who has to supply the missing input (never the agent). */
    readonly owner: PaymentReadinessOwner;
    readonly detail: string;
}

export type PaymentReadinessStatus = "ready" | "blocked";

export interface PaymentLiveReadiness {
    readonly status: PaymentReadinessStatus;
    /** True only when every prerequisite is present. Nothing else may enable live money. */
    readonly liveAuthorized: boolean;
    /** The provider id live money may run through once authorised (null while blocked). */
    readonly activatedProviderId: string | null;
    readonly checks: readonly PaymentReadinessCheck[];
    /** Ids of the failing checks, in reporting order. */
    readonly missing: readonly string[];
}

/** The subset of the validated environment the gate reads. */
export interface PaymentReadinessSource {
    readonly PAYMENT_LIVE_ACTIVATION?: string | undefined;
    readonly PAYMENT_LIVE_PROVIDER?: string | undefined;
    readonly PAYMENT_LIVE_PARTNER_CONTRACT_REF?: string | undefined;
    readonly PAYMENT_LIVE_LEGAL_CLEARANCE_REF?: string | undefined;
    readonly PAYMENT_LIVE_KYC_DELEGATION?: string | undefined;
    readonly PAYMENT_LIVE_FEES_APPROVED_REF?: string | undefined;
    readonly PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF?: string | undefined;
}

const present = (value: string | undefined): boolean =>
    typeof value === "string" && value.trim().length > 0;

export const paymentLiveReadiness = (
    source: PaymentReadinessSource = env,
): PaymentLiveReadiness => {
    const checks: PaymentReadinessCheck[] = [
        {
            id: "partner_contract_signed",
            ok: present(source.PAYMENT_LIVE_PARTNER_CONTRACT_REF),
            owner: "legal",
            detail: "A signed partner contract, referenced in PAYMENT_LIVE_PARTNER_CONTRACT_REF. No partner is selected and no contract exists yet.",
        },
        {
            id: "legal_clearance_written",
            ok: present(source.PAYMENT_LIVE_LEGAL_CLEARANCE_REF),
            owner: "legal",
            detail: "Written legal clearance on the funds-holding/licence position, referenced in PAYMENT_LIVE_LEGAL_CLEARANCE_REF (the D-M14-01 condition).",
        },
        {
            id: "kyc_aml_responsibility_confirmed",
            ok: source.PAYMENT_LIVE_KYC_DELEGATION === "confirmed",
            owner: "legal",
            detail: "KYC/AML delegated to the partner and confirmed by the partner contract (PAYMENT_LIVE_KYC_DELEGATION=confirmed).",
        },
        {
            id: "fees_approved",
            ok: present(source.PAYMENT_LIVE_FEES_APPROVED_REF),
            owner: "accountant",
            detail: "Accountant-approved fee values, referenced in PAYMENT_LIVE_FEES_APPROVED_REF. The canonical DEMO values are not an approval.",
        },
        {
            id: "invoice_config_approved",
            ok: present(source.PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF),
            owner: "accountant",
            detail: "Accountant-approved invoice identity (issuer, BIN, VAT rate, retention), referenced in PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF.",
        },
        {
            id: "live_provider_selected",
            ok: present(source.PAYMENT_LIVE_PROVIDER),
            owner: "owner",
            detail: "The named live provider id (PAYMENT_LIVE_PROVIDER). No live adapter is registered, and the ShurjoPay sandbox adapter is not the selected partner.",
        },
        {
            id: "owner_live_activation",
            ok: source.PAYMENT_LIVE_ACTIVATION === "enabled",
            owner: "owner",
            detail: "The owner's explicit live activation (PAYMENT_LIVE_ACTIVATION=enabled). Credentials alone never enable live money.",
        },
    ];
    const missing = checks.filter((check) => !check.ok).map((check) => check.id);
    const liveAuthorized = missing.length === 0;
    return {
        status: liveAuthorized ? "ready" : "blocked",
        liveAuthorized,
        activatedProviderId: liveAuthorized ? (source.PAYMENT_LIVE_PROVIDER ?? null) : null,
        checks,
        missing,
    };
};
