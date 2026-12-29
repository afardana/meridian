// Child process of replay.mjs (loadMadeCases): writes the made cases as JSON to argv[2]. No .env, no stores.
import "./quiet.js";
import fs from "node:fs";
const { buildMadeCases } = await import("./made-cases.js");
fs.writeFileSync(process.argv[2], JSON.stringify(buildMadeCases()), { mode: 0o600 });
process.exit(0);
