// Copies the repository-managed PDF font assets into the compiled dist tree.
// `tsc` only emits .js, so the font bundle must be copied explicitly for `pnpm build` / `pnpm pdf:stress`.
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "src", "shared", "pdf", "fonts");
const destination = path.join(root, "dist", "src", "shared", "pdf", "fonts");

if (!existsSync(source)) {
    throw new Error(`PDF font asset directory is missing: ${source}`);
}
rmSync(destination, { recursive: true, force: true });
cpSync(source, destination, { recursive: true });
