import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval(
  "Sync discord support threads with Algolia",
  { minutes: 1 }, // Every minute
  internal.algolia.index
);
crons.weekly(
  "Halve helper points",
  { dayOfWeek: "monday", hourUTC: 4, minuteUTC: 17 },
  internal.helpPoints.decay,
  {},
);
crons.weekly(
  "Weekly moderation digest",
  { dayOfWeek: "monday", hourUTC: 14, minuteUTC: 23 },
  internal.moderation_node.postDigest,
);
export default crons;
