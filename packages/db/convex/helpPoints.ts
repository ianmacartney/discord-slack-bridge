import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { DatabaseReader, internalMutation } from "./_generated/server";
import { apiMutation, apiQuery } from "./apiFunctions";
import { limitPerPerson } from "./limits";

export const SMALLEST_POINT = 0.1;

const ROWS_SAMPLE = 5000;

const totalFor = async (db: DatabaseReader, discordUserId: string) =>
  (
    await db
      .query("helpPoints")
      .withIndex("by_discordUserId", (q) =>
        q.eq("discordUserId", discordUserId),
      )
      .take(1000)
  ).reduce((sum, row) => sum + row.points, 0);

export const give = apiMutation({
  args: {
    discordUserId: v.string(),
    discordMessageId: v.string(),
    givenBy: v.string(),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    if (args.discordUserId === args.givenBy) {
      throw new ConvexError("You can't give yourself a helper point.");
    }
    const already = await ctx.db
      .query("helpPoints")
      .withIndex("by_discordMessageId", (q) =>
        q.eq("discordMessageId", args.discordMessageId),
      )
      .first();
    if (already) {
      throw new ConvexError("That message already got a helper point.");
    }
    const limit = await limitPerPerson(
      ctx,
      "helpedCredit",
      `${args.givenBy}:${args.discordUserId}`,
    );
    if (!limit.ok) {
      throw new ConvexError("You already gave them a point today.");
    }
    await ctx.db.insert("helpPoints", { ...args, points: 1 });
    return await totalFor(ctx.db, args.discordUserId);
  },
});

export const decay = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query("helpPoints")
      .paginate({ numItems: 200, cursor: cursor ?? null });
    for (const row of page.page) {
      const points = row.points / 2;
      if (points < SMALLEST_POINT) await ctx.db.delete("helpPoints", row._id);
      else await ctx.db.patch("helpPoints", row._id, { points });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.helpPoints.decay, {
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

export const leaderboard = apiQuery({
  args: {
    limit: v.optional(v.number()),
    discordUserId: v.optional(v.string()),
  },
  returns: v.object({
    helpers: v.number(),
    rows: v.array(
      v.object({
        discordUserId: v.string(),
        points: v.number(),
        rank: v.number(),
      }),
    ),
  }),
  handler: async ({ db }, { limit, discordUserId }) => {
    const totals = new Map<string, number>();
    for (const row of await db.query("helpPoints").take(ROWS_SAMPLE)) {
      totals.set(
        row.discordUserId,
        (totals.get(row.discordUserId) ?? 0) + row.points,
      );
    }
    const ranked = [...totals]
      .sort((a, b) => b[1] - a[1])
      .map(([id, points], i) => ({ discordUserId: id, points, rank: i + 1 }));
    const n = Math.min(Math.max(Math.floor(limit ?? 15), 1), 25);
    return {
      helpers: ranked.length,
      rows: discordUserId
        ? ranked.filter((r) => r.discordUserId === discordUserId)
        : ranked.slice(0, n),
    };
  },
});
