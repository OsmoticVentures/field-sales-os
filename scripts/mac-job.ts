/**
 * Run one email job the app filed for the Mac (src/lib/features/outbound/mac-jobs.ts),
 * on the Max plan: the same drafting function the tap would have called, with
 * NB_AI_CLI=1 so every model call is `claude -p` with the API key stripped.
 *
 *   npx tsx --conditions=react-server scripts/mac-job.ts '{"kind":"email_only","account_id":"..."}'
 *
 * Called by bridges/nutribiotic/note_reader.py for each claimed job. Prints the
 * outcome as one MACJOB_RESULT line; the reader writes it back for the tap.
 */
import { draftEmailOnly } from "../src/lib/features/outbound/email-only";
import { draftAccountPitch, draftAccountPitchFromReason } from "../src/lib/features/outbound/actions";
import type { MacJob } from "../src/lib/features/outbound/mac-jobs";

async function main() {
  const job = JSON.parse(process.argv[2] ?? "{}") as MacJob & { rep?: string };
  process.env.NB_SCRIPT_USER = job.rep || process.env.NB_SCRIPT_USER || "juan";
  if (process.env.NB_AI_CLI !== "1") throw new Error("NB_AI_CLI=1 is required: jobs are written on the Max plan only");
  if (!job.account_id) throw new Error("job has no account_id");

  let result: unknown;
  if (job.kind === "email_only") result = await draftEmailOnly(job.account_id);
  else if (job.kind === "account_pitch") result = await draftAccountPitch(job.account_id);
  else if (job.kind === "pitch_from_reason") result = await draftAccountPitchFromReason(job.account_id, job.reason);
  else throw new Error(`unknown job ${(job as { kind?: string }).kind}`);
  process.stdout.write(`\nMACJOB_RESULT ${JSON.stringify(result)}\n`);
}

main().then(
  () => process.exit(0),
  (e) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
