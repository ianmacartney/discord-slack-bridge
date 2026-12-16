import aggregate from "@convex-dev/aggregate/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    CONVEX_API_TOKEN: v.string(),
    DISCORD_TOKEN: v.string(),
    DISCORD_RESOLVED_TAG_ID: v.string(),
    SLACK_TOKEN: v.string(),
    ALGOLIA_API_KEY: v.optional(v.string()),
    VERIFICATION_DISCORD_TOKEN: v.optional(v.string()),
    VERIFICATION_GUILD_ID: v.optional(v.string()),
    VERIFICATION_ROLE_ID: v.optional(v.string()),
    VERIFICATION_WEBHOOK_TOKEN: v.optional(v.string()),
    AUTO_REPLY_CHANNEL_ID: v.optional(v.string()),
    MODERATION_EXEMPT_USER_IDS: v.optional(v.string()),
    MODERATOR_ROLE_IDS: v.optional(v.string()),
    TEAM_ROLE_IDS: v.optional(v.string()),
    MODERATION_ALLOW_BOT_TARGETS: v.optional(v.string()),
  },
});

app.use(rateLimiter);
app.use(aggregate, { name: "helperRanks" });

export default app;
