"use node";

import { v } from "convex/values";
import {
  ActionRowBuilder,
  APIChannel,
  APIDMChannel,
  APIGuild,
  APIGuildMember,
  APIInvite,
  APIUser,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  EmbedBuilder,
  REST,
  RESTJSONErrorCodes,
  Routes,
} from "discord.js";
import {
  isModerator,
  outranksMember,
  TEAM_ROLE_ID,
} from "../shared/memberChecks";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { ActionCtx, env, internalAction } from "./_generated/server";
import { apiAction } from "./apiFunctions";
import { discordRest, sendMessage } from "./discord_node";
import { CARD_COLOR } from "./brandColors";
import { isTeamRole, VIOLATION_TITLES } from "./violations";

const UNDO_KINDS = new Set(["unban", "untimeout"]);

const safetyBlock = (
  guild: APIGuild,
  targetId: string,
  member: APIGuildMember | null,
  me: APIGuildMember,
  banImmuneRoleIds: string[],
) => {
  const exempt = (env.MODERATION_EXEMPT_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim());
  if (exempt.includes(targetId)) return "target is on the exempt list";
  if (targetId === me.user.id) return "target is the moderation bot itself";
  if (targetId === guild.owner_id) return "target is the server owner";
  if (!member) return null;
  if (member.user.bot && env.MODERATION_ALLOW_BOT_TARGETS !== "true")
    return "target is a bot";
  if (isModerator(guild, member)) return "target is an admin or moderator";
  if (
    guild.roles.some(
      (r) =>
        member.roles.includes(r.id) &&
        (r.id === TEAM_ROLE_ID || isTeamRole(r.name)),
    )
  )
    return "target is on the Convex team";
  if (member.roles.some((id) => banImmuneRoleIds.includes(id)))
    return "target has a ban-immune role";
  if (!outranksMember(guild, me, member))
    return "target's top role is not below the bot's";
  return null;
};

const guildIdOf = async (
  rest: REST,
  action: { guildId?: string; channelId?: string },
) => {
  if (action.guildId) return action.guildId;
  if (!action.channelId) return null;
  const channel = (await rest
    .get(Routes.channel(action.channelId))
    .catch(() => null)) as APIChannel | null;
  return channel && "guild_id" in channel ? channel.guild_id ?? null : null;
};

const modChannelOf = (
  ctx: ActionCtx,
  guildId: string | null,
): Promise<string | null> =>
  ctx.runQuery(internal.guildSettings.modChannelFor, { guildId });

const minutesText = (minutes?: number) =>
  !minutes
    ? "a while"
    : minutes % 1440 === 0
      ? `${minutes / 1440} day${minutes === 1440 ? "" : "s"}`
      : minutes % 60 === 0
        ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}`
        : `${minutes} minutes`;

const buttonRow = (
  alertId: Id<"modAlerts">,
  buttons: [string, string, ButtonStyle][],
) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(
    buttons.map(([choice, label, style]) =>
      new ButtonBuilder()
        .setCustomId(`alert:${choice}:${alertId}`)
        .setLabel(label)
        .setStyle(style),
    ),
  );

const postAlertCard = async (
  ctx: ActionCtx,
  rest: REST,
  alertId: Id<"modAlerts">,
) => {
  const alert: Doc<"modAlerts"> | null = await ctx.runQuery(
    internal.moderation.getAlert,
    {
      alertId,
    },
  );
  if (!alert) return;
  const modChannelId = await modChannelOf(
    ctx,
    alert.guildId ?? (await guildIdOf(rest, alert)),
  );
  if (!modChannelId) return;
  const timeout: Doc<"moderationActions"> | null = alert.timeoutActionId
    ? await ctx.runQuery(internal.moderation.get, {
        actionId: alert.timeoutActionId,
      })
    : null;
  const taken = alert.review
    ? "Nothing yet: a moderator decides"
    : timeout?.status === "skipped"
      ? "Message deleted; they left before the timeout"
      : timeout
        ? `Message deleted, timed out for ${minutesText(timeout.durationMinutes)}`
        : "Message deleted";
  const quote = alert.content.slice(0, 900) || "(no text)";
  const embed = new EmbedBuilder()
    .setColor(alert.review ? CARD_COLOR.warning : CARD_COLOR.danger)
    .setTitle(VIOLATION_TITLES[alert.kind] ?? "Rule violation detected")
    .setDescription(
      `>>> ${alert.kind === "nsfw_or_violent" ? `||${quote}||` : quote}`,
    )
    .addFields(
      { name: "User", value: `<@${alert.targetDiscordUserId}>`, inline: true },
      ...(alert.channelId
        ? [{ name: "Channel", value: `<#${alert.channelId}>`, inline: true }]
        : []),
      ...(alert.confidence !== undefined
        ? [
            {
              name: "Confidence",
              value: `${Math.round(alert.confidence * 100)}%`,
              inline: true,
            },
          ]
        : []),
      { name: "Why", value: alert.reason.slice(0, 1000) },
      { name: "Actions taken", value: taken },
    )
    .setTimestamp()
    .setFooter({
      text: alert.review
        ? "Press a button to decide."
        : !timeout
          ? "Press a button."
          : "Press a button. Dismiss lifts the timeout if this was a mistake.",
    });
  const buttons: [string, string, ButtonStyle][] = [
    ["ban", "Ban", ButtonStyle.Danger],
    ["kick", "Kick", ButtonStyle.Secondary],
    ["timeout", "Timeout 7 days", ButtonStyle.Secondary],
    ["warn", "Warn", ButtonStyle.Primary],
    ["dismiss", "Dismiss and undo", ButtonStyle.Secondary],
  ];
  const sent = await sendMessage(rest, modChannelId, {
    embeds: [embed.toJSON()],
    components: [buttonRow(alert._id, buttons).toJSON()],
    allowed_mentions: { parse: [] },
  });
  await ctx.runMutation(internal.moderation.setAlertNote, {
    alertId: alert._id,
    noteMessageId: sent.id,
  });
};

export const postAlert = internalAction({
  args: { alertId: v.id("modAlerts") },
  returns: v.null(),
  handler: async (ctx, { alertId }) => {
    try {
      await postAlertCard(ctx, discordRest(), alertId);
    } catch (error) {
      console.error("couldn't post a review card", error);
    }
    return null;
  },
});

const REMINDER_SECONDS = 30;
const REMINDERS: Record<
  string,
  (rules: string, selfPromo: string, support: string) => string
> = {
  dm_solicitation: (rules, _, support) =>
    `Per the ${rules}: support tickets go through the Convex dashboard or ${support}. ` +
    "The Convex team never asks you to go to another server or get help in DMs.",
  convex_self_promo: (_, selfPromo) =>
    `Thanks for sharing! Convex projects go in ${selfPromo}, please post it there.`,
  mass_mention: (rules) =>
    `Please don't use @everyone or @here (see the ${rules}). Ask in the right channel and people will see it.`,
  team_ping: (_, __, support) =>
    `Please don't tag the Convex team unless they asked you to. Post in ${support} and someone will help.`,
};

const postReminder = async (
  ctx: ActionCtx,
  rest: REST,
  guildId: string | null,
  channelId: string,
  targetDiscordUserId: string,
  kind: string,
) => {
  const text = REMINDERS[kind];
  if (!text || !guildId) return;
  try {
    const [guild, channels] = await Promise.all([
      rest.get(Routes.guild(guildId)) as Promise<APIGuild>,
      ctx.runQuery(internal.guildSettings.reminderChannelsFor, { guildId }),
    ]);
    const rules = channels.rulesChannelId ?? guild.rules_channel_id;
    const sent = await sendMessage(rest, channelId, {
      content: `<@${targetDiscordUserId}> ${text(
        rules ? `<#${rules}>` : "#rules",
        channels.selfPromoChannelId
          ? `<#${channels.selfPromoChannelId}>`
          : "the self-promo channel",
        channels.supportForumId
          ? `<#${channels.supportForumId}>`
          : "community-support",
      )}`,
      allowed_mentions: { users: [targetDiscordUserId] },
    });
    await new Promise((resolve) =>
      setTimeout(resolve, REMINDER_SECONDS * 1000),
    );
    await rest.delete(Routes.channelMessage(channelId, sent.id));
  } catch (error) {
    console.error("couldn't post a reminder", error);
  }
};

export const remind = internalAction({
  args: {
    channelId: v.string(),
    guildId: v.optional(v.string()),
    targetDiscordUserId: v.string(),
    kind: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { channelId, guildId, targetDiscordUserId, kind }) => {
    const rest = discordRest();
    await postReminder(
      ctx,
      rest,
      guildId ?? (await guildIdOf(rest, { channelId })),
      channelId,
      targetDiscordUserId,
      kind,
    );
    return null;
  },
});

const OUTCOME_CARD = {
  executed: {
    color: CARD_COLOR.danger,
    suffix: "",
    footer: () => "Done",
  },
  skipped: {
    color: CARD_COLOR.muted,
    suffix: " skipped",
    footer: (note?: string) =>
      `Not done: ${note ?? "a safety check blocked it"}`,
  },
} as const;

const logAction = async (
  ctx: ActionCtx,
  rest: REST,
  guildId: string,
  action: Doc<"moderationActions">,
  outcome: keyof typeof OUTCOME_CARD,
  note?: string,
) => {
  const fromChatCommand = action.category === "chat_command";
  if (
    !action.auto &&
    !fromChatCommand &&
    !action.undoes &&
    outcome === "executed"
  )
    return;
  if (action.action === "delete" && outcome !== "skipped") return;
  try {
    const modChannelId = await modChannelOf(ctx, guildId);
    if (!modChannelId) return;
    const who = action.decidedBy ? "Moderator" : "Automatic";
    const card = OUTCOME_CARD[outcome];
    const embed = new EmbedBuilder()
      .setColor(card.color)
      .setTitle(`${who} ${action.action}${card.suffix}`)
      .addFields(
        {
          name: "Target",
          value: `<@${action.targetDiscordUserId}>`,
          inline: true,
        },
        ...(action.durationMinutes
          ? [
              {
                name: "Duration",
                value: minutesText(action.durationMinutes),
                inline: true,
              },
            ]
          : []),
        ...(action.deleteMessageDays
          ? [
              {
                name: "Messages deleted",
                value: `Last ${action.deleteMessageDays} day(s)`,
                inline: true,
              },
            ]
          : []),
        ...(action.decidedBy
          ? [{ name: "By", value: `<@${action.decidedBy}>`, inline: true }]
          : []),
        { name: "Reason", value: action.reason.slice(0, 1000) || "None given" },
      )
      .setTimestamp()
      .setFooter({ text: card.footer(note) });
    const undoable =
      outcome === "executed" &&
      action.auto &&
      (action.action === "ban" || action.action === "timeout");
    await sendMessage(rest, modChannelId, {
      embeds: [embed.toJSON()],
      components: undoable
        ? [
            new ActionRowBuilder<ButtonBuilder>()
              .addComponents(
                new ButtonBuilder()
                  .setCustomId(`undo:${action.action}:${action._id}`)
                  .setLabel(action.action === "ban" ? "Unban" : "Lift timeout")
                  .setStyle(ButtonStyle.Secondary),
              )
              .toJSON(),
          ]
        : [],
      allowed_mentions: { parse: [] },
    });
  } catch (error) {
    console.error("couldn't log an action to the mod channel", error);
  }
};

const report = async (
  ctx: ActionCtx,
  rest: REST,
  guildId: string,
  action: Doc<"moderationActions">,
) => {
  if (action.alertId && action.auto) {
    const alert: Doc<"modAlerts"> | null = await ctx.runQuery(
      internal.moderation.getAlert,
      {
        alertId: action.alertId,
      },
    );
    const primary =
      action.action === "timeout" ||
      (action.action === "delete" && !alert?.timeoutActionId);
    if (primary) {
      await postAlertCard(ctx, rest, action.alertId).catch((error) =>
        console.error("couldn't post a rule-violation card", error),
      );
    }
    return;
  }
  await logAction(ctx, rest, guildId, action, "executed");
};

export const execute = internalAction({
  args: { actionId: v.id("moderationActions") },
  returns: v.null(),
  handler: async (ctx, { actionId }): Promise<null> => {
    const action: Doc<"moderationActions"> | null = await ctx.runQuery(
      internal.moderation.get,
      {
        actionId,
      },
    );
    if (!action) return null;
    const runnable =
      action.status === "approved" ||
      (action.status === "proposed" && action.auto);
    if (!runnable) return null;

    const finish = async (
      status: "executed" | "skipped" | "failed",
      note?: string,
    ): Promise<null> => {
      await ctx.runMutation(internal.moderation.setResult, {
        actionId,
        status,
        note,
      });
      return null;
    };

    const rest = discordRest();
    try {
      const guildId = await guildIdOf(rest, action);
      if (!guildId) return await finish("skipped", "server not found");
      const target = action.targetDiscordUserId;
      const [guild, botUser] = await Promise.all([
        rest.get(Routes.guild(guildId)) as Promise<APIGuild>,
        rest.get(Routes.user()) as Promise<APIUser>,
      ]);
      const [me, member, banImmuneRoleIds] = await Promise.all([
        rest.get(
          Routes.guildMember(guildId, botUser.id),
        ) as Promise<APIGuildMember>,
        (
          rest.get(
            Routes.guildMember(guildId, target),
          ) as Promise<APIGuildMember>
        ).catch(() => null),
        ctx.runQuery(internal.guildSettings.banImmuneRolesFor, { guildId }),
      ]);

      const blocked = UNDO_KINDS.has(action.action)
        ? null
        : safetyBlock(guild, target, member, me, banImmuneRoleIds);
      if (blocked) {
        await logAction(ctx, rest, guildId, action, "skipped", blocked);
        return await finish("skipped", blocked);
      }
      if (!member && !["delete", "ban", "unban"].includes(action.action)) {
        await finish("skipped", "target is no longer in the server");
        if (action.alertId && action.auto) {
          await report(ctx, rest, guildId, action);
        }
        return null;
      }

      const reason = action.reason.slice(0, 400);
      try {
        if (action.action === "delete") {
          if (!action.discordMessageId)
            return await finish("skipped", "no message to delete");
          await rest
            .delete(
              Routes.channelMessage(action.channelId, action.discordMessageId),
            )
            .catch((error) => {
              if (
                error instanceof DiscordAPIError &&
                error.code === RESTJSONErrorCodes.UnknownMessage
              ) {
                return;
              }
              throw error;
            });
        } else if (
          action.action === "timeout" ||
          action.action === "untimeout"
        ) {
          const until =
            action.action === "timeout"
              ? new Date(
                  Date.now() + (action.durationMinutes ?? 10) * 60 * 1000,
                ).toISOString()
              : null;
          await rest.patch(Routes.guildMember(guildId, target), {
            body: { communication_disabled_until: until },
            reason,
          });
        } else if (action.action === "warn") {
          const dm = (await rest.post(Routes.userChannels(), {
            body: { recipient_id: target },
          })) as APIDMChannel;
          await sendMessage(rest, dm.id, {
            embeds: [
              new EmbedBuilder()
                .setColor(CARD_COLOR.warning)
                .setTitle("A moderator has warned you")
                .setDescription(
                  `${action.reason}\n\nPlease read the community guidelines and rules before posting again.`,
                )
                .toJSON(),
            ],
          });
        } else if (action.action === "kick") {
          await rest.delete(Routes.guildMember(guildId, target), { reason });
        } else if (action.action === "unban") {
          await rest.delete(Routes.guildBan(guildId, target), { reason });
        } else {
          await rest.put(Routes.guildBan(guildId, target), {
            body: {
              delete_message_seconds:
                (action.deleteMessageDays ?? 0) * 24 * 60 * 60,
            },
            reason,
          });
        }
      } catch (error) {
        if (
          error instanceof DiscordAPIError &&
          error.code === RESTJSONErrorCodes.MissingPermissions
        ) {
          const why = "the bot lacks the permission";
          await logAction(ctx, rest, guildId, action, "skipped", why);
          return await finish("skipped", why);
        }
        throw error;
      }
      await report(ctx, rest, guildId, action);
      await finish("executed");
      const remindAfter =
        action.action === "delete" ||
        (action.action === "timeout" && !action.alertId);
      if (action.auto && remindAfter) {
        await postReminder(
          ctx,
          rest,
          guildId,
          action.channelId,
          target,
          action.category ?? "",
        );
      }
      return null;
    } catch (error) {
      return await finish(
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  },
});

export const checkInvites = internalAction({
  args: {
    messageId: v.id("messages"),
    channelId: v.string(),
    codes: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { messageId, channelId, codes }): Promise<null> => {
    const rest = discordRest();
    const guildId = await guildIdOf(rest, { channelId });
    for (const code of codes) {
      const invite = (await rest
        .get(Routes.invite(code))
        .catch(() => null)) as APIInvite | null;
      if (!invite || !guildId || invite.guild?.id !== guildId) {
        await ctx.runMutation(internal.moderation.inviteViolation, {
          messageId,
          code,
          confirmed: !!guildId && !!invite?.guild?.id,
        });
        return null;
      }
    }
    return null;
  },
});

export const postProposal = internalAction({
  args: { actionId: v.id("moderationActions") },
  returns: v.null(),
  handler: async (ctx, { actionId }) => {
    const action: Doc<"moderationActions"> | null = await ctx.runQuery(
      internal.moderation.get,
      {
        actionId,
      },
    );
    if (!action || action.status !== "proposed" || action.auto) return null;
    const rest = discordRest();
    try {
      const modChannelId = await modChannelOf(
        ctx,
        await guildIdOf(rest, action),
      );
      if (!modChannelId) {
        await ctx.runMutation(internal.moderation.setResult, {
          actionId,
          status: "skipped",
          note: "No mod channel is set, so there is nowhere to ask. An admin can set one with /modchannel.",
        });
        return null;
      }
      const embed = new EmbedBuilder()
        .setColor(CARD_COLOR.danger)
        .setTitle(`Proposed: ${action.action}`)
        .addFields(
          {
            name: "Target",
            value: `<@${action.targetDiscordUserId}>`,
            inline: true,
          },
          {
            name: "Category",
            value: action.category ?? "manual",
            inline: true,
          },
          { name: "Reason", value: action.reason },
        );
      if (action.durationMinutes) {
        embed.addFields({
          name: "Duration",
          value: minutesText(action.durationMinutes),
          inline: true,
        });
      }
      const id = (decision: string) =>
        `mod:${decision}:${action.action}:${actionId}`;
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(id("approve"))
          .setLabel("Approve")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(id("reject"))
          .setLabel("Reject")
          .setStyle(ButtonStyle.Secondary),
      );
      const sent = await sendMessage(rest, modChannelId, {
        embeds: [embed.toJSON()],
        components: [row.toJSON()],
        allowed_mentions: { parse: [] },
      });
      await ctx.runMutation(internal.moderation.setProposalMessage, {
        actionId,
        proposalMessageId: sent.id,
      });
    } catch (error) {
      await ctx.runMutation(internal.moderation.setResult, {
        actionId,
        status: "failed",
        note: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  },
});

const EMBED_FIELD_MAX = 1024;

const list = (counts: Record<string, number>, label = (k: string) => k) => {
  const lines = Object.entries(counts)
    .sort(([, a], [, b]) => b - a)
    .map(([k, n]) => `${label(k)}: ${n}`);
  let shown = lines.length;
  const text = () =>
    [
      ...lines.slice(0, shown),
      ...(shown < lines.length ? [`and ${lines.length - shown} more`] : []),
    ].join("\n");
  while (text().length > EMBED_FIELD_MAX) shown--;
  return text() || "None";
};

export const undo = apiAction({
  args: { actionId: v.id("moderationActions"), decidedBy: v.string() },
  returns: v.object({ ok: v.boolean(), status: v.optional(v.string()) }),
  handler: async (ctx, args): Promise<{ ok: boolean; status?: string }> => {
    const { status, undoId } = await ctx.runMutation(
      internal.moderation.recordUndo,
      args,
    );
    if (!undoId) return { ok: false, status };
    await ctx.runAction(internal.moderation_node.execute, { actionId: undoId });
    const done: Doc<"moderationActions"> | null = await ctx.runQuery(
      internal.moderation.get,
      { actionId: undoId },
    );
    return {
      ok: done?.status === "executed",
      status: done?.note ?? done?.status,
    };
  },
});

const tally = (keys: string[]) =>
  keys.reduce<Record<string, number>>(
    (acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }),
    {},
  );

const allPages = async <T>(
  load: (
    cursor: string | null,
  ) => Promise<{ rows: T[]; cursor: string; isDone: boolean }>,
) => {
  const rows: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await load(cursor);
    rows.push(...page.rows);
    if (page.isDone) return rows;
    cursor = page.cursor;
  }
};

export const postDigest = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const rest = discordRest();
    const guildIds: string[] = await ctx.runQuery(
      internal.moderation.guilds,
      {},
    );
    const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const guildId of guildIds) {
      const modChannelId = await modChannelOf(ctx, guildId);
      if (!modChannelId) continue;
      const done = await allPages((cursor) =>
        ctx.runQuery(internal.moderation.weekActions, {
          guildId,
          since,
          cursor,
        }),
      );
      const cards = await allPages((cursor) =>
        ctx.runQuery(internal.moderation.weekAlerts, {
          guildId,
          since,
          cursor,
        }),
      );
      const week = {
        actions: tally(done.map((a) => a.action)),
        byCategory: tally(done.filter((a) => a.auto).map((a) => a.category)),
        undone: done.filter((a) => a.undone).length,
        cards: cards.length,
        stillOpen: cards.filter((a) => a.open).length,
        decidedBy: tally(
          cards.flatMap((a) => (a.handledBy ? [a.handledBy] : [])),
        ),
      };
      const embed = new EmbedBuilder()
        .setColor(CARD_COLOR.muted)
        .setTitle("Moderation this week")
        .addFields(
          { name: "Actions", value: list(week.actions), inline: true },
          {
            name: "Automatic, by reason",
            value: list(week.byCategory, (k) => VIOLATION_TITLES[k] ?? k),
            inline: true,
          },
          {
            name: "Cards",
            value:
              `${week.cards} posted, ${week.stillOpen} still open\n` +
              `${week.undone} undone with Unban or Lift timeout`,
          },
          {
            name: "Decided by",
            value: list(week.decidedBy, (id) => `<@${id}>`),
          },
        )
        .setTimestamp();
      try {
        await sendMessage(rest, modChannelId, {
          embeds: [embed.toJSON()],
          allowed_mentions: { parse: [] },
        });
      } catch (error) {
        console.error(`couldn't post the digest in ${guildId}`, error);
      }
    }
    return null;
  },
});
