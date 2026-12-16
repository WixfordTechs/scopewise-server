/**
 * Business-calendar constants (M4-T10, N-CAL-01 approved 2026-12-16).
 *
 * The defaults are the owner's launch values and are only a starting point: the stored
 * calendar (admin-editable, versioned, audited) always wins. Nothing here is a service
 * level promise — RQ-13 keeps `slaDueAt` nullable and policy-free.
 */

/** 0 = Sunday … 6 = Saturday, the JavaScript `getUTCDay` numbering. */
export const weekdays = [0, 1, 2, 3, 4, 5, 6] as const;
export type Weekday = (typeof weekdays)[number];

export const default_calendar_time_zone = "Asia/Dhaka";
/** Saturday–Thursday; Friday is the weekend (Bangladesh standard). */
export const default_working_days: readonly Weekday[] = [6, 0, 1, 2, 3, 4];
/** Minutes after local midnight: 09:00 and 18:00. */
export const default_day_start_minute = 9 * 60;
export const default_day_end_minute = 18 * 60;

export const calendar_holiday_limit = 400;
export const calendar_holiday_label_max = 80;

/** Hard stop for the day-by-day walk, so a calendar with every day closed fails instead of looping. */
export const business_clock_horizon_days = 3660;

export const calendar_settings_key = "business_calendar";
