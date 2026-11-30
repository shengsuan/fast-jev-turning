import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
const writeJson = (file, data) =>
  writeFileSync(join(root, file), JSON.stringify(data, null, 2) + "\n");

const { version } = readJson("package.json");

const plugin = readJson(".claude-plugin/plugin.json");
plugin.version = version;
writeJson(".claude-plugin/plugin.json", plugin);

const marketplace = readJson(".claude-plugin/marketplace.json");
for (const entry of marketplace.plugins) {
  entry.version = version;
}
writeJson(".claude-plugin/marketplace.json", marketplace);

console.log(`Synced plugin versions to ${version}`);
