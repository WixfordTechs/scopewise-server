import { Schema, model, type Types } from "mongoose";
import {
    calendar_holiday_label_max,
    calendar_settings_key,
} from "@modules/calendar/calendar.constants.js";

/**
 * The one stored business calendar (M4-T10, N-CAL-01): a singleton keyed by `key`, so a second
 * document cannot exist and "which calendar is live" has exactly one answer. Every save bumps
 * `version`; the previous values live in the audit trail (`settings.calendar_updated`).
 */
export interface CalendarSettingsDoc {
    readonly _id: Types.ObjectId;
    key: typeof calendar_settings_key;
    timeZone: string;
    workingDays: number[];
    dayStartMinute: number;
    dayEndMinute: number;
    holidays: { date: string; label: string }[];
    version: number;
    updatedBy: Types.ObjectId;
    updatedAt: Date;
}

const holidaySchema = new Schema(
    {
        date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
        label: { type: String, required: true, trim: true, maxlength: calendar_holiday_label_max },
    },
    { _id: false },
);

const calendarSettingsSchema = new Schema<CalendarSettingsDoc>(
    {
        key: { type: String, required: true, enum: [calendar_settings_key] },
        timeZone: { type: String, required: true, trim: true, maxlength: 64 },
        workingDays: { type: [Number], required: true },
        dayStartMinute: { type: Number, required: true, min: 0, max: 1440 },
        dayEndMinute: { type: Number, required: true, min: 0, max: 1440 },
        holidays: { type: [holidaySchema], default: [] },
        version: { type: Number, required: true, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, required: true },
        updatedAt: { type: Date, required: true },
    },
    { collection: "platform_settings", versionKey: false },
);

calendarSettingsSchema.index({ key: 1 }, { unique: true });

export const CalendarSettingsModel = model<CalendarSettingsDoc>(
    "CalendarSettings",
    calendarSettingsSchema,
);
