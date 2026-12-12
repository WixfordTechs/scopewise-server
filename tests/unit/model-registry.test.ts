import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? walk(path) : [path];
    });

describe("model registry", () => {
    it("lists every Mongoose model file, so index tooling never misses a collection", () => {
        const onDisk = walk("src")
            .filter(
                (file) =>
                    file.endsWith(".model.ts") &&
                    /\bmodel(<[^>]+>)?\(/.test(readFileSync(file, "utf8")),
            )
            .map((file) => file.replace(/^src\//, "").replace(/\.ts$/, ".js"))
            .sort();
        const registry = readFileSync("src/shared/database/models.ts", "utf8");
        const listed = [...registry.matchAll(/import "@(?:shared|modules)\/(.+)";/g)]
            .map((match) =>
                registry.includes(`@shared/${match[1]}`)
                    ? `shared/${match[1]}`
                    : `modules/${match[1]}`,
            )
            .sort();
        expect(listed).toEqual(onDisk);
    });
});
