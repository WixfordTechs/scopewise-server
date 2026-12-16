import type { ClientSession } from "mongoose";
import { Router, type Request } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import {
    bookConsultationSchema,
    consultationOutcomeSchema,
    createLeadSchema,
    messageSchema,
    noteSchema,
    outcomeSchema,
    ownerSchema,
    reassignConsultationSchema,
    reminderSchema,
    stageSchema,
    taskDoneSchema,
    taskSchema,
    type BookConsultationInput,
    type ConsultationOutcomeInput,
    type CreateLeadInput,
    type OutcomeInput,
} from "@modules/crm/crm.schemas.js";
import type { MessageChannel } from "@modules/crm/crm.constants.js";
import { crmService } from "@modules/crm/services/crm.service.js";
import {
    consentService,
    saveConsentSchema,
    type SaveConsentInput,
} from "@modules/crm/services/consent.service.js";
import { consultationService } from "@modules/crm/services/consultation.service.js";

/**
 * CRM and consultation routes (M9-T18, M9-T19 scope). N-ADM-04: the `crm` permission (admin, support) moves and
 * assigns leads. N-ADM-06: `crm` holders book and reassign consultations; the assigned analyst or an admin logs the
 * outcome, so that route needs a session and checks the assignment in the service.
 *
 * Every mutation is an idempotent command: a retry after a timeout replays the stored answer instead of logging a
 * second message or adding a second task.
 */
const staffOf = (req: Request): NonNullable<Request["staff"]> => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};
const param = (req: Request, name: string): string => String(req.params[name] ?? "");

export const createCrmRouter = (): Router => {
    const router = Router();
    const crm = [requireBff(), authenticateStaff(), requirePermission("crm")];
    const session = [requireBff(), authenticateStaff()];

    const command = <T>(
        operationId: string,
        domainGuard: string,
        run: (ctx: {
            req: Request;
            session: ClientSession;
        }) => Promise<{ data: T; message: string; ref: { type: string; id: string } }>,
    ) =>
        idempotentCommand(
            { operationId, retentionClass: "standard", domainGuard },
            async ({ req, session }) => {
                const out = await run({ req, session });
                return { status: 200, message: out.message, data: out.data, resourceRef: out.ref };
            },
        );

    const leadRef = (req: Request) => ({ type: "crm_lead", id: param(req, "id") });

    router.get(
        "/crm",
        ...crm,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(res, await crmService.snapshot(staffOf(req).id));
        }),
    );
    router.get(
        "/crm/leads/:id",
        ...crm,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(res, await crmService.lead(param(req, "id")));
        }),
    );

    router.post(
        "/crm/leads",
        ...crm,
        validateBody(createLeadSchema),
        command(
            "crm.lead.create",
            "One open lead per (kind, email) by a partial unique index; a repeat returns the existing lead.",
            async ({ req, session }) => {
                const result = await crmService.createByStaff(
                    staffOf(req).id,
                    req.body as CreateLeadInput,
                    session,
                );
                return {
                    data: result,
                    message: result.created
                        ? "Lead added"
                        : "An open lead with that email already exists",
                    ref: { type: "crm_lead", id: result.leadId },
                };
            },
        ),
    );

    router.patch(
        "/crm/leads/:id/stage",
        ...crm,
        validateBody(stageSchema),
        command(
            "crm.lead.stage",
            "Setting a stage is absolute: a replay lands on the same stage.",
            async ({ req, session }) => ({
                data: await crmService.setStage(
                    staffOf(req).id,
                    param(req, "id"),
                    (req.body as { stage: string }).stage,
                    session,
                ),
                message: "Stage updated",
                ref: leadRef(req),
            }),
        ),
    );
    router.patch(
        "/crm/leads/:id/owner",
        ...crm,
        validateBody(ownerSchema),
        command(
            "crm.lead.owner",
            "Setting an owner is absolute: a replay lands on the same owner.",
            async ({ req, session }) => ({
                data: await crmService.setOwner(
                    staffOf(req).id,
                    param(req, "id"),
                    (req.body as { ownerId: string | null }).ownerId,
                    session,
                ),
                message: "Owner updated",
                ref: leadRef(req),
            }),
        ),
    );
    router.post(
        "/crm/leads/:id/messages",
        ...crm,
        validateBody(messageSchema),
        command(
            "crm.lead.message",
            "The stored response replays; a second key logs a second message.",
            async ({ req, session }) => ({
                data: await crmService.logMessage(
                    staffOf(req).id,
                    param(req, "id"),
                    req.body as { channel: MessageChannel; text: string },
                    session,
                ),
                message: "Message logged",
                ref: leadRef(req),
            }),
        ),
    );
    router.post(
        "/crm/leads/:id/reminders",
        ...crm,
        validateBody(reminderSchema),
        command(
            "crm.lead.reminder",
            "The stored response replays; a second key logs a second reminder.",
            async ({ req, session }) => ({
                data: await crmService.logMessage(
                    staffOf(req).id,
                    param(req, "id"),
                    req.body as { channel: MessageChannel; text: string },
                    session,
                    "reminder",
                ),
                message: "Reminder logged",
                ref: leadRef(req),
            }),
        ),
    );
    router.post(
        "/crm/leads/:id/tasks",
        ...crm,
        validateBody(taskSchema),
        command(
            "crm.lead.task",
            "The stored response replays; a second key adds a second task.",
            async ({ req, session }) => ({
                data: await crmService.addTask(
                    staffOf(req).id,
                    param(req, "id"),
                    req.body as { text: string; dueHours: 4 | 24 | 72 },
                    session,
                ),
                message: "Task added",
                ref: leadRef(req),
            }),
        ),
    );
    router.patch(
        "/crm/leads/:id/tasks/:taskId",
        ...crm,
        validateBody(taskDoneSchema),
        command(
            "crm.lead.task_done",
            "Setting done is absolute: a replay lands on the same value.",
            async ({ req, session }) => ({
                data: await crmService.setTaskDone(
                    staffOf(req).id,
                    param(req, "id"),
                    param(req, "taskId"),
                    (req.body as { done: boolean }).done,
                    session,
                ),
                message: "Task updated",
                ref: leadRef(req),
            }),
        ),
    );
    router.patch(
        "/crm/leads/:id/note",
        ...crm,
        validateBody(noteSchema),
        command(
            "crm.lead.note",
            "Saving a note replaces it: a replay stores the same text.",
            async ({ req, session }) => ({
                data: await crmService.saveNote(
                    staffOf(req).id,
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                ),
                message: "Note saved",
                ref: leadRef(req),
            }),
        ),
    );
    router.post(
        "/crm/leads/:id/outcome",
        ...crm,
        validateBody(outcomeSchema),
        command(
            "crm.lead.outcome",
            "An outcome from the wrong state is refused, so a replay cannot flip it twice.",
            async ({ req, session }) => ({
                data: await crmService.setOutcome(
                    staffOf(req).id,
                    param(req, "id"),
                    req.body as OutcomeInput,
                    session,
                ),
                message: "Outcome saved",
                ref: leadRef(req),
            }),
        ),
    );
    router.post(
        "/crm/leads/:id/estimate-refresh",
        ...crm,
        command(
            "crm.lead.estimate_refresh",
            "The estimate service refuses a refresh when nothing changed.",
            async ({ req, session }) => ({
                data: await crmService.refreshEstimate(staffOf(req).id, param(req, "id"), session),
                message: "Estimate refreshed",
                ref: leadRef(req),
            }),
        ),
    );

    // N-ADM-05 C-11: the consent wording lives in Settings (admin only) and starts blank.
    const settings = [requireBff(), authenticateStaff(), requirePermission("settings")];
    router.get(
        "/settings/consent",
        ...settings,
        asyncHandler(async (_req, res) => {
            ApiResponse.ok(res, await consentService.get());
        }),
    );
    router.patch(
        "/settings/consent",
        ...settings,
        validateBody(saveConsentSchema),
        command(
            "settings.consent.save",
            "Compare-and-set on the consent version (0 = first save).",
            async ({ req, session }) => ({
                data: await consentService.save(
                    staffOf(req).id,
                    req.body as SaveConsentInput,
                    session,
                ),
                message: "Consent wording saved",
                ref: { type: "settings", id: "consent" },
            }),
        ),
    );

    /* ----------------------------- consultations ----------------------------- */
    router.get(
        "/consultations",
        ...crm,
        asyncHandler(async (_req, res) => {
            ApiResponse.ok(res, await consultationService.snapshot());
        }),
    );
    router.post(
        "/consultations",
        ...crm,
        validateBody(bookConsultationSchema),
        command(
            "consultation.book",
            "The stored response replays; a second key books a second call.",
            async ({ req, session }) => {
                const data = await consultationService.book(
                    staffOf(req).id,
                    req.body as BookConsultationInput,
                    session,
                );
                return {
                    data,
                    message: "Consultation booked",
                    ref: { type: "consultation", id: "list" },
                };
            },
        ),
    );
    router.patch(
        "/consultations/:id/owner",
        ...crm,
        validateBody(reassignConsultationSchema),
        command(
            "consultation.reassign",
            "Setting the owner is absolute: a replay lands on the same owner.",
            async ({ req, session }) => ({
                data: await consultationService.reassign(
                    staffOf(req).id,
                    param(req, "id"),
                    (req.body as { ownerId: string }).ownerId,
                    session,
                ),
                message: "Consultation reassigned",
                ref: { type: "consultation", id: param(req, "id") },
            }),
        ),
    );
    router.post(
        "/consultations/:id/outcome",
        ...session,
        validateBody(consultationOutcomeSchema),
        command(
            "consultation.outcome",
            "A completed consultation refuses a second outcome.",
            async ({ req, session: tx }) => {
                const staff = staffOf(req);
                return {
                    data: await consultationService.logOutcome(
                        { id: staff.id, role: staff.role },
                        param(req, "id"),
                        req.body as ConsultationOutcomeInput,
                        tx,
                    ),
                    message: "Outcome logged",
                    ref: { type: "consultation", id: param(req, "id") },
                };
            },
        ),
    );

    return router;
};
