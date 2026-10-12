// Default: read-only plan. Apply only the exact reviewed snapshot, with model calls disabled.
// node --env-file=.env scripts/refresh-selection.ts --run-id selection60-20261012 --out /private/preview.json
// node --env-file=.env scripts/refresh-selection.ts --run-id selection60-20261012 --apply --expected-plan <hash> --out /private/applied.json
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { refreshSelection } from "@aihot/backend/editorial/selection-refresh";
import { closeDb } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { stopBoss } from "@aihot/backend/jobs/queue";

const { values } = parseArgs({ options: {
  apply: { type: "boolean", default: false },
  "run-id": { type: "string" },
  "expected-plan": { type: "string" },
  out: { type: "string" },
} });
try {
  if (config.modelCallsEnabled) throw new Error("set MODEL_CALLS_ENABLED=false for this model-free maintenance command");
  if (!values["run-id"]) throw new Error("--run-id is required");
  const result = await refreshSelection({ apply: values.apply, runId: values["run-id"], expectedPlan: values["expected-plan"] });
  if (values.out) writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  const { baseline, ...summary } = result;
  console.log(JSON.stringify(summary));
} finally {
  await stopBoss();
  await closeDb();
}
