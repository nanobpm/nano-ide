// Regenerate components/*.json from the catalog: `npm run gen`.
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG, buildTemplate, componentPath, serialize } from "./catalog.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
for (const def of CATALOG) {
  writeFileSync(join(root, componentPath(def)), serialize(buildTemplate(def)));
  console.log(`wrote ${componentPath(def)}`);
}
