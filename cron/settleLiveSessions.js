/**
 * Railway Cron Job (one-shot). Run every 5 minutes.
 *
 * - finalizes finished live sessions (completed / no-show, credit + coach strikes)
 * - sends "starts within an hour" reminders
 * - expires live packages whose booking window ended
 *
 * Railway: Start command `npm run settle:live-sessions`, schedule `*\/5 * * * *`.
 * Local:   npm run settle:live-sessions -- --dry-run
 */
import "dotenv/config";
import { connectToMongo, disconnectFromMongo } from "../db.js";
import registerModels from "../registerModels.js";
import { runSettlementCycle } from "../services/liveSessionService.js";

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const connection = await connectToMongo();
  if (!connection) throw new Error("MongoDB connection failed");
  registerModels();
  const summary = await runSettlementCycle({ dryRun });
  console.log("[settleLiveSessions]", dryRun ? "(dry-run)" : "", JSON.stringify(summary));
}

main()
  .then(async () => {
    await disconnectFromMongo();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error("[settleLiveSessions] failed", err);
    try {
      await disconnectFromMongo();
    } catch {
      // ignore
    }
    process.exit(1);
  });
