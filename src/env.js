// Load the local settings written by `npm run cse:setup` (CSE address, credentials, CA file).
// IPE_ENV_FILE picks another file; values already in the environment win.
import { existsSync } from "node:fs";

const file = process.env.IPE_ENV_FILE ?? "ipe.env";
if (existsSync(file)) process.loadEnvFile(file);
