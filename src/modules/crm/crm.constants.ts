/**
 * CRM constants (M9-T18). Stages and the outcome rules are N-ADM-04 (approved 2026-12-14); SLA, expiry window,
 * log-only messaging, BDT value and the forecast weights are N-ADM-05 (approved 2026-12-16).
 */

export const crm_kinds = ["client", "agency"] as const;
export type CrmKind = (typeof crm_kinds)[number];

export const client_stages = [
    "Visitor",
    "Analysis Started",
    "Analysis Completed",
    "Scope Confirmed",
    "Estimate Viewed",
    "Offer Shown",
    "Project Published",
    "Bids Received",
    "Shortlisted",
    "Negotiation",
    "Selected",
    "Agreement Uploaded",
    "Paid",
    "Active",
    "Completed",
    "Reviewed",
] as const;

export const agency_stages = [
    "Applied",
    "Verified",
    "Subscribed",
    "Bid Submitted",
    "Shortlisted",
    "Won",
    "Delivered",
] as const;

export const message_channels = ["Email", "WhatsApp"] as const;
export type MessageChannel = (typeof message_channels)[number];

/** The fixed lost-reason list (N-ADM-04). */
export const lost_reasons = [
    "Price too high",
    "Chose another provider",
    "Timing or not ready",
    "No response",
    "Not a fit for the marketplace",
    "Other",
] as const;
export type LostReason = (typeof lost_reasons)[number];

export const task_due_hours = [4, 24, 72] as const;

/** C-04: first owner assignment or first logged message is due within four hours of creation. */
export const lead_sla_hours = 4;
/** C-05: an estimate is valid for 30 days (X-FIN-04) and listed as expiring for the last seven. */
export const estimate_valid_days = 30;
export const estimate_expiry_window_days = 7;

/**
 * C-08: illustrative weights for the report. They are not a revenue policy, and the screen says so.
 */
export const forecast_probabilities: Readonly<Record<string, number>> = {
    Visitor: 0.01,
    "Analysis Started": 0.03,
    "Analysis Completed": 0.06,
    "Scope Confirmed": 0.12,
    "Estimate Viewed": 0.15,
    "Offer Shown": 0.18,
    "Project Published": 0.3,
    "Bids Received": 0.35,
    Shortlisted: 0.45,
    Negotiation: 0.55,
    Selected: 0.75,
    "Agreement Uploaded": 0.85,
    Paid: 0.95,
    Active: 1,
    Completed: 1,
    Reviewed: 1,
};

export const crm_limits = {
    name: { min: 2, max: 120 },
    company: { max: 120 },
    text: { min: 1, max: 2000 },
    note: { max: 5000 },
    source: { max: 60 },
    project: { max: 160 },
    embedded_max: 200,
} as const;

/** C-10: consultations. Range is shown from 75 % confidence (N-AI-01), so a call is offered below it. */
export const consultation_channels = ["google-meet", "phone", "whatsapp"] as const;
export type ConsultationChannel = (typeof consultation_channels)[number];
export const consultation_price_from = 75;
export const consultation_questions_max = 12;
