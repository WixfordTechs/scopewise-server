import { Schema, model, type Types } from "mongoose";
import {
    audit_event_metadata,
    audit_events,
    audit_target_types,
    type AuditEvent,
    type AuditTargetType,
} from "@shared/audit/audit.events.js";

export interface AuditEventDoc {
    readonly _id: Types.ObjectId;
    event: AuditEvent;
    actorId?: Types.ObjectId;
    actorEmail?: string;
    actorEmailHash?: string;
    targetType?: AuditTargetType;
    targetId?: Types.ObjectId;
    ip?: string;
    userAgent?: string;
    requestId?: string;
    metadata: Record<string, unknown>;
    /**
     * Minimal, immutable display snapshot of the target (AUDIT-03, approved 2026-12-14 as
     * `{ type, id, displaySnapshot }`). Only the keys in `target_snapshot_keys` survive, each a
     * short string, so no confidential record content can reach the audit log.
     */
    targetSnapshot?: Readonly<Record<string, string>>;
    createdAt: Date;
}

const immutable = <T>(type: T) => ({ type, immutable: true });

const auditEventSchema = new Schema<AuditEventDoc>(
    {
        event: { ...immutable(String), enum: audit_events, required: true },
        actorId: immutable(Schema.Types.ObjectId),
        actorEmail: immutable(String),
        actorEmailHash: immutable(String),
        targetType: { ...immutable(String), enum: audit_target_types },
        targetId: immutable(Schema.Types.ObjectId),
        ip: immutable(String),
        userAgent: immutable(String),
        requestId: immutable(String),
        metadata: { ...immutable(Schema.Types.Mixed), default: {} },
        targetSnapshot: immutable(Schema.Types.Mixed),
    },
    {
        collection: "audit_events",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
        minimize: false,
    },
);

auditEventSchema.index({ createdAt: -1 });
// Cursor paging orders by createdAt then _id, so the tie-breaker belongs in the list index.
auditEventSchema.index({ createdAt: -1, _id: -1 });
auditEventSchema.index({ event: 1, createdAt: -1 });
auditEventSchema.index({ actorId: 1, createdAt: -1 });
auditEventSchema.index({ targetId: 1, createdAt: -1 });
auditEventSchema.index({ actorEmailHash: 1, createdAt: -1 }, { sparse: true });

const append_only = (): never => {
    throw new Error("Audit events are append-only.");
};

auditEventSchema.pre(
    [
        "updateOne",
        "updateMany",
        "replaceOne",
        "findOneAndUpdate",
        "findOneAndReplace",
        "findOneAndDelete",
        "deleteOne",
        "deleteMany",
    ],
    append_only,
);
auditEventSchema.pre("save", function () {
    if (!this.isNew) append_only();
});

export const allowedMetadataKeys = (event: AuditEvent): readonly string[] =>
    audit_event_metadata[event];

export const AuditEventModel = model<AuditEventDoc>("AuditEvent", auditEventSchema);
