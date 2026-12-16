import type { ConvexHttpClient } from "convex/browser";
import {
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandStringOption,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
} from "discord.js";
import { api } from "./convex/_generated/api.js";
import { announceToMods } from "./modLog.js";
import { errorText } from "./shared/discordUtils.js";

const MODEL_KINDS = [
  { name: "decisions (Jev)", value: "decision" },
  { name: "thread titles", value: "title" },
];

const actionOption =
  (choices: { name: string; value: string }[]) =>
  (o: SlashCommandStringOption) =>
    o
      .setName("action")
      .setDescription("What to do")
      .addChoices(...choices)
      .setRequired(true);

const modelCommand = new SlashCommandBuilder()
  .setName("model")
  .setDescription("Which AI models the bot uses")
  .setDefaultMemberPermissions(P.ManageGuild)
  .addStringOption(
    actionOption([
      { name: "show the models in use", value: "show" },
      { name: "use another model", value: "set" },
      { name: "go back to the default", value: "reset" },
    ]),
  )
  .addStringOption((o) =>
    o
      .setName("kind")
      .setDescription("For set and reset: which")
      .addChoices(...MODEL_KINDS),
  )
  .addStringOption((o) =>
    o
      .setName("model")
      .setDescription("For set: the model name, like typesafe/jev-1.14")
      .setMaxLength(100),
  );

export const settingsCommands = [modelCommand];
export const SETTINGS_COMMANDS = settingsCommands.map((c) => c.name);

type Outcome = { reply: string; change?: string };

const model = async (
  interaction: ChatInputCommandInteraction,
  guildId: string,
  convex: ConvexHttpClient,
  apiToken: string,
): Promise<Outcome> => {
  const sub = interaction.options.getString("action", true);
  if (sub === "show") {
    const m = await convex.query(api.guildSettings.getModels, {
      guildId,
      apiToken,
    });
    return {
      reply: `Decisions: \`${m.decision}\`\nThread titles: \`${m.title}\``,
    };
  }
  const kind = interaction.options.getString("kind") as
    | "decision"
    | "title"
    | null;
  if (!kind) return { reply: "Pick which kind of model." };
  const chosen = sub === "set" ? interaction.options.getString("model") : null;
  if (sub === "set" && !chosen) return { reply: "Give the model name." };
  const now = await convex.mutation(api.guildSettings.setModel, {
    guildId,
    kind,
    model: chosen,
    apiToken,
  });
  return {
    reply: `Now using \`${now}\` for ${kind}s.`,
    change: `Set the ${kind} model to \`${now}\``,
  };
};

const HANDLERS = {
  model,
};

export const handleSettingsCommand = async (
  interaction: ChatInputCommandInteraction,
  convex: ConvexHttpClient,
  apiToken: string,
) => {
  const guild = interaction.guild;
  if (!guild || !interaction.memberPermissions?.has(P.ManageGuild)) {
    await interaction.reply({
      content: "Only admins can use this.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const handler = HANDLERS[interaction.commandName as keyof typeof HANDLERS];
    const { reply, change } = await handler(
      interaction,
      guild.id,
      convex,
      apiToken,
    );
    await interaction.editReply(reply);
    if (change) {
      await announceToMods(guild, interaction, change, convex, apiToken);
    }
  } catch (e) {
    await interaction.editReply(errorText(e));
  }
};
