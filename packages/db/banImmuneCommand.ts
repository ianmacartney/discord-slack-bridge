import type { ConvexHttpClient } from "convex/browser";
import {
  ActionRowBuilder,
  ChatInputCommandInteraction,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits as P,
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
} from "discord.js";
import { api } from "./convex/_generated/api.js";
import { announceToMods } from "./modLog.js";

const PICK_SECONDS = 120;

export const banImmuneCommand = new SlashCommandBuilder()
  .setName("banimmune")
  .setDescription("Choose roles the bot never checks or acts on (admins only)")
  .setDefaultMemberPermissions(P.Administrator);

const roleList = (ids: string[]) =>
  ids.length ? ids.map((id) => `<@&${id}>`).join(", ") : "none";

export const handleBanImmuneCommand = async (
  interaction: ChatInputCommandInteraction,
  convex: ConvexHttpClient,
  apiToken: string,
) => {
  const guild = interaction.guild;
  if (!guild || !interaction.memberPermissions?.has(P.Administrator)) {
    await interaction.reply({
      content: "Only admins can use this.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const current = await convex.query(api.guildSettings.getBanImmuneRoles, {
      guildId: guild.id,
      apiToken,
    });
    const picker = await interaction.editReply({
      content: `Ban-immune roles: ${roleList(current)}. Pick any below, or clear them all.`,
      allowedMentions: { parse: [] },
      components: [
        new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
          new RoleSelectMenuBuilder()
            .setCustomId("banimmune")
            .setMinValues(0)
            .setMaxValues(25)
            .setDefaultRoles(current.filter((id) => guild.roles.cache.has(id))),
        ),
      ],
    });
    const pick = await picker
      .awaitMessageComponent({
        componentType: ComponentType.RoleSelect,
        time: PICK_SECONDS * 1000,
        filter: (i) => i.user.id === interaction.user.id,
      })
      .catch(() => null);
    if (!pick) {
      await interaction.editReply({
        content: "Nothing was changed.",
        components: [],
      });
      return;
    }

    await convex.mutation(api.guildSettings.setBanImmuneRoles, {
      guildId: guild.id,
      roleIds: pick.values,
      apiToken,
    });
    const change = `Ban-immune roles set to ${roleList(pick.values)}.`;
    await pick.update({
      content: change,
      components: [],
      allowedMentions: { parse: [] },
    });
    await announceToMods(guild, interaction, change, convex, apiToken);
  } catch (e) {
    console.error(e);
    await interaction.editReply("Something went wrong. Check the bot logs.");
  }
};
