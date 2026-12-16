import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval(
  "Sync discord support threads with Algolia",
  { minutes: 1 }, // Every minute
  internal.algolia.index
);
crons.cron("Halve helper points", "17 4 * * 1", internal.helpPoints.decay, {});
crons.cron(
  "Weekly moderation digest",
  "23 14 * * 1",
  internal.moderation_node.postDigest,
);
export default crons;
