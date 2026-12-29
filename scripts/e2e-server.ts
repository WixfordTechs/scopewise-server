/**
 * Test-only API entry for the full-stack browser harness.
 *
 * Installs an in-memory storage double with the same contract as `CloudinaryStorage` before the real server
 * boots, so browser upload flows can run without live Cloudinary credentials. Production code is unchanged;
 * the harness also leaves CLAMD_* unset, which selects the existing development EICAR-only scanner.
 */
import { randomUUID } from "node:crypto";
import { env } from "@config/env.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";

if (env.isProduction) {
    throw new Error("The e2e server entrypoint refuses to run in production.");
}

interface StoredObject {
    readonly publicId: string;
    readonly bytes: Buffer;
    readonly deliveryType: string;
    readonly format: string;
    readonly resourceType: string;
}

const folder = env.CLOUDINARY_FOLDER;
const objects = new Map<string, StoredObject>();
let sequence = 0;
let clock = 0;

const fakeStorage = {
    isConfigured: () => true,
    healthCheck: () => Promise.resolve(),
    upload: (input: {
        readonly bytes: Buffer;
        readonly scope: string;
        readonly filename?: string;
        readonly resourceType?: string;
        readonly deliveryType?: string;
    }) => {
        sequence += 1;
        clock += 1;
        const deliveryType = input.deliveryType ?? "upload";
        const resourceType = input.resourceType ?? "raw";
        const format = (input.filename ?? "").split(".").pop()?.toLowerCase() ?? "";
        const publicId = `${folder}/${input.scope}/e2e-${Date.now()}-${sequence}-${randomUUID().slice(0, 6)}`;
        const stored: StoredObject = {
            publicId,
            bytes: Buffer.from(input.bytes),
            deliveryType,
            format,
            resourceType,
        };
        objects.set(publicId, stored);
        return Promise.resolve({
            publicId,
            url: `https://res.cloudinary.com/e2e-cloud/raw/${deliveryType}/v1/${publicId}`,
            resourceType,
            format,
            bytes: stored.bytes.byteLength,
            width: 0,
            height: 0,
            deliveryType,
        });
    },
    signedDownloadUrl: (input: {
        publicId: string;
        resourceType: string;
        format: string;
        deliveryType: string;
        ttlSeconds: number;
    }) => {
        clock += 1;
        const expiresAtSeconds = Math.floor(Date.now() / 1000) + input.ttlSeconds;
        return {
            url:
                `https://api.cloudinary.com/v1_1/e2e-cloud/${input.resourceType}/download` +
                `?public_id=${encodeURIComponent(input.publicId)}` +
                `&format=${encodeURIComponent(input.format)}&type=${input.deliveryType}` +
                `&expires_at=${expiresAtSeconds}&signature=e2e-${clock}`,
            expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
        };
    },
    destroy: (publicId: string) => {
        if (!publicId.startsWith(`${folder}/`)) return Promise.resolve(false);
        objects.delete(publicId);
        return Promise.resolve(true);
    },
};

Object.assign(mediaStorage, fakeStorage);

/**
 * Deterministic payment provider for the browser harness (E2E_PAYMENT_PROVIDER=deterministic).
 *
 * The public Sandbox checkout needs a person, so a browser spec can never reach a *verified* payment through
 * the real gateway. This test double keeps that path exercisable without a network: the order and the
 * redirect URL look like the sandbox, and the verification outcome comes from a test-only collection the
 * fixtures write (`e2e_payment_directives`, keyed by provider order id). No application route can write that
 * collection and this entrypoint refuses production, so ordinary development and production traffic can only
 * ever use the real ShurjoPay adapter.
 */
if (process.env.E2E_PAYMENT_PROVIDER === "deterministic") {
    const { setPaymentProviderForTests } =
        await import("../src/modules/money/services/payment-provider-registry.js");
    const mongoose = (await import("mongoose")).default;
    const directive = async (
        providerOrderId: string,
    ): Promise<"verified" | "failed" | "cancelled" | null> => {
        try {
            const row = await mongoose.connection
                .collection<{ providerOrderId: string; status: string }>("e2e_payment_directives")
                .findOne({ providerOrderId });
            if (!row) return null;
            return row.status === "verified" ||
                row.status === "failed" ||
                row.status === "cancelled"
                ? row.status
                : null;
        } catch {
            return null;
        }
    };
    let sequence = 0;
    setPaymentProviderForTests({
        id: "shurjopay",
        displayName: "ShurjoPay (deterministic test double)",
        environment: "sandbox",
        capabilities: {
            initiation: true,
            verification: true,
            cancellation: false,
            webhooks: false,
            currencies: ["BDT"],
            sandboxOnly: true,
        },
        isConfigured: () => true,
        initiatePayment: (input) => {
            sequence += 1;
            const providerOrderId = `NOKTEST${Date.now().toString(36)}${sequence}`;
            return Promise.resolve({
                providerOrderId,
                checkoutUrl: `https://sandbox.securepay.shurjopayment.com/spaycheckout/?token=${providerOrderId}`,
                metadata: { e2e: true, orderId: input.orderId },
            });
        },
        verifyPayment: async (input) => {
            const status = (await directive(input.providerOrderId)) ?? "pending";
            return {
                status,
                providerOrderId: input.providerOrderId,
                orderId: input.orderId,
                amountMinor: input.amountMinor,
                currency: input.currency,
                providerCode:
                    status === "pending" ? "1068" : status === "verified" ? "1000" : "1001",
                providerTransactionId:
                    status === "verified" ? `E2E-TXN-${input.providerOrderId}` : null,
                paymentMethod: status === "verified" ? "Sandbox test instrument" : null,
                metadata: { e2e: true },
            };
        },
    });
}

// Browser lifecycle specs drive the domain paths directly; background schedulers are not part of the journey and
// their startup burst competes for the small development MongoDB pool. Keep the real server otherwise.
const { jobScheduler } = await import("../src/shared/jobs/job.scheduler.js");
jobScheduler.start = () => undefined;

await import("../server.js");
