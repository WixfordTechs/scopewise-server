import { z } from "zod";
import {
    calendar_holiday_label_max,
    calendar_holiday_limit,
    weekdays,
} from "@modules/calendar/calendar.constants.js";

/**
 * Business-calendar contract (M4-T10, N-CAL-01).
 *
 * The same shape is read and written: the editor sends the whole calendar in one compare-and-set
 * together with the `version` it started from, because a keystroke is not a decision and a
 * holiday list edited field by field would make the conflict signal meaningless.
 */

const isRealTimeZone = (value: string): boolean => {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
    } catch {
        return false;
    }
};

const isRealDate = (value: string): boolean => {
    const [year, month, day] = value.split("-").map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day
    );
};

const minuteOfDay = z.number().int().min(0).max(1440);

export const calendarHolidaySchema = z
    .object({
        date: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
            .refine(isRealDate, "date is not a real calendar day"),
        label: z.string().trim().min(1).max(calendar_holiday_label_max),
    })
    .strict();

const calendarFields = z.object({
    timeZone: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .refine(isRealTimeZone, "timeZone must be an IANA zone such as Asia/Dhaka"),
    workingDays: z
        .array(
            z
                .number()
                .int()
                .min(0)
                .max(weekdays.length - 1),
        )
        .min(1, "at least one working day is required")
        .max(7),
    dayStartMinute: minuteOfDay,
    dayEndMinute: minuteOfDay,
    holidays: z.array(calendarHolidaySchema).max(calendar_holiday_limit),
});

const calendarRules = (value: z.infer<typeof calendarFields>, ctx: z.RefinementCtx): void => {
    if (value.dayEndMinute <= value.dayStartMinute) {
        ctx.addIssue({
            code: "custom",
            path: ["dayEndMinute"],
            message: "The working day must end after it starts.",
        });
    }
    if (new Set(value.workingDays).size !== value.workingDays.length) {
        ctx.addIssue({
            code: "custom",
            path: ["workingDays"],
            message: "workingDays must not repeat a day.",
        });
    }
    const dates = value.holidays.map((holiday) => holiday.date);
    if (new Set(dates).size !== dates.length) {
        ctx.addIssue({
            code: "custom",
            path: ["holidays"],
            message: "holidays must not repeat a date.",
        });
    }
};

export const saveCalendarSchema = calendarFields
    .extend({ version: z.number().int().min(0) })
    .strict()
    .superRefine(calendarRules);

export const calendarSnapshotSchema = calendarFields.extend({
    /** 0 means nothing was ever saved: the values are the approved defaults, not a stored decision. */
    version: z.number().int().min(0),
    isDefault: z.boolean(),
    updatedAt: z.iso.datetime().nullable(),
    updatedBy: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
});

export type SaveCalendarInput = z.infer<typeof saveCalendarSchema>;
export type CalendarSnapshot = z.infer<typeof calendarSnapshotSchema>;
