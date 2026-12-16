import type { ConvexHttpClient } from "convex/browser";
import {
  ChatInputCommandInteraction,
  Message,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { api } from "./convex/_generated/api.js";
import { errorText } from "./shared/discordUtils.js";

const askerOf = async (msg: Message) => {
  if (!msg.channel.isThread()) return null;
  const thread = msg.channel;
  if (thread.ownerId !== msg.client.user.id) return thread.ownerId;
  const starter = await thread.fetchStarterMessage().catch(() => null);
  return starter?.mentions.users.first()?.id ?? null;
};

const pointsText = (total: number) => {
  const rounded = Math.round(total * 10) / 10;
  return `${rounded} point${rounded === 1 ? "" : "s"}`;
};

export const handleHelperText = async (
  msg: Message,
  convex: ConvexHttpClient,
  apiToken: string,
  moderator: boolean,
) => {
  if (msg.content.trim().toLowerCase() !== "!helper" || !msg.inGuild())
    return false;
  const tell = (content: string) =>
    msg
      .reply({ content, allowedMentions: { parse: [], repliedUser: false } })
      .catch(() => {});
  if (!moderator && (await askerOf(msg)) !== msg.author.id) {
    await tell(
      "Only the person who asked, or a moderator, can give a helper point.",
    );
    return true;
  }
  const target = msg.reference?.messageId
    ? await msg.fetchReference().catch(() => null)
    : null;
  if (!target) {
    await tell("Reply to the helpful message with `!helper`.");
    return true;
  }
  if (target.author.bot) {
    await tell("Bots don't collect helper points.");
    return true;
  }
  let total: number;
  try {
    total = await convex.mutation(api.helpPoints.give, {
      discordUserId: target.author.id,
      discordMessageId: target.id,
      givenBy: msg.author.id,
      apiToken,
    });
  } catch (e) {
    await tell(errorText(e));
    return true;
  }
  await target.react("🙏").catch(() => {});
  await target
    .reply({
      content: `<@${target.author.id}> got a helper point from <@${msg.author.id}>. They have ${pointsText(total)}.`,
      allowedMentions: { parse: [] },
    })
    .catch((e) => console.error("couldn't announce a helper point", e));
  await msg.delete().catch(() => {});
  return true;
};

export const leaderboardCommand = new SlashCommandBuilder()
  .setName("leaderboard")
  .setDescription(
    "The most helpful members, by helper points (moderators only)",
  )
  .addIntegerOption((o) =>
    o
      .setName("count")
      .setDescription("How many (default 15)")
      .setMinValue(1)
      .setMaxValue(25),
  )
  .addUserOption((o) =>
    o.setName("user").setDescription("Show only this member's points"),
  );

export const handleLeaderboardCommand = async (
  interaction: ChatInputCommandInteraction,
  convex: ConvexHttpClient,
  apiToken: string,
  isModerator: boolean,
) => {
  if (!isModerator) {
    await interaction.reply({
      content: "Only moderators can use this.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const picked = interaction.options.getUser("user");
    const { helpers, rows } = await convex.query(api.helpPoints.leaderboard, {
      limit: interaction.options.getInteger("count") ?? undefined,
      discordUserId: picked?.id,
      apiToken,
    });
    if (picked) {
      const row = rows[0];
      await interaction.editReply(
        row
          ? `<@${picked.id}> has ${pointsText(row.points)}, #${row.rank} of ${helpers}.`
          : `<@${picked.id}> has no helper points.`,
      );
      return;
    }
    await interaction.editReply(
      rows.length
        ? rows
            .map(
              (r) => `${r.rank}. <@${r.discordUserId}> ${pointsText(r.points)}`,
            )
            .join("\n")
        : "Nobody has helper points yet.",
    );
  } catch (e) {
    await interaction.editReply(errorText(e));
  }
};
