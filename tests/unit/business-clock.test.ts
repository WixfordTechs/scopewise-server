import { describe, expect, it } from "vitest";
import {
    addBusinessMinutes,
    BusinessClockError,
    businessMinutesBetween,
    isBusinessTime,
} from "@modules/calendar/business-clock.js";
import {
    default_calendar_time_zone,
    default_day_end_minute,
    default_day_start_minute,
    default_working_days,
} from "@modules/calendar/calendar.constants.js";
import { saveCalendarSchema } from "@modules/calendar/calendar.schemas.js";
import type { BusinessCalendar } from "@modules/calendar/calendar.types.js";

/** N-CAL-01 defaults: Saturday–Thursday, 09:00–18:00 Asia/Dhaka (UTC+6, no daylight saving). */
const dhaka: BusinessCalendar = {
    timeZone: default_calendar_time_zone,
    workingDays: default_working_days,
    dayStartMinute: default_day_start_minute,
    dayEndMinute: default_day_end_minute,
    holidays: [],
};

// 2026-12-17 is a Thursday, 2026-12-18 a Friday (weekend), 2026-12-19 a Saturday.
const at = (iso: string): Date => new Date(iso);

describe("business clock — Asia/Dhaka defaults (N-CAL-01)", () => {
    it("counts inside one working day", () => {
        // Thu 10:00 Dhaka (04:00Z) + 3 h → Thu 13:00 Dhaka (07:00Z)
        expect(addBusinessMinutes(at("2026-12-17T04:00:00Z"), 180, dhaka).toISOString()).toBe(
            "2026-12-17T07:00:00.000Z",
        );
    });

    it("skips Friday and continues on Saturday", () => {
        // Thu 16:00 Dhaka (10:00Z) + 4 h: 2 h left on Thursday, 2 h on Saturday morning → Sat 11:00 Dhaka (05:00Z)
        expect(addBusinessMinutes(at("2026-12-17T10:00:00Z"), 240, dhaka).toISOString()).toBe(
            "2026-12-19T05:00:00.000Z",
        );
    });

    it("starts counting at the next opening when asked outside working hours", () => {
        // Fri noon Dhaka (06:00Z) + 1 h → Sat 10:00 Dhaka (04:00Z)
        expect(addBusinessMinutes(at("2026-12-18T06:00:00Z"), 60, dhaka).toISOString()).toBe(
            "2026-12-19T04:00:00.000Z",
        );
        // Thu 20:00 Dhaka (14:00Z), after closing, + 30 min → Sat 09:30 Dhaka (03:30Z)
        expect(addBusinessMinutes(at("2026-12-17T14:00:00Z"), 30, dhaka).toISOString()).toBe(
            "2026-12-19T03:30:00.000Z",
        );
    });

    it("lands exactly on closing time instead of the next morning", () => {
        // Thu 17:00 Dhaka (11:00Z) + 1 h → Thu 18:00 Dhaka (12:00Z)
        expect(addBusinessMinutes(at("2026-12-17T11:00:00Z"), 60, dhaka).toISOString()).toBe(
            "2026-12-17T12:00:00.000Z",
        );
    });

    it("returns the same instant for 0 minutes inside hours, the next opening outside", () => {
        const inside = at("2026-12-17T04:00:00Z");
        expect(addBusinessMinutes(inside, 0, dhaka).toISOString()).toBe(inside.toISOString());
        // Friday → Saturday 09:00 Dhaka (03:00Z)
        expect(addBusinessMinutes(at("2026-12-18T06:00:00Z"), 0, dhaka).toISOString()).toBe(
            "2026-12-19T03:00:00.000Z",
        );
    });

    it("treats a holiday as a closed day", () => {
        const withHoliday: BusinessCalendar = {
            ...dhaka,
            holidays: [{ date: "2026-12-19", label: "Closed" }],
        };
        // Thu 17:00 Dhaka + 2 h: 1 h Thursday, Fri weekend, Sat holiday → Sun 10:00 Dhaka (04:00Z)
        expect(addBusinessMinutes(at("2026-12-17T11:00:00Z"), 120, withHoliday).toISOString()).toBe(
            "2026-12-20T04:00:00.000Z",
        );
    });

    it("answers whether an instant is business time", () => {
        expect(isBusinessTime(at("2026-12-17T04:00:00Z"), dhaka)).toBe(true); // Thu 10:00
        expect(isBusinessTime(at("2026-12-17T12:00:00Z"), dhaka)).toBe(false); // Thu 18:00 = closed (end exclusive)
        expect(isBusinessTime(at("2026-12-18T06:00:00Z"), dhaka)).toBe(false); // Friday
        expect(isBusinessTime(at("2026-12-19T03:00:00Z"), dhaka)).toBe(true); // Sat 09:00 = open (start inclusive)
    });

    it("measures elapsed business minutes and agrees with addBusinessMinutes", () => {
        // Thu 17:00 → Sat 10:00 Dhaka = 60 + 60
        expect(
            businessMinutesBetween(at("2026-12-17T11:00:00Z"), at("2026-12-19T04:00:00Z"), dhaka),
        ).toBe(120);
        // a window that is entirely the weekend
        expect(
            businessMinutesBetween(at("2026-12-17T13:00:00Z"), at("2026-12-18T20:00:00Z"), dhaka),
        ).toBe(0);
        // reversed or empty interval
        expect(
            businessMinutesBetween(at("2026-12-19T04:00:00Z"), at("2026-12-17T11:00:00Z"), dhaka),
        ).toBe(0);

        const start = at("2026-12-16T05:30:00Z");
        for (const minutes of [1, 59, 540, 541, 2000, 5000]) {
            const end = addBusinessMinutes(start, minutes, dhaka);
            expect(businessMinutesBetween(start, end, dhaka)).toBe(minutes);
        }
    });

    it("rejects a calendar that can never open and a negative request", () => {
        expect(() =>
            addBusinessMinutes(at("2026-12-17T04:00:00Z"), 60, { ...dhaka, workingDays: [] }),
        ).toThrow(BusinessClockError);
        expect(() => addBusinessMinutes(at("2026-12-17T04:00:00Z"), -1, dhaka)).toThrow(
            BusinessClockError,
        );
        expect(() => addBusinessMinutes(at("2026-12-17T04:00:00Z"), 1.5, dhaka)).toThrow(
            BusinessClockError,
        );
    });

    it("finds the next open day beyond a long closure", () => {
        const holidays = Array.from({ length: 400 }, (_, i) => {
            const d = new Date(Date.UTC(2026, 11, 1 + i));
            return { date: d.toISOString().slice(0, 10), label: "Closed" };
        });
        // 400 closed days is far below the horizon, so a later day is still found
        expect(
            addBusinessMinutes(at("2026-12-17T04:00:00Z"), 60, { ...dhaka, holidays }).getTime(),
        ).toBeGreaterThan(at("2027-12-01T00:00:00Z").getTime());
    });
});

describe("business clock — a daylight-saving zone", () => {
    const newYork: BusinessCalendar = {
        timeZone: "America/New_York",
        workingDays: [1, 2, 3, 4, 5],
        dayStartMinute: 9 * 60,
        dayEndMinute: 17 * 60,
        holidays: [],
    };

    it("keeps wall-clock hours across the spring-forward weekend", () => {
        // Fri 2026-03-06 16:00 EST (21:00Z) + 2 h: 1 h Friday, then Mon 2026-03-09 09:00–10:00 EDT (13:00–14:00Z)
        expect(addBusinessMinutes(at("2026-03-06T21:00:00Z"), 120, newYork).toISOString()).toBe(
            "2026-03-09T14:00:00.000Z",
        );
    });
});

describe("calendar save schema", () => {
    const valid = {
        timeZone: "Asia/Dhaka",
        workingDays: [6, 0, 1, 2, 3, 4],
        dayStartMinute: 540,
        dayEndMinute: 1080,
        holidays: [{ date: "2026-12-16", label: "Victory Day" }],
        version: 0,
    };

    it("accepts the approved default shape", () => {
        expect(saveCalendarSchema.safeParse(valid).success).toBe(true);
    });

    it.each([
        ["an unknown time zone", { timeZone: "Mars/Olympus" }],
        ["no working day", { workingDays: [] }],
        ["a repeated working day", { workingDays: [1, 1] }],
        ["a weekday outside 0–6", { workingDays: [7] }],
        ["a day that ends before it starts", { dayStartMinute: 600, dayEndMinute: 600 }],
        [
            "a duplicated holiday",
            {
                holidays: [
                    { date: "2026-12-16", label: "A" },
                    { date: "2026-12-16", label: "B" },
                ],
            },
        ],
        ["a holiday that is not a real date", { holidays: [{ date: "2026-02-30", label: "X" }] }],
        ["an unknown field", { extra: true }],
    ])("rejects %s", (_name, patch) => {
        expect(saveCalendarSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
    });
});
