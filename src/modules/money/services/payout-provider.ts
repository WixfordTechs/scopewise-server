import { demo_simulated_label } from "@modules/money/money.constants.js";

/**
 * Provider-neutral payout boundary (F-07).
 *
 * No licensed partner has been chosen (D-M14-01) and no provider exposes a payout API to this system, so the
 * only implementation today is a deterministic **simulated** one. A real adapter is added later behind this
 * interface without touching payout state, the ledger or the admin screen. Every capability flag is explicit
 * so a caller never assumes an operation a provider does not have.
 */
export interface PayoutExecutionRequest {
    readonly payoutId: string;
    readonly agencyId: string;
    readonly amountMinor: number;
    readonly currency: "BDT";
    readonly method: string;
    readonly accountName: string;
}

export interface PayoutExecutionResult {
    /** `simulated_paid`: the payout was marked paid by simulation, never by a real transfer. */
    readonly status: "simulated_paid" | "simulated_failed";
    readonly reference: string;
    readonly simulated: true;
    readonly label: typeof demo_simulated_label;
    readonly failureReason?: string;
}

export interface PayoutProviderCapabilities {
    /** False while no provider can actually move money out. */
    readonly realTransfer: boolean;
    readonly sandboxOnly: boolean;
    readonly currencies: readonly string[];
}

export interface PayoutProvider {
    readonly id: string;
    readonly displayName: string;
    readonly capabilities: PayoutProviderCapabilities;
    isConfigured(): boolean;
    execute(input: PayoutExecutionRequest): Promise<PayoutExecutionResult>;
}

/**
 * The deterministic simulated payout provider. The reference is derived from the payout id, so the same
 * payout always produces the same reference and a replay cannot look like a second transfer.
 */
export class SimulatedPayoutProvider implements PayoutProvider {
    public readonly id = "simulated";
    public readonly displayName = "Simulated payout (DEMO)";
    public readonly capabilities: PayoutProviderCapabilities = {
        realTransfer: false,
        sandboxOnly: true,
        currencies: ["BDT"],
    };

    public isConfigured(): boolean {
        return true;
    }

    public execute(input: PayoutExecutionRequest): Promise<PayoutExecutionResult> {
        return Promise.resolve({
            status: "simulated_paid",
            reference: `${demo_simulated_label}-PAYOUT-${input.payoutId}`,
            simulated: true,
            label: demo_simulated_label,
        });
    }
}

/** The active payout provider. One simulated adapter today; a real one slots in behind the same interface. */
export const activePayoutProvider = (): PayoutProvider => simulatedPayoutProvider;

export const simulatedPayoutProvider = new SimulatedPayoutProvider();
