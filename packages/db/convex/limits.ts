import { MINUTE, RateLimiter, SECOND } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";

const limiter = new RateLimiter(components.rateLimiter, {
  // One forwarded support post per person every 5 minutes, so the bot doesn't overdo it.
  helpFollowUp: {
    kind: "token bucket",
    rate: 1,
    period: 5 * MINUTE,
    capacity: 1,
  },
  raidCheck: { kind: "fixed window", rate: 5, period: 10 * SECOND },
  helpedCredit: { kind: "fixed window", rate: 1, period: 24 * 60 * MINUTE },
});

type LimitName = keyof NonNullable<typeof limiter.limits>;;

/** Uses up one token for this person. `ok` is false when they're over the limit. */
export function limitPerPerson(
  ctx: Parameters<typeof limiter.limit>[0],
  name: LimitName,
  discordUserId: string,
) {
  return limiter.limit(ctx, name, { key: discordUserId });
}
