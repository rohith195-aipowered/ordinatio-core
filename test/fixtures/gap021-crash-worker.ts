import { Pool } from "pg";
import { PostgresExecutionStore } from "../../src/db/postgres-execution-store.js";
import { hashCapabilityPayload } from "../../src/core/idempotency.js";

const connectionString = process.env.TEST_DATABASE_URL;
const runId = process.argv[2];
if (!connectionString || !runId) throw new Error("TEST_DATABASE_URL and runId are required.");

const pool = new Pool({ connectionString });
const store = new PostgresExecutionStore(pool, "tenant-a");
const workerId = "gap021-crash-before-response";
const lease = await store.acquireLease(runId, workerId, 1_000);
if (!lease) throw new Error("Child process could not acquire the run lease.");

const stepInput = { recipient: "customer-21", message: "one durable provider effect" };
const key = `${runId}:send`;
await store.beginCapability(key, runId, "send", hashCapabilityPayload(stepInput), 1);

// This table models a provider's durable acceptance record. The child commits the
// external effect, then dies before completing the Core receipt: the classic lost-response window.
await pool.query(
  "INSERT INTO gap021_provider_effects(run_id, effect_key) VALUES ($1, $2)",
  [runId, key],
);
process.stdout.write(JSON.stringify({ ready: true, lease }) + "\n");

// Keep the process alive until the parent sends SIGKILL.
setInterval(() => undefined, 60_000);
