import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { PreconditionFailedError, VersionConflictError } from "@shared/errors/app.error.js";
import {
    calendar_settings_key,
    default_calendar_time_zone,
    default_day_end_minute,
    default_day_start_minute,
    default_working_days,
    type Weekday,
} from "@modules/calendar/calendar.constants.js";
import type { BusinessCalendar } from "@modules/calendar/calendar.types.js";
import type { CalendarSnapshot, SaveCalendarInput } from "@modules/calendar/calendar.schemas.js";
import {
    CalendarSettingsModel,
    type CalendarSettingsDoc,
} from "@modules/calendar/models/calendar-settings.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { addBusinessMinutes, businessMinutesBetween } from "@modules/calendar/business-clock.js";

const defaultCalendar = (): BusinessCalendar => ({
    timeZone: default_calendar_time_zone,
    workingDays: [...default_working_days],
    dayStartMinute: default_day_start_minute,
    dayEndMinute: default_day_end_minute,
    holidays: [],
});

const toCalendar = (row: CalendarSettingsDoc): BusinessCalendar => ({
    timeZone: row.timeZone,
    workingDays: [...row.workingDays] as Weekday[],
    dayStartMinute: row.dayStartMinute,
    dayEndMinute: row.dayEndMinute,
    holidays: row.holidays.map((holiday) => ({ date: holiday.date, label: holiday.label })),
});

/** The mutable, plain shape the wire schema describes. */
const toWire = (calendar: BusinessCalendar) => ({
    timeZone: calendar.timeZone,
    workingDays: [...calendar.workingDays] as number[],
    dayStartMinute: calendar.dayStartMinute,
    dayEndMinute: calendar.dayEndMinute,
    holidays: calendar.holidays.map((holiday) => ({ date: holiday.date, label: holiday.label })),
});

const daysKey = (calendar: BusinessCalendar): string =>
    JSON.stringify([...calendar.workingDays].sort((x, y) => x - y));

const holidaysKey = (calendar: BusinessCalendar): string =>
    JSON.stringify(
        [...calendar.holidays]
            .sort((x, y) => x.date.localeCompare(y.date))
            .map((holiday) => [holiday.date, holiday.label]),
    );

/** Which parts of the calendar differ, by name; empty means the two are the same calendar. */
const changedFieldsOf = (before: BusinessCalendar, after: BusinessCalendar): string[] => {
    const changed: string[] = [];
    if (before.timeZone !== after.timeZone) changed.push("timeZone");
    if (daysKey(before) !== daysKey(after)) changed.push("workingDays");
    if (before.dayStartMinute !== after.dayStartMinute) changed.push("dayStartMinute");
    if (before.dayEndMinute !== after.dayEndMinute) changed.push("dayEndMinute");
    if (holidaysKey(before) !== holidaysKey(after)) changed.push("holidays");
    return changed;
};

/**
 * The platform business calendar (M4-T10) and the clock that reads it.
 *
 * `current()` is what every other module should call: it returns the stored calendar, or the
 * owner-approved default (N-CAL-01) when nothing was ever saved, so SLA code never branches on
 * "is there a calendar". `save()` is a compare-and-set on `version` (0 = first save) with the
 * audit event written in the same transaction (AUDIT-01).
 */
export class CalendarService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async current(): Promise<BusinessCalendar> {
        const row = await CalendarSettingsModel.findOne({ key: calendar_settings_key }).exec();
        return row === null ? defaultCalendar() : toCalendar(row);
    }

    /** Pass the transaction's `session` to read your own uncommitted write (the idempotent save does). */
    public async snapshot(session?: ClientSession): Promise<CalendarSnapshot> {
        const row = await CalendarSettingsModel.findOne({ key: calendar_settings_key })
            .session(session ?? null)
            .exec();
        if (row === null) {
            return {
                ...toWire(defaultCalendar()),
                version: 0,
                isDefault: true,
                updatedAt: null,
                updatedBy: null,
            };
        }
        const author = await StaffModel.findById(row.updatedBy)
            .select("name email")
            .session(session ?? null)
            .exec();
        return {
            ...toWire(toCalendar(row)),
            version: row.version,
            isDefault: false,
            updatedAt: row.updatedAt.toISOString(),
            updatedBy: {
                id: row.updatedBy.toString(),
                name: author?.name ?? author?.email ?? null,
            },
        };
    }

    /** `minutes` of business time after `from`, counted on the live calendar. */
    public async addBusinessMinutes(from: Date, minutes: number): Promise<Date> {
        return addBusinessMinutes(from, minutes, await this.current());
    }

    public async businessMinutesBetween(from: Date, to: Date): Promise<number> {
        return businessMinutesBetween(from, to, await this.current());
    }

    public async save(
        actorId: string,
        input: SaveCalendarInput,
        session?: ClientSession,
    ): Promise<CalendarSnapshot> {
        const run = async (txn: ClientSession): Promise<void> => {
            const existing = await CalendarSettingsModel.findOne({
                key: calendar_settings_key,
            })
                .session(txn)
                .exec();

            const before = existing === null ? defaultCalendar() : toCalendar(existing);
            const next: BusinessCalendar = {
                timeZone: input.timeZone,
                workingDays: [...input.workingDays] as Weekday[],
                dayStartMinute: input.dayStartMinute,
                dayEndMinute: input.dayEndMinute,
                holidays: input.holidays.map((h) => ({ date: h.date, label: h.label })),
            };

            if ((existing?.version ?? 0) !== input.version) {
                throw new VersionConflictError(
                    `Version conflict: current version is ${existing?.version ?? 0}`,
                );
            }
            // A click is not a decision: saving identical values would only burn a version.
            if (existing !== null && changedFieldsOf(before, next).length === 0) {
                throw new PreconditionFailedError("Nothing changed, so there is nothing to save.");
            }

            const fromVersion = existing?.version ?? 0;
            const values = {
                key: calendar_settings_key as typeof calendar_settings_key,
                timeZone: next.timeZone,
                workingDays: [...next.workingDays],
                dayStartMinute: next.dayStartMinute,
                dayEndMinute: next.dayEndMinute,
                holidays: next.holidays.map((h) => ({ date: h.date, label: h.label })),
                updatedBy: new Types.ObjectId(actorId),
                updatedAt: new Date(),
            };

            if (existing === null) {
                // The unique `key` index settles two first saves racing: the loser gets a duplicate-key
                // error, which is reported as the version conflict it is.
                try {
                    await CalendarSettingsModel.create([{ ...values, version: 1 }], {
                        session: txn,
                    });
                } catch (error) {
                    if ((error as { code?: unknown }).code === 11000) {
                        throw new VersionConflictError("Version conflict: current version is 1");
                    }
                    throw error;
                }
            } else {
                const updated = await CalendarSettingsModel.findOneAndUpdate(
                    { key: calendar_settings_key, version: input.version },
                    { $set: values, $inc: { version: 1 } },
                    { session: txn, returnDocument: "after" },
                ).exec();
                if (!updated) throw new VersionConflictError("Version conflict");
            }

            await this.audit.record(
                {
                    event: "settings.calendar_updated",
                    actorId,
                    targetType: "settings",
                    metadata: {
                        changedFields: changedFieldsOf(before, next),
                        fromVersion,
                        version: fromVersion + 1,
                    },
                },
                { session: txn },
            );
        };

        if (session) {
            await run(session);
            return this.snapshot(session);
        }
        await withTransaction(run);
        return this.snapshot();
    }
}

export const calendarService = new CalendarService();
