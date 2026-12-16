import { ConvexHttpClient } from "convex/browser";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  ComponentType,
  EmbedBuilder,
  GatewayIntentBits,
  Guild,
  GuildMember,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  Role,
  StringSelectMenuBuilder,
} from "discord.js";
import { api } from "./convex/_generated/api.js";
import { CARD_COLOR } from "./convex/brandColors.js";
import { isTeamRole } from "./convex/violations.js";
import type { Id } from "./convex/_generated/dataModel.js";
import { handleModText } from "./modCommands.js";
import {
  handleHelperText,
  handleLeaderboardCommand,
  leaderboardCommand,
} from "./helperCommand.js";
import {
  forwardFromCommand,
  handleForwardFromCommand,
  handleForwardText,
} from "./forwardFromCommand.js";
import {
  CHANNEL_SETTING_COMMANDS,
  channelSettingCommands,
  handleChannelSettingCommand,
} from "./channelSettingsCommand.js";
import {
  handleModChannelCommand,
  modChannelCommand,
} from "./modChannelCommand.js";
import {
  handleTagsAutocomplete,
  handleTagsCommand,
  tagsCommand,
} from "./tagCommand.js";
import {
  idList,
  isPublicChannel,
  MODERATOR_PERMISSIONS,
} from "./shared/memberChecks.js";
import {
  serializeAuthor,
  serializeChannel,
  serializeMessage,
  serializePartialMessage,
  serializeThread,
} from "./shared/discordUtils.js";

const apiToken = process.env.CONVEX_API_TOKEN;
if (!apiToken) throw new Error("Specify CONVEX_API_TOKEN as an env variable");

const autoReplyChannelId = process.env.AUTO_REPLY_CHANNEL_ID;
const resolvedTagId = process.env.DISCORD_RESOLVED_TAG_ID;
if (!autoReplyChannelId) {
  console.error(
    "AUTO_REPLY_CHANNEL_ID environment variable is not set: not replying.",
  );
} else {
  if (!resolvedTagId) {
    throw new Error("DISCORD_RESOLVED_TAG_ID environment variable is not set.");
  }
}

const verifiedRoleId = process.env.VERIFICATION_ROLE_ID;
let moderatorRoleIds: string[] = [];
let teamRoleIds: string[] = [];

const isTeam = (role: Role) =>
  teamRoleIds.includes(role.id) || isTeamRole(role.name);

const isModeratorMember = (member: GuildMember) =>
  member.permissions.any(MODERATOR_PERMISSIONS) ||
  member.roles.cache.some((r) => moderatorRoleIds.includes(r.id));

const deploymentUrl = process.env.CONVEX_URL;
if (!deploymentUrl) throw new Error("Specify CONVEX_URL as an env variable");
console.log(`Server address: ${deploymentUrl}`);
const convex = new ConvexHttpClient(deploymentUrl);

const ROLE_IDS_REFRESH_MS = 10 * 60_000;

const loadRoleIds = async () => {
  try {
    const ids = await convex.query(api.guildSettings.roleIds, { apiToken });
    moderatorRoleIds = idList(ids.moderatorRoleIds);
    teamRoleIds = idList(ids.teamRoleIds);
  } catch (e) {
    console.error("couldn't load role IDs from Convex", e);
  }
};

const bot = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent,
  ],
  // Without this, edits and deletes of messages sent before the bot (re)started are dropped.
  partials: [Partials.Message],
});

const BUILT_IN_COMMANDS = [
  tagsCommand,
  modChannelCommand,
  forwardFromCommand,
  ...channelSettingCommands,
  leaderboardCommand,
];

const registerCommands = async (guild: Guild) => {
  const commands = BUILT_IN_COMMANDS.map((c) => c.toJSON());
  try {
    await guild.commands.set(commands);
    console.log(
      `Registered ${commands.length} slash commands in ${guild.name}`,
    );
  } catch (e) {
    console.error(`Could not register slash commands in ${guild.name}:`, e);
  }
};

bot.on("clientReady", async () => {
  await loadRoleIds();
  setInterval(loadRoleIds, ROLE_IDS_REFRESH_MS);
  console.log(`Logged in as ${bot.user?.tag}!`);
  console.log(
    `Bot is in ${bot.guilds.cache.size} guilds: ${bot.guilds.cache.map((guild) => guild.name).join(", ")}`,
  );
  for (const guild of bot.guilds.cache.values()) await registerCommands(guild);
});

bot.on("guildCreate", async (guild) => {
  await registerCommands(guild);
});

bot.on("messageCreate", async (msg) => {
  if (await handleForwardText(msg, convex, apiToken)) return;
  const command = await handleModText(msg, convex, apiToken);
  if (command && msg.member && isModeratorMember(msg.member)) return;
  if (
    await handleHelperText(
      msg,
      convex,
      apiToken,
      !!msg.member && isModeratorMember(msg.member),
    )
  )
    return;
  let channel, thread;
  if (
    (msg.channel.type === ChannelType.PublicThread ||
      msg.channel.type === ChannelType.PrivateThread) &&
    msg.channel.parent
  ) {
    thread = serializeThread(msg.channel);
    channel = serializeChannel(msg.channel.parent);
  } else {
    thread = undefined;
    channel = serializeChannel(msg.channel);
  }

  const fromTeam = !!msg.member?.roles.cache.some(isTeam);
  const args = {
    author: serializeAuthor(msg),
    message: serializeMessage(msg),
    channel,
    thread,
    guildId: msg.guildId ?? undefined,
    pingedTeam:
      !fromTeam &&
      (msg.mentions.roles.some(isTeam) ||
        !!msg.mentions.members?.some((m) => m.roles.cache.some(isTeam))),
    pingedEveryone: msg.mentions.everyone,
    privateChannel: !msg.inGuild() || !isPublicChannel(msg.channel),
    fromModerator: !!msg.member && isModeratorMember(msg.member),
    fromTeam,
    apiToken,
  };
  console.log(
    `${args.author.username}: ${args.message.cleanContent} (${
      args.channel.id
    }/${args.thread?.id ?? ""})`,
  );
  try {
    await convex.mutation(api.discord.receiveMessage, args);
  } catch (e) {
    console.error(e);
  }
});

bot.on("messageUpdate", async (_oldMsg, newMsg) => {
  const args = {
    message: serializePartialMessage(newMsg),
    apiToken,
  };
  console.log("update message " + newMsg.id);
  try {
    await convex.mutation(api.discord.updateMessage, args);
  } catch (e) {
    console.error(e);
  }
});

bot.on("messageDelete", async (msg) => {
  console.log("delete message " + msg.id);
  try {
    await convex.mutation(api.discord.deleteMessage, { id: msg.id, apiToken });
  } catch (e) {
    console.error(e);
  }
});

bot.on("messageDeleteBulk", async (messages) => {
  for (const id of messages.keys()) {
    try {
      await convex.mutation(api.discord.deleteMessage, { id, apiToken });
    } catch (e) {
      console.error(e);
    }
  }
});

bot.on("threadCreate", async (thread) => {
  console.log(`new thread ${thread.id} "${thread.name}" in ${thread.parentId}`);
  if (autoReplyChannelId && thread.parentId === autoReplyChannelId) {
    // The bot opens a post to forward someone's message into it. Listen before anything else awaits, so the welcome
    // comes after the forwarded message.
    const forwarded =
      thread.ownerId === bot.user?.id
        ? thread.awaitMessages({
            filter: (m) => m.messageSnapshots.size > 0,
            max: 1,
            time: 15_000,
          })
        : null;
    try {
      const embed = new EmbedBuilder()
        .setColor("#d7b3cf")
        .setDescription(
          [
            `**Thanks for posting in <#${autoReplyChannelId}>.**`,
            "Reminder: If you have a [Convex Pro account](https://www.convex.dev/pricing), use the [Convex Dashboard](https://dashboard.convex.dev/) to file support tickets.",
            "",
            "- Provide context: What are you trying to achieve, what is the end-user interaction, what are you seeing? (full error message, command output, etc.)",
            "- Use [search.convex.dev](https://search.convex.dev) to search Docs, Stack, and Discord all at once.",
            "- Additionally, you can post your questions in the Convex Community's <#1228095053885476985> channel to receive a response from AI.",
            "- Avoid tagging staff unless specifically instructed.",
            "",
            "Thank you!",
          ].join("\n"),
        );

      const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("resolveThread")
          .setLabel("Mark as resolved")
          .setStyle(ButtonStyle.Success),
      );

      await forwarded;
      await thread.send({
        embeds: [embed],
        components: [actionRow],
      });

      const starter =
        thread.ownerId === bot.user?.id
          ? await thread.fetchStarterMessage().catch(() => null)
          : null;
      const askerId = starter?.mentions.users.first()?.id ?? thread.ownerId;
      const asker = askerId
        ? await thread.guild.members.fetch(askerId).catch(() => null)
        : null;
      if (verifiedRoleId && !asker?.roles.cache.has(verifiedRoleId)) {
        await thread.send({
          embeds: [
            new EmbedBuilder()
              .setColor("#d7b3cf")
              .setDescription(
                "Please connect your Convex account to your Discord profile to enhance our support. This connection allows us to offer you more efficient assistance and reduce spam.",
              ),
          ],
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setLabel("Verify")
                .setURL("https://dashboard.convex.dev/discord")
                .setStyle(ButtonStyle.Link),
            ),
          ],
        });
      }

      console.log(`Auto-reply sent to new support thread: ${thread.id}`);
    } catch (error) {
      console.error(`Failed to send auto-reply to thread ${thread.id}:`, error);
    }
  }
});

bot.on("threadUpdate", async (oldThread, newThread) => {
  const args = {
    previous: serializeThread(oldThread),
    thread: serializeThread(newThread),
    apiToken,
  };
  console.log("update thread " + newThread.id);
  try {
    await convex.mutation(api.discord.updateThread, args);
  } catch (e) {
    console.error(e);
  }
});

bot.on("threadDelete", async (thread) => {
  console.log("delete thread " + thread.id);
  try {
    await convex.mutation(api.discord.deleteThread, {
      id: thread.id,
      apiToken,
    });
  } catch (e) {
    console.error(e);
  }
});

const MOD_APPROVAL_PERMISSION = {
  delete: PermissionFlagsBits.ManageMessages,
  timeout: PermissionFlagsBits.ModerateMembers,
  kick: PermissionFlagsBits.KickMembers,
  ban: PermissionFlagsBits.BanMembers,
  warn: PermissionFlagsBits.ModerateMembers,
  untimeout: PermissionFlagsBits.ModerateMembers,
  unban: PermissionFlagsBits.BanMembers,
} as const;

const ALERT_PERMISSION = {
  ban: PermissionFlagsBits.BanMembers,
  kick: PermissionFlagsBits.KickMembers,
  timeout: PermissionFlagsBits.ModerateMembers,
  warn: PermissionFlagsBits.ModerateMembers,
  dismiss: PermissionFlagsBits.ModerateMembers,
} as const;
const ALERT_LABEL = {
  ban: "Ban",
  kick: "Kick",
  timeout: "Timeout (7 days)",
  warn: "Warn",
  dismiss: "Dismissed and timeout lifted",
} as const;

bot.on("error", (error) => console.error("discord client error", error));

bot.on("interactionCreate", async (interaction) => {
  if (interaction.isAutocomplete() && interaction.commandName === "tags") {
    await handleTagsAutocomplete(interaction, convex, apiToken);
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "tags") {
    await handleTagsCommand(interaction, convex, apiToken);
    return;
  }

  if (
    interaction.isChatInputCommand() &&
    interaction.commandName === "forwardfrom"
  ) {
    await handleForwardFromCommand(interaction, convex, apiToken);
    return;
  }

  if (
    interaction.isChatInputCommand() &&
    interaction.commandName === "modchannel"
  ) {
    await handleModChannelCommand(interaction, convex, apiToken);
    return;
  }

  if (
    interaction.isChatInputCommand() &&
    CHANNEL_SETTING_COMMANDS.includes(interaction.commandName)
  ) {
    await handleChannelSettingCommand(interaction, convex, apiToken);
    return;
  }

  if (
    interaction.isChatInputCommand() &&
    interaction.commandName === "leaderboard"
  ) {
    await handleLeaderboardCommand(
      interaction,
      convex,
      apiToken,
      interaction.inCachedGuild() && isModeratorMember(interaction.member),
    );
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("undo:")) {
    await interaction.deferUpdate();
    const [, action, actionId] = interaction.customId.split(":");
    const needed =
      action === "ban"
        ? PermissionFlagsBits.BanMembers
        : PermissionFlagsBits.ModerateMembers;
    if (!interaction.memberPermissions?.has(needed)) {
      await interaction.followUp({
        content: `You need permission to ${action} members to undo this.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const original = interaction.message.embeds[0];
    const withFooter = (text: string, keepButton = false) => ({
      components: keepButton ? interaction.message.components : [],
      embeds: original
        ? [
            EmbedBuilder.from(original)
              .setColor(CARD_COLOR.muted)
              .setFooter({ text }),
          ]
        : [],
      allowedMentions: { parse: [] },
    });
    try {
      await interaction.editReply(
        withFooter(`Undoing, asked by ${interaction.user.username}`),
      );
      const result = await convex.action(api.moderation_node.undo, {
        actionId: actionId as Id<"moderationActions">,
        decidedBy: interaction.user.id,
        apiToken,
      });
      await interaction.editReply(
        withFooter(
          result.ok
            ? `Undone by ${interaction.user.username}`
            : `Not undone (${result.status ?? "not found"})`,
          !result.ok,
        ),
      );
    } catch (e) {
      console.error(e);
      await interaction.followUp({
        content: "Something went wrong.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("alert:")) {
    await interaction.deferUpdate();
    const [, choice, alertId] = interaction.customId.split(":");
    const needed = ALERT_PERMISSION[choice as keyof typeof ALERT_PERMISSION];
    if (!needed || !interaction.memberPermissions?.has(needed)) {
      await interaction.followUp({
        content: `You need permission to ${choice} members to press this.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      const result = await convex.mutation(api.moderation.decideAlert, {
        alertId: alertId as Id<"modAlerts">,
        choice: choice as keyof typeof ALERT_PERMISSION,
        decidedBy: interaction.user.id,
        apiToken,
      });
      const original = interaction.message.embeds[0];
      const label = ALERT_LABEL[choice as keyof typeof ALERT_LABEL];
      await interaction.editReply({
        components: [],
        embeds: original
          ? [
              EmbedBuilder.from(original)
                .setColor(CARD_COLOR.muted)
                .setFooter({
                  text: result.ok
                    ? `${label} requested by ${interaction.user.username}, see the mod channel`
                    : `Already handled (${result.status ?? "not found"})`,
                }),
            ]
          : [],
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      console.error(e);
      await interaction.followUp({
        content: "Something went wrong.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("tag:edit:")) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (
      !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
    ) {
      await interaction.editReply({
        content: "You need Manage Messages to edit tags.",
      });
      return;
    }
    try {
      const decisionId = interaction.customId.split(
        ":",
      )[2] as Id<"tagDecisions">;
      const decision = await convex.query(api.tags.getDecisionForEdit, {
        decisionId,
        apiToken,
      });
      const thread = decision
        ? await interaction.guild?.channels.fetch(decision.discordThreadId)
        : null;
      const forum = thread?.isThread() ? thread.parent : null;
      if (!thread?.isThread() || forum?.type !== ChannelType.GuildForum) {
        await interaction.editReply({
          content: "I can't find that post any more.",
        });
        return;
      }
      const options = forum.availableTags.slice(0, 25).map((t) => ({
        label: t.name.slice(0, 100),
        value: t.id,
        default: thread.appliedTags.includes(t.id),
      }));
      const menu = new StringSelectMenuBuilder()
        .setCustomId(`tag:pick:${decisionId}:${interaction.message.id}`)
        .setPlaceholder("Choose the tags for this post")
        .setMinValues(0)
        .setMaxValues(Math.min(5, options.length))
        .addOptions(options);
      await interaction.editReply({
        content:
          "Pick the tags this post should have. Your choice replaces its current tags.",
        components: [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
        ],
      });
    } catch (e) {
      console.error(e);
      await interaction.editReply({
        content: "Something went wrong.",
      });
    }
    return;
  }
  if (
    interaction.isStringSelectMenu() &&
    interaction.customId.startsWith("tag:pick:")
  ) {
    await interaction.deferUpdate();
    if (
      !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
    ) {
      await interaction.followUp({
        content: "You need Manage Messages to edit tags.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      const [, , decisionId, cardMessageId] = interaction.customId.split(":");
      const decision = await convex.query(api.tags.getDecisionForEdit, {
        decisionId: decisionId as Id<"tagDecisions">,
        apiToken,
      });
      const thread = decision
        ? await interaction.guild?.channels.fetch(decision.discordThreadId)
        : null;
      const forum = thread?.isThread() ? thread.parent : null;
      if (!thread?.isThread() || forum?.type !== ChannelType.GuildForum) {
        await interaction.editReply({
          content: "I can't find that post any more.",
          components: [],
        });
        return;
      }
      const chosen = interaction.values;
      await thread.setAppliedTags(
        chosen,
        `Edited by ${interaction.user.username}`,
      );
      await convex.mutation(api.tags.recordEdit, {
        decisionId: decisionId as Id<"tagDecisions">,
        appliedTagIds: chosen,
        editedBy: interaction.user.id,
        apiToken,
      });
      const names = chosen.flatMap((id) => {
        const name = forum.availableTags.find((t) => t.id === id)?.name;
        return name ? [name] : [];
      });
      const channel = interaction.channel;
      const card =
        channel && "messages" in channel
          ? await channel.messages.fetch(cardMessageId).catch(() => null)
          : null;
      const original = card?.embeds[0];
      if (card && original) {
        await card.edit({
          embeds: [
            EmbedBuilder.from(original)
              .setFields([
                ...original.fields
                  .filter((f) => f.name !== "Edited by")
                  .map((f) => ({
                    name: f.name,
                    value:
                      f.name === "Type of thread"
                        ? names.join(", ") || "None"
                        : f.value,
                    inline: f.inline,
                  })),
                {
                  name: "Edited by",
                  value: `<@${interaction.user.id}>`,
                  inline: true,
                },
              ])
              .setFooter({ text: `Edited by ${interaction.user.username}` }),
          ],
        });
      }
      await interaction.editReply({
        content: `Tags updated: ${names.join(", ") || "none"}.`,
        components: [],
      });
    } catch (e) {
      console.error(e);
      await interaction.followUp({
        content: "Something went wrong.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("tag:undo:")) {
    await interaction.deferUpdate();
    if (
      !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
    ) {
      await interaction.followUp({
        content: "You need Manage Messages to undo a tag.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      const result = await convex.mutation(api.tags.undoDecision, {
        decisionId: interaction.customId.split(":")[2] as Id<"tagDecisions">,
        undoneBy: interaction.user.id,
        apiToken,
      });
      const original = interaction.message.embeds[0];
      await interaction.editReply({
        components: [],
        embeds: original
          ? [
              (result.ok
                ? EmbedBuilder.from(original).addFields({
                    name: "Undone by",
                    value: `<@${interaction.user.id}>`,
                    inline: true,
                  })
                : EmbedBuilder.from(original)
              )
                .setColor(CARD_COLOR.muted)
                .setFooter({
                  text: result.ok
                    ? "Tags removed"
                    : `Already handled (${result.status ?? "not found"})`,
                }),
            ]
          : [],
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      console.error(e);
      await interaction.followUp({
        content: "Something went wrong.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("mod:")) {
    await interaction.deferUpdate();
    const [, decision, action, actionId] = interaction.customId.split(":");
    const needed =
      MOD_APPROVAL_PERMISSION[action as keyof typeof MOD_APPROVAL_PERMISSION];
    if (!needed || !interaction.memberPermissions?.has(needed)) {
      await interaction.followUp({
        content: `You need permission to ${action} members to decide this.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      const result = await convex.mutation(api.moderation.decide, {
        actionId: actionId as Id<"moderationActions">,
        approve: decision === "approve",
        decidedBy: interaction.user.id,
        apiToken,
      });
      await interaction.editReply({
        components: [],
        content: result.ok
          ? `${decision === "approve" ? "Approved" : "Rejected"} by <@${interaction.user.id}>`
          : `Already handled (${result.status ?? "not found"})`,
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      console.error(e);
      await interaction.followUp({
        content: "Something went wrong.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (interaction.isButton() && interaction.customId === "resolveThread") {
    if (
      !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
    ) {
      await interaction.reply({
        content: "Only moderators can change whether this is resolved.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferUpdate();
    let [button, revertButton] = [
      {
        label: "Mark as unresolved",
        style: ButtonStyle.Secondary as
          | ButtonStyle.Primary
          | ButtonStyle.Secondary,
      },
      {
        label: "Mark as resolved",
        style: ButtonStyle.Primary as
          | ButtonStyle.Primary
          | ButtonStyle.Secondary,
      },
    ];
    try {
      const thread = await bot.channels.fetch(interaction.channelId);
      if (!thread?.isThread()) {
        console.error(
          "Failed to fetch thread to resolve.",
          interaction.channelId,
          thread?.type,
        );
        return;
      }

      if (!resolvedTagId) {
        throw new Error(
          "DISCORD_RESOLVED_TAG_ID environment variable is not set.",
        );
      }

      const currentTags = thread.appliedTags;
      if (currentTags.includes(resolvedTagId)) {
        await thread.setAppliedTags(
          currentTags.filter((tag) => tag !== resolvedTagId),
        );
        [button, revertButton] = [revertButton, button];
      } else {
        await thread.setAppliedTags([...currentTags, resolvedTagId]);
      }

      await interaction.editReply({
        components: [
          {
            type: ComponentType.ActionRow,
            components: [
              {
                customId: "resolveThread",
                type: ComponentType.Button,
                disabled: false,
                ...button,
              },
            ],
          },
        ],
      });
    } catch (error) {
      console.error("Error resolving thread:", error);

      await interaction.followUp({
        content: "Failed to resolve thread. Please try again later.",
        flags: MessageFlags.Ephemeral,
      });

      await interaction.editReply({
        components: [
          {
            type: ComponentType.ActionRow,
            components: [
              {
                customId: "resolveThread",
                type: ComponentType.Button,
                disabled: false,
                ...revertButton,
              },
            ],
          },
        ],
      });
    }
  }
});

bot.on("guildMemberAdd", async (member) => {
  try {
    await convex.action(api.verification.addRoleIfAccountLinked, {
      discordUserId: member.id,
      apiToken,
    });
  } catch (e) {
    console.error(e);
  }
});

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
if (!DISCORD_TOKEN) throw "Need DISCORD_TOKEN env variable";

bot.login(DISCORD_TOKEN);
