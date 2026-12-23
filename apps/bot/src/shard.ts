import { config, validateConfig } from "./config.js";
import { createClient } from "./client.js";
import { installProcessGuards } from "./process-guards.js";

installProcessGuards();
validateConfig();
const client = createClient();
await client.login(config.token);
