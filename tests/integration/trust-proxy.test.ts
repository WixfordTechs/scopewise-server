import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { envSchema } from "@config/env/schema.js";

const base = { NODE_ENV: "development", MONGODB_URI: "mongodb://localhost:27017/x" };
const parse = (value?: string) => envSchema.safeParse({ ...base, TRUST_PROXY: value });

const appTrusting = (setting: number | string) => {
    const app = express();
    app.set("trust proxy", setting);
    app.get("/ip", (req, res) => {
        res.json({ ip: req.ip });
    });
    return app;
};

describe("TRUST_PROXY setting", () => {
    it("accepts hop counts and lists of proxies, and defaults to direct", () => {
        expect(parse(undefined).data?.TRUST_PROXY).toBe(0);
        expect(parse("").data?.TRUST_PROXY).toBe(0);
        expect(parse("2").data?.TRUST_PROXY).toBe(2);
        expect(parse("loopback, 10.0.0.0/8, 2001:db8::/32, 192.0.2.7").success).toBe(true);
    });

    it("rejects values Express would silently misread", () => {
        for (const bad of [
            "-1",
            "1.5",
            "true",
            "10.0.0.0/33",
            "loopbak",
            "10.0.0.1/",
            "nonsense",
        ]) {
            expect(parse(bad).success, bad).toBe(false);
        }
    });
});

describe("what the setting does to the client address", () => {
    const forwarded = { "x-forwarded-for": "203.0.113.9" };

    it("ignores X-Forwarded-For when connected directly, so it cannot be spoofed", async () => {
        const res = await request(appTrusting(0)).get("/ip").set(forwarded);
        expect(res.body.ip).not.toBe("203.0.113.9");
    });

    it("uses the forwarded address behind one trusted proxy", async () => {
        const res = await request(appTrusting(1)).get("/ip").set(forwarded);
        expect(res.body.ip).toBe("203.0.113.9");
    });

    it("keeps the proxy-appended address when a client sends its own", async () => {
        const res = await request(appTrusting(1))
            .get("/ip")
            .set({ "x-forwarded-for": "198.51.100.1, 203.0.113.9" });
        expect(res.body.ip).toBe("203.0.113.9");
    });

    it("trusts a named proxy list and nothing outside it", async () => {
        const trusted = await request(appTrusting("loopback")).get("/ip").set(forwarded);
        expect(trusted.body.ip).toBe("203.0.113.9");
        const other = await request(appTrusting("203.0.113.200/32")).get("/ip").set(forwarded);
        expect(other.body.ip).not.toBe("203.0.113.9");
    });
});
