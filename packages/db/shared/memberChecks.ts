import {
  type APIGuild,
  type APIGuildMember,
  type APIRole,
  ChannelType,
  type GuildTextBasedChannel,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from "discord.js";

export const MODERATOR_PERMISSIONS = [
  P.Administrator,
  P.ManageGuild,
  P.KickMembers,
  P.BanMembers,
  P.ModerateMembers,
];

// A member's roles, plus @everyone (whose id is the server's).
const rolesOf = (guild: APIGuild, member: APIGuildMember) =>
  guild.roles.filter((r) => r.id === guild.id || member.roles.includes(r.id));

export const idList = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

export const isModerator = (
  guild: APIGuild,
  member: APIGuildMember,
  moderatorRoleIds: string[] = [],
) =>
  member.roles.some((id) => moderatorRoleIds.includes(id)) ||
  new PermissionsBitField(
    rolesOf(guild, member).map((r) => BigInt(r.permissions)),
  ).any(MODERATOR_PERMISSIONS);

// A thread's permissions come from its parent, so a private thread needs its own check.
export const isPublicChannel = (channel: GuildTextBasedChannel) =>
  channel.type !== ChannelType.PrivateThread &&
  !!channel.permissionsFor(channel.guild.roles.everyone)?.has(P.ViewChannel);

// Discord ranks roles by position, and the older role (smaller id) wins a tie.
const outranks = (a: APIRole, b: APIRole) =>
  a.position === b.position
    ? BigInt(a.id) < BigInt(b.id)
    : a.position > b.position;

const topRole = (guild: APIGuild, member: APIGuildMember) =>
  rolesOf(guild, member).reduce((top, r) => (outranks(r, top) ? r : top));

export const outranksMember = (
  guild: APIGuild,
  a: APIGuildMember,
  b: APIGuildMember,
) => outranks(topRole(guild, a), topRole(guild, b));
