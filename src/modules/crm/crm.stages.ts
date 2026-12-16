import { agency_stages, client_stages, type CrmKind } from "@modules/crm/crm.constants.js";

/**
 * The CRM stage machine, in one place (N-ADM-04, C-01).
 *
 * Staff holding `crm` may move a lead to **any stage of its own kind**, forward or back; a stage of the other
 * kind is refused. Stages are data here, not branches scattered across services, so the rule is testable once.
 */
export const stagesFor = (kind: CrmKind): readonly string[] =>
    kind === "client" ? client_stages : agency_stages;

export const firstStage = (kind: CrmKind): string => stagesFor(kind)[0] ?? "";

export const isStageOf = (kind: CrmKind, stage: string): boolean => stagesFor(kind).includes(stage);

export type StageMove = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export const checkStageMove = (kind: CrmKind, from: string, to: string): StageMove => {
    if (!isStageOf(kind, to)) {
        return { ok: false, reason: `"${to}" is not a ${kind} stage.` };
    }
    if (from === to) return { ok: false, reason: `The lead is already at "${to}".` };
    return { ok: true };
};
