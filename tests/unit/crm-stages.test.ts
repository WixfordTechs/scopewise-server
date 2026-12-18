import { describe, expect, it } from "vitest";
import { agency_stages, client_stages } from "@modules/crm/crm.constants.js";
import { checkStageMove, firstStage, stagesFor } from "@modules/crm/crm.stages.js";

/** N-ADM-04 / N-ADM-05 C-01: the stage machine lives in one place and these are its only rules. */
describe("CRM stage machine", () => {
    it("has the approved 16 client and 7 agency stages", () => {
        expect(client_stages).toHaveLength(16);
        expect(agency_stages).toHaveLength(7);
        expect(stagesFor("client")).toBe(client_stages);
        expect(firstStage("agency")).toBe("Applied");
    });

    it("allows a move to any other stage of the same kind, forward or back", () => {
        expect(checkStageMove("client", "Visitor", "Paid")).toEqual({ ok: true });
        expect(checkStageMove("client", "Paid", "Visitor")).toEqual({ ok: true });
        expect(checkStageMove("agency", "Applied", "Won")).toEqual({ ok: true });
    });

    it("refuses a stage of the other kind, an unknown stage and a no-op", () => {
        expect(checkStageMove("client", "Visitor", "Verified")).toMatchObject({ ok: false });
        expect(checkStageMove("agency", "Applied", "Visitor")).toMatchObject({ ok: false });
        expect(checkStageMove("client", "Visitor", "Nonsense")).toMatchObject({ ok: false });
        expect(checkStageMove("client", "Paid", "Paid")).toMatchObject({ ok: false });
    });
});
