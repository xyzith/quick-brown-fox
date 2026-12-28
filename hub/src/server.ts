import "dotenv/config";
import { startHub } from "./main.ts";
import { HUB_MIGRATIONS } from "./migrations.ts";

await startHub(HUB_MIGRATIONS);
