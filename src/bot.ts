import {
  ActionRowBuilder,
  type ChatInputApplicationCommandData,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  OverwriteType,
  Partials,
  PermissionsBitField,
  MessageFlags,
  type ColorResolvable,
  type Guild,
  type GuildInvitableChannelResolvable,
  type Role,
  GuildMember,
  ActivityType,
  type PresenceStatusData,
  type TextChannel,
  type VoiceChannel
} from 'discord.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { config, DEVELOPER_DISCORD_USER_ID } from './config.js';
import type { JsonStore } from './store.js';
import type { BotActivityType, BotStatus, DeveloperSettings, PugAbandonLog, PugCaptainDraftState, PugEloChange, PugEloRating, PugEloSettings, PugMapBanState, PugMatchLog, PugQueueSize, PugRankDefinition, PugRankSettings, PugTeamMode, PugVoteMode, Team, TeamInvite, TeamMemberRole } from './types.js';

const organizationRoleColor = '#6b7280';
const pugQueueSizes = [6, 12] as const satisfies readonly PugQueueSize[];
const PUG_QUEUE_COUNTDOWN_MS = 30 * 1000;
const PUG_QUEUE_EXPIRATION_MS = 10 * 60 * 1000;
const PUG_ABANDON_GRACE_MS = 2 * 60 * 1000;
const PUG_UNREPLACED_PLAYER_CANCEL_MS = 10 * 60 * 1000;
const PUG_VOTE_REPOST_MS = 12 * 1000;
const PUG_MAP_BAN_TURN_MS = 30 * 1000;
const PUG_QUEUE_COUNTDOWN_REFRESH_MS = 1000;
const PUG_DEAD_MATCH_MS = 60 * 60 * 1000;
// Absolute safety net: no match — in any phase — may stay "ongoing" longer than this
// after it was created. Longer than any real PUG so it never cancels an active match,
// but bounded so a match that stalls before the result-vote phase (e.g. players never
// finish joining, mode/draft/map-ban never completes, or match setup threw) can never
// leak its Discord channels forever.
const PUG_MATCH_MAX_LIFETIME_MS = 3 * 60 * 60 * 1000;
const PUG_LEADERBOARD_REFRESH_MS = 3 * 60 * 60 * 1000;
const pugCategoryName = 'Pugs';
const pugLeaderboardChannelName = 'leaderboard';
const pugRankRoleBelowRoleId = '1511123747992506419';
const pugRankRoleAboveRoleId = '1509280792474419230';
const pugLobbyChannelBaseName = 'PUG Lobby';
const pugLobbyChannelNamePattern = /^PUG Lobby(?: - \d+ in-match)?$/;
type PugQueuedPlayer = { userId: string; username: string; voiceChannelId?: string };
type PugQueueCountdown = { endsAt: number; timer: NodeJS.Timeout };
type PugQueueExpiration = { timer: NodeJS.Timeout };
type PugCaptainDraft = PugCaptainDraftState;
type PugMapBan = PugMapBanState & { timer?: NodeJS.Timeout };
type PugRankTransition = { before: PugRankDefinition; after: PugRankDefinition };
type PugEloResult = { changes: PugEloChange[]; teamTotals: number[]; rankTransitions: Map<string, PugRankTransition> };
type PugMatch = { id: string; size: PugQueueSize; playerIds: string[]; playerUsernames: Map<string, string>; playerRankLabels: Map<string, string>; playerRankRoleIds: Map<string, string>; categoryId: string; queueVoiceChannelId: string; textChannelId: string; teamVoiceChannelIds: string[]; modeVotes: Map<string, PugTeamMode>; selectedMode?: PugTeamMode; modeVoteMessageId?: string; modeVoteRefreshTimer?: NodeJS.Timeout; captainDraft?: PugCaptainDraft; teams?: string[][]; map?: string; mapBan?: PugMapBan; voteMode?: PugVoteMode; voteMessageId?: string; voteRefreshTimer?: NodeJS.Timeout; deadMatchTimer?: NodeJS.Timeout; matchLifetimeTimer?: NodeJS.Timeout; voteStartedAt?: string; votes: Map<string, string>; teamEloTotals?: number[]; eloChanges?: PugEloChange[]; createdAt: string; updatedAt: string };

const activityTypeMap: Record<BotActivityType, ActivityType.Playing | ActivityType.Watching | ActivityType.Listening | ActivityType.Competing> = {
  Playing: ActivityType.Playing,
  Watching: ActivityType.Watching,
  Listening: ActivityType.Listening,
  Competing: ActivityType.Competing
};

const organizationalRoleConfig: Record<TeamMemberRole, { name: string; color: ColorResolvable }> = {
  sub: { name: 'Team Sub', color: organizationRoleColor },
  main: { name: 'Team Main', color: organizationRoleColor },
  coach: { name: 'Team Coach', color: organizationRoleColor },
  captain: { name: 'Team Captain', color: organizationRoleColor }
};

export class TeamBot {
  readonly client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel]
  });

  private readonly pugQueues = new Map<PugQueueSize, PugQueuedPlayer[]>();
  private readonly pugQueueCountdowns = new Map<PugQueueSize, PugQueueCountdown>();
  private readonly pugQueueExpirations = new Map<PugQueueSize, PugQueueExpiration>();
  private readonly pugMatches = new Map<string, PugMatch>();
  // Players who have been pulled from the queue for a match that is still being built (channels created,
  // players moved). Until the match is registered in `pugMatches` this is the ONLY record that they are
  // committed, so the join guard consults it to stop them being drafted into a second, simultaneous
  // match during the multi-second channel-creation window — the exact race behind the duplicate-match bug.
  private readonly pugReservedPlayerIds = new Set<string>();
  private pugQueueOperation: Promise<void> = Promise.resolve();
  private readonly pugMatchEndLocks = new Map<string, Promise<void>>();
  private pugMapPickOperation: Promise<void> = Promise.resolve();
  private lastPickedPugMap?: string;
  private pugQueueMessageRefresh?: NodeJS.Timeout;
  private pugQueueCountdownRefresh?: NodeJS.Timeout;
  private pugQueueMessageRefreshInFlight?: Promise<void>;
  private pugQueueMessageRefreshAgain = false;
  private pugQueueMessageRefreshRequested = false;
  private pugQueueMessageRefreshRequestedMessage?: import('discord.js').Message;
  private pugLobbyEnsureOperation?: Promise<VoiceChannel>;
  private pugLobbyReturnOperation: Promise<void> = Promise.resolve();
  private pugLeaderboardRefresh?: NodeJS.Timeout;
  private pugLeaderboardRefreshInFlight?: Promise<string>;
  private readonly teamCreationLocks = new Map<string, Promise<{ team: Team; invites: TeamInvite[] }>>();
  private restartOperation?: Promise<void>;

  constructor(private readonly store: JsonStore) {
    this.registerConnectionDiagnostics();
    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (interaction.isChatInputCommand()) {
        if (interaction.commandName === 'elo') {
          try {
            await this.handleEloCommand(interaction);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unable to look up your ELO.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: message }).catch(() => undefined);
            else await interaction.reply({ content: message, flags: MessageFlags.Ephemeral }).catch(() => undefined);
          }
        }
        if (interaction.commandName === 'pug-admin-role') {
          try {
            await this.handlePugAdminRoleCommand(interaction);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unable to update the PUG administrator role.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: message }).catch(() => undefined);
            else await interaction.reply({ content: message, flags: MessageFlags.Ephemeral }).catch(() => undefined);
          }
        }
        return;
      }
      if (!interaction.isButton()) return;
      if (interaction.customId.startsWith('pug:')) {
        const isQueueMembershipAction = interaction.customId.startsWith('pug:join:') || interaction.customId.startsWith('pug:leave:');
        try {
          if (!interaction.deferred && !interaction.replied) {
            if (isQueueMembershipAction) await interaction.deferUpdate();
            else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          }
          await this.handlePugInteraction(interaction);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unable to process this PUG action.';
          const response = isQueueMembershipAction && (interaction.deferred || interaction.replied)
            ? interaction.followUp({ content: message, flags: MessageFlags.Ephemeral })
            : this.respondToPugInteraction(interaction, message);
          await response.catch((responseError) => {
            console.warn('Unable to send PUG interaction response:', responseError);
          });
        }
        return;
      }
      if (!interaction.customId.startsWith('team-invite:')) return;

      const [, action, inviteId] = interaction.customId.split(':');
      try {
        if (action === 'accept') {
          await this.acceptInvite(inviteId, interaction.user.id);
          await interaction.reply({ content: 'Invite accepted. Your team roles have been added.', flags: MessageFlags.Ephemeral });
          await interaction.message.delete().catch((deleteError) => {
            console.warn(`Unable to delete accepted invite DM ${inviteId}:`, deleteError);
          });
        }
        if (action === 'decline') {
          await this.declineInvite(inviteId, interaction.user.id);
          await interaction.reply({ content: 'Invite declined.', flags: MessageFlags.Ephemeral });
          await interaction.message.delete().catch((deleteError) => {
            console.warn(`Unable to delete declined invite DM ${inviteId}:`, deleteError);
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unable to process this invite.';
        await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
      }
    });
  }

  // Connectivity to Discord is the single biggest driver of PUG weirdness: while a shard is disconnected
  // the bot misses VOICE_STATE_UPDATE events (so its voice cache goes stale and players look "missing"),
  // and on resume Discord replays buffered gateway events in a burst. Logging every lifecycle transition
  // means a future "why did this happen" can be lined up against the exact disconnect/resume window.
  private registerConnectionDiagnostics() {
    this.client.on(Events.ShardDisconnect, (event, shardId) => console.warn(`[gateway] shard ${shardId} disconnected (code ${event?.code ?? 'unknown'}); voice-state cache may go stale until it reconnects.`));
    this.client.on(Events.ShardReconnecting, (shardId) => console.warn(`[gateway] shard ${shardId} reconnecting…`));
    this.client.on(Events.ShardResume, (shardId, replayedEvents) => console.warn(`[gateway] shard ${shardId} resumed; Discord replayed ${replayedEvents} buffered event(s), which may arrive as a burst.`));
    this.client.on(Events.ShardReady, (shardId) => console.info(`[gateway] shard ${shardId} ready.`));
    this.client.on(Events.ShardError, (error, shardId) => console.error(`[gateway] shard ${shardId} connection error:`, error));
    this.client.on(Events.Error, (error) => console.error('[gateway] client error:', error));
    this.client.on(Events.Warn, (message) => console.warn('[gateway] warning:', message));
  }

  async start() {
    await this.client.login(config.DISCORD_BOT_TOKEN);
    await new Promise<void>((resolve) => {
      if (this.client.isReady()) {
        resolve();
        return;
      }
      this.client.once(Events.ClientReady, () => resolve());
    });
    await this.getGuildInviteUrl();
    await this.ensureTeamRolesDisplayed();
    await this.registerPugCommands();
    await this.restoreOngoingPugMatches();
    await this.applyDeveloperSettings(await this.store.getDeveloperSettings());
    await this.publishPugLeaderboardMessage().catch((error) => console.warn('Unable to publish PUG leaderboard message:', error));
    this.schedulePugLeaderboardRefresh(PUG_LEADERBOARD_REFRESH_MS);
    console.log(`Discord bot ready as ${this.client.user?.tag}`);
  }

  async getGuild() {
    const cached = this.client.guilds.cache.get(config.DISCORD_GUILD_ID);
    if (cached) return cached;
    const guild = await this.client.guilds.fetch(config.DISCORD_GUILD_ID);
    return guild.fetch();
  }

  private async registerPugCommands() {
    const guild = await this.getGuild();
    const definitions: ChatInputApplicationCommandData[] = [
      { name: 'elo', description: 'Show your persistent PUG ELO rating.' },
      {
        name: 'pug-admin-role',
        description: 'Set or clear the role allowed to manage PUGs (server owner or bot developer only).',
        options: [
          {
            name: 'role',
            description: 'Role to grant PUG administrator access. Leave empty to clear the current role.',
            type: ApplicationCommandOptionType.Role,
            required: false
          }
        ]
      }
    ];
    const commands = await guild.commands.fetch().catch(() => null);
    for (const definition of definitions) {
      const existing = commands?.find((command) => command.name === definition.name);
      if (existing) await existing.edit(definition).catch((error) => console.warn(`Unable to update /${definition.name} command:`, error));
      else await guild.commands.create(definition).catch((error) => console.warn(`Unable to register /${definition.name} command:`, error));
    }
  }

  private async restoreOngoingPugMatches() {
    const guild = await this.getGuild();
    const logs = (await this.store.getPugMatchLogs()).filter((log) => log.status === 'ongoing' || log.status === 'reset');
    let lobbyCountNeedsRefresh = false;
    for (const log of logs.reverse()) {
      if (this.pugMatches.has(log.id)) continue;
      const channels = await this.resolvePugMatchChannels(guild, log);
      if (!channels) {
        const endedAt = new Date().toISOString();
        console.warn(`Unable to restore ongoing PUG match ${log.id}: match channels were not found. Marking it deleted so it is not restored again.`);
        await this.store.upsertPugMatchLog({
          ...log,
          status: 'deleted',
          result: 'Canceled during startup because match channels were missing',
          endedAt,
          updatedAt: endedAt
        });
        lobbyCountNeedsRefresh = true;
        continue;
      }

      const ranks = Object.keys(log.playerRankLabels ?? {}).length || Object.keys(log.playerRankRoleIds ?? {}).length
        ? { labels: new Map(Object.entries(log.playerRankLabels ?? {})), roleIds: new Map(Object.entries(log.playerRankRoleIds ?? {})) }
        : await this.buildPugPlayerRanks(guild, log.playerIds);
      const captainDraft = this.restorePugCaptainDraft(log);
      const teams = log.voteMode || log.mapBan || log.map ? log.teams.map((team) => [...team]) : undefined;
      const mapBan = this.restorePugMapBan(log);
      const match: PugMatch = {
        id: log.id,
        size: log.size,
        playerIds: [...log.playerIds],
        playerUsernames: new Map(Object.entries(log.playerUsernames)),
        playerRankLabels: ranks.labels,
        playerRankRoleIds: ranks.roleIds,
        categoryId: channels.categoryId,
        queueVoiceChannelId: channels.queueVoiceChannelId,
        textChannelId: channels.textChannelId,
        teamVoiceChannelIds: channels.teamVoiceChannelIds,
        modeVotes: new Map(Object.entries(log.modeVotes ?? {}) as [string, PugTeamMode][]),
        selectedMode: log.mode,
        modeVoteMessageId: log.modeVoteMessageId,
        captainDraft,
        teams,
        map: log.map,
        mapBan,
        voteMode: log.voteMode,
        voteMessageId: log.voteMessageId,
        voteStartedAt: log.voteStartedAt,
        votes: new Map(Object.entries(log.votes)),
        teamEloTotals: log.teamEloTotals,
        eloChanges: log.eloChanges,
        createdAt: log.createdAt,
        updatedAt: log.updatedAt
      };
      this.pugMatches.set(match.id, match);
      this.armPugMatchWatchdog(match);
      await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
      console.info(`[pug] Restored ongoing ${pugQueueLabel(match.size)} match ${formatPugMatchId(match.id)} (status ${log.status}, phase ${match.selectedMode ?? 'pre-vote'}); players: ${match.playerIds.join(', ')}.`);
      this.resumePugMatch(guild, match).catch((error) => console.warn(`Unable to resume PUG match ${match.id}:`, error));
    }
    if (this.pugMatches.size || lobbyCountNeedsRefresh) {
      await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after restoring matches:', error));
    }
  }

  private async resolvePugMatchChannels(guild: Guild, log: PugMatchLog) {
    const category = log.categoryId ? await guild.channels.fetch(log.categoryId).catch(() => null) : null;
    const text = log.textChannelId ? await guild.channels.fetch(log.textChannelId).catch(() => null) : null;
    const queueVoice = log.queueVoiceChannelId ? await guild.channels.fetch(log.queueVoiceChannelId).catch(() => null) : null;
    if (category?.type === ChannelType.GuildCategory && text?.type === ChannelType.GuildText && queueVoice?.type === ChannelType.GuildVoice) {
      const teamVoiceChannels = await Promise.all((log.teamVoiceChannelIds ?? []).map((channelId) => guild.channels.fetch(channelId).catch(() => null)));
      return {
        categoryId: category.id,
        textChannelId: text.id,
        queueVoiceChannelId: queueVoice.id,
        teamVoiceChannelIds: teamVoiceChannels.filter((channel): channel is VoiceChannel => channel?.type === ChannelType.GuildVoice).map((channel) => channel.id)
      };
    }

    const channels = await guild.channels.fetch();
    const fallbackText = text?.type === ChannelType.GuildText
      ? text
      : channels.find((channel) => channel?.type === ChannelType.GuildText && channel.topic?.includes(log.id));
    const fallbackCategory = category?.type === ChannelType.GuildCategory
      ? category
      : fallbackText?.parent ?? channels.find((channel) => channel?.type === ChannelType.GuildCategory && channel.name === `pug match ${formatPugMatchId(log.id)}`);
    if (!fallbackText || fallbackText.type !== ChannelType.GuildText || !fallbackCategory || fallbackCategory.type !== ChannelType.GuildCategory) return undefined;

    const childVoiceChannels = channels.filter((channel): channel is VoiceChannel => channel?.type === ChannelType.GuildVoice && channel.parentId === fallbackCategory.id);
    const fallbackQueueVoice = queueVoice?.type === ChannelType.GuildVoice ? queueVoice : childVoiceChannels.find((channel) => channel.name === 'queue');
    if (!fallbackQueueVoice) return undefined;
    return {
      categoryId: fallbackCategory.id,
      textChannelId: fallbackText.id,
      queueVoiceChannelId: fallbackQueueVoice.id,
      teamVoiceChannelIds: childVoiceChannels.filter((channel) => channel.id !== fallbackQueueVoice.id).sort((a, b) => a.name.localeCompare(b.name)).map((channel) => channel.id)
    };
  }

  private restorePugCaptainDraft(log: PugMatchLog): PugCaptainDraft | undefined {
    if (log.captainDraft) {
      return {
        captainIds: [...log.captainDraft.captainIds],
        teams: log.captainDraft.teams.map((team) => [...team]),
        availablePlayerIds: [...log.captainDraft.availablePlayerIds],
        currentCaptainIndex: log.captainDraft.currentCaptainIndex,
        picksThisTurn: log.captainDraft.picksThisTurn,
        messageId: log.captainDraft.messageId
      };
    }
    if (log.mode !== 'captains' || !log.captainIds.length || log.voteMode) return undefined;
    const teams = log.teams.length ? log.teams.map((team) => [...team]) : log.captainIds.map((captainId) => [captainId]);
    const draftedPlayerIds = new Set(teams.flat());
    return {
      captainIds: [...log.captainIds],
      teams,
      availablePlayerIds: log.playerIds.filter((playerId) => !draftedPlayerIds.has(playerId)),
      currentCaptainIndex: 0,
      picksThisTurn: 0
    };
  }


  private restorePugMapBan(log: PugMatchLog): PugMapBan | undefined {
    if (!log.mapBan || log.map || log.voteMode) return undefined;
    return {
      candidateMaps: [...log.mapBan.candidateMaps],
      teamOrder: [...log.mapBan.teamOrder],
      currentTurn: log.mapBan.currentTurn,
      bans: log.mapBan.bans.map((ban) => ({ ...ban })),
      votes: { ...(log.mapBan.votes ?? {}) },
      messageId: log.mapBan.messageId,
      endsAt: log.mapBan.endsAt
    };
  }

  private async resumePugMatch(guild: Guild, match: PugMatch) {
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;

    if (!match.selectedMode) {
      if (match.modeVoteMessageId) {
        this.startPugModeVoteReposter(match);
        return;
      }
      await this.waitForPugPlayersInQueue(guild, match);
      if (!this.pugMatches.has(match.id) || match.selectedMode || match.modeVoteMessageId) return;
      await this.sendPugModeVotePrompt(text, match, `${match.playerIds.map((id) => `<@${id}>`).join(' ')} everyone is in the queue voice channel. Vote on how teams should be created. A majority vote decides the team selection mode.`);
      return;
    }

    if (match.selectedMode === 'random' && !match.teams?.length) {
      const teams = await this.createRandomPugTeams(match.playerIds, match.size);
      await this.finalizePugTeams(guild, text, match, teams, 'Random teams won the majority vote and teams have been created.', { reuseTeamVoiceChannels: Boolean(match.teamVoiceChannelIds.length), preserveMap: Boolean(match.map) });
      return;
    }

    if (match.selectedMode === 'captains' && !match.captainDraft && !match.teams?.length) {
      await this.startPugCaptainDraft(text, match);
      return;
    }

    if (match.captainDraft?.availablePlayerIds.length) {
      const automaticallyAssignedPlayerId = this.autoAssignFinalPugDraftPlayer(match);
      if (!automaticallyAssignedPlayerId) return;
      await this.refreshPugCaptainDraftMessage(text, match, true);
      await this.finalizePugTeams(guild, text, match, match.captainDraft.teams, 'Captains drafted their teams.');
      return;
    }
    if (match.mapBan && match.teams?.length && !match.map && !match.voteMode) {
      await this.resumePugMapBan(text, match);
      return;
    }
    if (match.captainDraft && !match.teams?.length && !match.voteMode) {
      await this.finalizePugTeams(guild, text, match, match.captainDraft.teams, 'Captains drafted their teams.', { reuseTeamVoiceChannels: Boolean(match.teamVoiceChannelIds.length), preserveMap: Boolean(match.map) });
      return;
    }

    if (match.teams?.length && match.map && !match.voteMode) {
      await this.sendPugVotePrompt(text, match, match.teams.length);
      return;
    }
    if (match.teams?.length && !match.map && !match.voteMode) {
      await this.startPugMapBan(text, match);
      return;
    }
    if (match.teams?.length && match.voteMode) this.startPugResultVoteReposter(match, this.getPugDeadMatchDelay(match));
  }

  private getPugDeadMatchDelay(match: PugMatch) {
    const startedAt = Date.parse(match.voteStartedAt ?? match.createdAt);
    if (!Number.isFinite(startedAt)) return PUG_DEAD_MATCH_MS;
    const remaining = PUG_DEAD_MATCH_MS - (Date.now() - startedAt);
    return Math.max(PUG_VOTE_REPOST_MS, remaining);
  }

  private async sendPugModeVotePrompt(text: import('discord.js').TextChannel, match: PugMatch, content: string) {
    const modeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pug:mode:${match.id}:random`).setLabel('Random teams').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pug:mode:${match.id}:captains`).setLabel('Captains').setStyle(ButtonStyle.Primary)
    );
    const message = await text.send({ content, embeds: [buildPugModeVoteEmbed(match)], components: [modeRow], allowedMentions: { users: match.playerIds } });
    match.modeVoteMessageId = message.id;
    match.updatedAt = new Date().toISOString();
    this.startPugModeVoteReposter(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async handleEloCommand(interaction: import('discord.js').ChatInputCommandInteraction) {
    const rating = await this.store.getPugEloRating(interaction.user.id);
    await this.store.setPugEloRating(interaction.user.id, rating.rating, interaction.user.username);
    await this.syncPugRankRolesForUsers([interaction.user.id]).catch((error) => console.warn('Unable to sync PUG rank role after /elo:', error));
    await interaction.reply({ content: `Your PUG ELO is **${formatElo(rating.rating)}**.`, flags: MessageFlags.Ephemeral });
  }

  private async handlePugAdminRoleCommand(interaction: import('discord.js').ChatInputCommandInteraction) {
    const guild = await this.getGuild();
    const isOwner = guild.ownerId === interaction.user.id;
    const isDeveloper = interaction.user.id === DEVELOPER_DISCORD_USER_ID;
    if (!isOwner && !isDeveloper) {
      throw new Error('Only the Discord server owner or the bot developer can change the PUG administrator role.');
    }

    const role = interaction.options.getRole('role');
    if (role) {
      if (role.id === guild.roles.everyone.id) throw new Error('Pick a specific role rather than @everyone.');
      await this.store.updateAdministratorSettings({ adminRoleId: role.id });
      await interaction.reply({
        content: `PUG administrator role set to <@&${role.id}>. Members with that role can now manage PUGs.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
      });
      return;
    }

    await this.store.updateAdministratorSettings({ adminRoleId: undefined });
    await interaction.reply({
      content: 'PUG administrator role cleared. Only the Discord server owner can manage PUGs until a new role is set with /pug-admin-role.',
      flags: MessageFlags.Ephemeral
    });
  }


  async getGuildInviteUrl() {
    const settings = await this.store.getAdministratorSettings();
    if (settings.discordInviteUrl) return settings.discordInviteUrl;

    const guild = await this.getGuild();
    const channel = await findInviteChannel(guild);
    const invite = await guild.invites.create(channel, {
      maxAge: 0,
      maxUses: 0,
      unique: false,
      reason: 'Permanent website invite created by 7th Circle Team Hub'
    });
    const inviteUrl = invite.url;
    await this.store.updateDiscordInviteUrl(inviteUrl);
    return inviteUrl;
  }

  async getGuildMember(userId: string) {
    const guild = await this.getGuild();
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return null;
    return { id: member.id, displayName: member.displayName, username: member.user.username };
  }

  private async fetchPugMemberVoiceState(guild: Guild, userId: string, options: { force?: boolean } = {}) {
    const member = guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
    const cachedChannelId = member?.voice.channelId ?? null;
    // The GuildVoiceStates intent keeps member.voice.channelId live via VOICE_STATE_UPDATE gateway
    // events, so the cache is authoritative for "which voice channel is this user in". Default to it and
    // avoid a per-player REST round-trip on every move/poll. Pass { force: true } only where a stale read
    // could be costly (e.g. confirming a straggler before an abandon penalty).
    //
    // `reliable` tells the caller whether this reading can be trusted for a punitive decision. A forced
    // REST fetch that fails (Discord unreachable — which this bot has seen repeatedly) falls back to the
    // gateway cache, and that cache may be stale precisely because the same outage dropped the
    // VOICE_STATE_UPDATE that would have shown the player joining. Marking such a read unreliable stops
    // us from "abandoning" a player who is actually sitting in the queue voice channel.
    if (!options.force) return { member, channelId: cachedChannelId, reliable: member !== null };
    const voiceState = await guild.voiceStates.fetch(userId, { force: true }).catch((error) => {
      // A 404 is a definitive answer: the user has no voice state, i.e. they are in no channel. Trust it.
      if (isDiscordNotFoundError(error)) return null;
      console.warn(`[pug] Unable to fetch fresh voice state for PUG player ${userId}; treating this read as unreliable so it cannot trigger an abandon:`, error);
      return undefined;
    });
    if (voiceState === undefined) return { member, channelId: cachedChannelId, reliable: false };
    return { member, channelId: voiceState?.channelId ?? null, reliable: true };
  }

  private findActivePugMatchForUser(userId: string) {
    for (const match of this.pugMatches.values()) {
      if (match.playerIds.includes(userId)) return match;
    }
    return undefined;
  }

  private collectActivePugMatchPlayerIds() {
    const ids = new Set<string>();
    for (const match of this.pugMatches.values()) {
      for (const playerId of match.playerIds) ids.add(playerId);
    }
    return ids;
  }

  // A player is "committed" if they are in a live match OR reserved for one that is still being built.
  private isUserCommittedToPug(userId: string) {
    return this.pugReservedPlayerIds.has(userId) || this.findActivePugMatchForUser(userId) !== undefined;
  }

  private releasePugReservations(userIds: Iterable<string>) {
    for (const userId of userIds) this.pugReservedPlayerIds.delete(userId);
  }

  async getGuildMemberProfiles(userIds: string[]) {
    const guild = await this.getGuild();
    const uniqueUserIds = [...new Set(userIds)];
    return Promise.all(
      uniqueUserIds.map(async (userId) => {
        const member = await guild.members.fetch(userId).catch(() => null);
        return {
          userId,
          displayName: member?.displayName,
          username: member?.user.username,
          avatarUrl: member?.displayAvatarURL({ size: 64 }) ?? ''
        };
      })
    );
  }

  async getAdministratorAccess(userId: string) {
    const guild = await this.getGuild();
    if (guild.ownerId === userId) return { isOwner: true, isAdmin: true };

    const settings = await this.store.getAdministratorSettings();
    if (!settings.adminRoleId) return { isOwner: false, isAdmin: false };

    const member = await guild.members.fetch(userId).catch(() => null);
    return { isOwner: false, isAdmin: Boolean(member?.roles.cache.has(settings.adminRoleId)) };
  }

  async getGuildRoles() {
    const guild = await this.getGuild();
    const roles = await guild.roles.fetch();
    return roles
      .filter((role) => role.id !== guild.roles.everyone.id)
      .map((role) => ({ id: role.id, name: role.name, managed: role.managed, position: role.position }))
      .sort((a, b) => b.position - a.position || a.name.localeCompare(b.name));
  }

  async getDeveloperStats() {
    const guild = await this.getGuild();
    const [roles, channels] = await Promise.all([guild.roles.fetch(), guild.channels.fetch()]);
    const memory = process.memoryUsage();

    return {
      bot: {
        tag: this.client.user?.tag ?? 'Unknown',
        id: this.client.user?.id ?? 'Unknown',
        ready: this.client.isReady(),
        uptimeMs: this.client.uptime ?? 0,
        websocketPingMs: this.client.ws.ping,
        status: this.client.user?.presence.status ?? 'unknown'
      },
      process: {
        uptimeMs: Math.round(process.uptime() * 1000),
        memoryRssBytes: memory.rss,
        memoryHeapUsedBytes: memory.heapUsed,
        nodeVersion: process.version
      },
      guild: {
        id: guild.id,
        name: guild.name,
        ownerId: guild.ownerId,
        memberCount: guild.memberCount,
        roleCount: roles.size,
        channelCount: channels.size
      },
      cache: {
        guilds: this.client.guilds.cache.size,
        users: this.client.users.cache.size,
        channels: this.client.channels.cache.size
      }
    };
  }

  async updateDeveloperSettings(settings: DeveloperSettings) {
    await this.store.updateDeveloperSettings(settings);
    await this.applyDeveloperSettings(settings);
  }

  async syncPugRankRoles() {
    const guild = await this.getGuild();
    await Promise.all([this.ensurePugRankRoles(guild), this.ensurePugRankEmojis(guild)]);
    await this.ensureTeamRolesDisplayed();
    await this.syncPugRankRolesForRatedMembers(guild);
  }

  async restart() {
    if (!this.restartOperation) {
      this.restartOperation = (async () => {
        console.warn('Developer requested Discord bot restart.');
        this.client.destroy();
        await this.start();
      })().finally(() => {
        this.restartOperation = undefined;
      });
    }

    return this.restartOperation;
  }

  async applyDeveloperSettings(settings: DeveloperSettings) {
    if (!this.client.user) return;
    const activityName = settings.activityName?.trim();
    this.client.user.setPresence({
      status: (settings.botStatus ?? 'online') as PresenceStatusData,
      activities: activityName
        ? [
            {
              name: activityName.slice(0, 128),
              type: activityTypeMap[settings.activityType ?? 'Playing']
            }
          ]
        : []
    });
  }


  async publishPugQueueMessage() {
    const settings = await this.store.getAdministratorSettings();
    const pugs = settings.pugs;
    if (!pugs?.queueChannelId) throw new Error('Configure a PUG queue channel before publishing the queue message.');

    const guild = await this.getGuild();
    await assertBotPermissions(guild);
    const channel = await guild.channels.fetch(pugs.queueChannelId).catch(() => null);
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('The configured PUG queue channel must be a text channel.');

    const payload = this.buildPugQueueMessage();
    if (pugs.queueMessageId) {
      const existing = await channel.messages.fetch(pugs.queueMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload);
        return existing.id;
      }
    }

    const message = await channel.send(payload);
    await this.store.updatePugSettings({ ...pugs, queueMessageId: message.id });
    return message.id;
  }

  async publishPugLeaderboardMessage() {
    if (this.pugLeaderboardRefreshInFlight) return this.pugLeaderboardRefreshInFlight;
    this.pugLeaderboardRefreshInFlight = this.publishPugLeaderboardMessageUnlocked().finally(() => {
      this.pugLeaderboardRefreshInFlight = undefined;
    });
    return this.pugLeaderboardRefreshInFlight;
  }

  private async publishPugLeaderboardMessageUnlocked() {
    const guild = await this.getGuild();
    await assertBotPermissions(guild);
    const channel = await this.ensurePugLeaderboardChannel(guild);
    const settings = await this.store.getAdministratorSettings();
    const pugs = settings.pugs;
    const payload = await this.buildPugLeaderboardMessage(guild);

    if (pugs?.leaderboardMessageId) {
      const existing = await channel.messages.fetch(pugs.leaderboardMessageId).catch(() => null);
      if (existing) {
        await existing.edit(payload);
        return existing.id;
      }
    }

    const message = await channel.send(payload);
    await this.store.updatePugSettings({ ...(pugs ?? { mapPool: [] }), leaderboardChannelId: channel.id, leaderboardMessageId: message.id });
    return message.id;
  }

  private schedulePugLeaderboardRefresh(delayMs: number) {
    if (this.pugLeaderboardRefresh) clearTimeout(this.pugLeaderboardRefresh);
    this.pugLeaderboardRefresh = setTimeout(() => {
      this.pugLeaderboardRefresh = undefined;
      this.publishPugLeaderboardMessage()
        .catch((error) => console.warn('Unable to refresh PUG leaderboard message:', error))
        .finally(() => this.schedulePugLeaderboardRefresh(PUG_LEADERBOARD_REFRESH_MS));
    }, delayMs);
  }

  private async ensurePugLeaderboardChannel(guild: Guild): Promise<TextChannel> {
    const channels = await guild.channels.fetch();
    const me = await guild.members.fetchMe();
    const settings = await this.store.getAdministratorSettings();
    const pugs = settings.pugs;

    const category = channels.find((channel) => channel?.type === ChannelType.GuildCategory && channel.name.toLowerCase() === pugCategoryName.toLowerCase())
      ?? await guild.channels.create({ name: pugCategoryName, type: ChannelType.GuildCategory, reason: 'PUG category created for leaderboard channel' });

    const storedChannel = pugs?.leaderboardChannelId ? await guild.channels.fetch(pugs.leaderboardChannelId).catch(() => null) : null;
    if (storedChannel?.type === ChannelType.GuildText) {
      if (storedChannel.parentId !== category.id) {
        await storedChannel.setParent(category.id, { reason: 'PUG leaderboard channel belongs under the Pugs category' }).catch((error) => console.warn('Unable to move PUG leaderboard channel under Pugs category:', error));
      }
      await this.applyPugLeaderboardChannelPermissions(storedChannel, me.id);
      return storedChannel;
    }

    const existing = channels.find((channel) => channel?.type === ChannelType.GuildText && channel.parentId === category.id && channel.name === pugLeaderboardChannelName);
    const channel = existing?.type === ChannelType.GuildText
      ? existing
      : await guild.channels.create({ name: pugLeaderboardChannelName, type: ChannelType.GuildText, parent: category.id, reason: 'PUG leaderboard channel created by 7th Circle Team Hub' });

    await this.applyPugLeaderboardChannelPermissions(channel, me.id);
    await this.store.updatePugSettings({ ...(pugs ?? { mapPool: [] }), leaderboardChannelId: channel.id, leaderboardMessageId: pugs?.leaderboardMessageId });
    return channel;
  }

  private async applyPugLeaderboardChannelPermissions(channel: TextChannel, botUserId: string) {
    await channel.permissionOverwrites.edit(channel.guild.roles.everyone.id, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessages: false,
      SendMessagesInThreads: false,
      CreatePublicThreads: false,
      CreatePrivateThreads: false,
      AddReactions: false
    }, { type: OverwriteType.Role, reason: 'PUG leaderboard is visible to everyone but bot-only for posting' }).catch((error) => console.warn('Unable to update PUG leaderboard @everyone permissions:', error));
    await channel.permissionOverwrites.edit(botUserId, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessages: true,
      EmbedLinks: true,
      AttachFiles: true,
      ManageMessages: true
    }, { type: OverwriteType.Member, reason: 'PUG leaderboard bot posting permissions' }).catch((error) => console.warn('Unable to update PUG leaderboard bot permissions:', error));
  }

  private async buildPugLeaderboardMessage(guild: Guild) {
    const [leaderboard, allRatings, rankSettings] = await Promise.all([
      this.store.getPugEloLeaderboard(10),
      this.store.getPugEloRatings(),
      this.store.getPugRankSettings()
    ]);
    const [profiles, rankEmojis] = await Promise.all([
      this.getGuildMemberProfiles(leaderboard.map((rating) => rating.userId)),
      this.ensurePugRankEmojis(guild)
    ]);
    const profilesByUserId = new Map(profiles.map((profile) => [profile.userId, profile]));
    const topMasterUserIds = getTopMasterUserIds(allRatings, rankSettings.masterEnabled ? rankSettings.masterPlayerCount : 0);
    const updatedAt = Math.floor(Date.now() / 1000);
    if (!leaderboard.length) {
      const emptyEmbed = new EmbedBuilder()
        .setTitle('PUG ELO Leaderboard')
        .setColor(0xc90820)
        .setDescription('No PUG ELO ratings have been recorded yet.')
        .setFooter({ text: 'Updates automatically every few hours' })
        .setTimestamp(new Date());
      return { embeds: [emptyEmbed], allowedMentions: { parse: [] } };
    }

    const lines = leaderboard.map((rating, index) => {
      const profile = profilesByUserId.get(rating.userId);
      const displayName = profile?.displayName ?? rating.username ?? rating.userId;
      const rank = resolvePugRank(rating, rankSettings, topMasterUserIds);
      const rankEmblem = rankEmojis.get(rank.id) ?? rank.abbreviation ?? rank.label;
      return `**#${index + 1}** ${rankEmblem} <@${rating.userId}> — ${escapeDiscordMarkdown(displayName)}\n${rank.label} • **${formatElo(rating.rating)} ELO**`;
    });

    const embed = new EmbedBuilder()
      .setTitle('PUG ELO Leaderboard')
      .setColor(0xc90820)
      .setDescription(`${lines.join('\n\n')}\n\n_Last updated <t:${updatedAt}:R>._`)
      .setFooter({ text: 'Top 10 • Updates automatically every few hours' })
      .setTimestamp(new Date());

    const leaderProfile = profilesByUserId.get(leaderboard[0]?.userId);
    if (leaderProfile?.avatarUrl) embed.setThumbnail(leaderProfile.avatarUrl);

    return { embeds: [embed], allowedMentions: { parse: [] } };
  }

  private buildPugQueueMessage() {
    const embed = new EmbedBuilder()
      .setTitle('PUG Queue')
      .setDescription('Join a pickup-game queue. Once a queue reaches the game-mode size, a 30 second countdown starts. New players can still join during the countdown, and completed lobbies are grouped by similar ELO before matches start.')
      .setColor(0xc90820)
      .addFields(
        pugQueueSizes.map((size) => {
          const queued = this.pugQueues.get(size) ?? [];
          const countdown = this.pugQueueCountdowns.get(size);
          const countdownLabel = countdown
            ? `\nStarting ${Math.floor(queued.length / size)} match${Math.floor(queued.length / size) === 1 ? '' : 'es'} in ${Math.max(0, Math.ceil((countdown.endsAt - Date.now()) / 1000))}s. Extra players can still join.`
            : '';
          return {
            name: pugQueueLabel(size),
            value: queued.length ? `${queued.length}/${size}: ${queued.map((player) => `<@${player.userId}>`).join(', ')}${countdownLabel}` : `0/${size} players queued`,
            inline: false
          };
        })
      );

    const rows = pugQueueSizes.map((size) =>
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`pug:join:${size}`).setLabel(`Join ${pugQueueLabel(size)}`).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`pug:leave:${size}`).setLabel(`Leave ${pugQueueLabel(size)}`).setStyle(ButtonStyle.Secondary)
      )
    );

    return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
  }

  private schedulePugQueueMessageRefresh(delayMs = 0) {
    if (this.pugQueueMessageRefresh) {
      if (delayMs > 0) return;
      clearTimeout(this.pugQueueMessageRefresh);
      this.pugQueueMessageRefresh = undefined;
    }

    if (delayMs <= 0) {
      this.refreshPugQueueMessage().catch((error) => console.warn('Unable to refresh PUG queue message:', error));
      return;
    }

    this.pugQueueMessageRefresh = setTimeout(() => {
      this.pugQueueMessageRefresh = undefined;
      this.refreshPugQueueMessage().catch((error) => console.warn('Unable to refresh PUG queue message:', error));
    }, delayMs);
  }

  private syncPugQueueCountdownRefresh() {
    if (!this.pugQueueCountdowns.size) {
      if (this.pugQueueCountdownRefresh) {
        clearInterval(this.pugQueueCountdownRefresh);
        this.pugQueueCountdownRefresh = undefined;
      }
      return;
    }

    if (this.pugQueueCountdownRefresh) return;
    this.pugQueueCountdownRefresh = setInterval(() => {
      if (!this.pugQueueCountdowns.size) {
        this.syncPugQueueCountdownRefresh();
        return;
      }

      this.refreshPugQueueMessage().catch((error) => console.warn('Unable to refresh PUG queue countdown:', error));
    }, PUG_QUEUE_COUNTDOWN_REFRESH_MS);
  }

  private requestPugQueueMessageRefresh(message?: import('discord.js').Message) {
    if (message) this.pugQueueMessageRefreshRequestedMessage = message;
    if (this.pugQueueMessageRefreshRequested) return;
    this.pugQueueMessageRefreshRequested = true;
    queueMicrotask(() => {
      this.pugQueueMessageRefreshRequested = false;
      const requestedMessage = this.pugQueueMessageRefreshRequestedMessage;
      this.pugQueueMessageRefreshRequestedMessage = undefined;
      this.refreshPugQueueMessage(requestedMessage).catch((error) => console.warn('Unable to refresh PUG queue message:', error));
    });
  }

  private async refreshPugQueueMessage(message?: import('discord.js').Message) {
    if (this.pugQueueMessageRefreshInFlight) {
      this.pugQueueMessageRefreshAgain = true;
      return;
    }

    try {
      do {
        this.pugQueueMessageRefreshAgain = false;
        this.pugQueueMessageRefreshInFlight = message ? this.editProvidedPugQueueMessage(message) : this.editPugQueueMessage();
        await this.pugQueueMessageRefreshInFlight;
        message = undefined;
      } while (this.pugQueueMessageRefreshAgain);
    } finally {
      this.pugQueueMessageRefreshInFlight = undefined;
    }
  }

  private async editProvidedPugQueueMessage(message: import('discord.js').Message) {
    await message.edit(this.buildPugQueueMessage()).catch((error) => console.warn('Unable to refresh PUG queue message:', error));
  }

  private async editPugQueueMessage() {
    const settings = await this.store.getAdministratorSettings();
    const pugs = settings.pugs;
    if (!pugs?.queueChannelId || !pugs.queueMessageId) return;
    const guild = await this.getGuild();
    const channel = guild.channels.cache.get(pugs.queueChannelId) ?? (await guild.channels.fetch(pugs.queueChannelId).catch(() => null));
    if (!channel || channel.type !== ChannelType.GuildText) return;
    const message = channel.messages.cache.get(pugs.queueMessageId) ?? (await channel.messages.fetch(pugs.queueMessageId).catch(() => null));
    await message?.edit(this.buildPugQueueMessage()).catch((error) => console.warn('Unable to refresh PUG queue message:', error));
  }

  private async withPugQueueLock<T>(operation: () => Promise<T>) {
    const run = this.pugQueueOperation.catch(() => undefined).then(operation);
    this.pugQueueOperation = run.then(() => undefined, () => undefined);
    return run;
  }

  private async respondToPugInteraction(interaction: import('discord.js').ButtonInteraction, content: string) {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content });
      return;
    }

    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }

  private async handlePugInteraction(interaction: import('discord.js').ButtonInteraction) {
    const [, action, first, second] = interaction.customId.split(':');
    if (action === 'join' || action === 'leave') {
      const size = Number(first) as PugQueueSize;
      if (!pugQueueSizes.includes(size)) throw new Error('Unknown PUG queue size.');
      if (action === 'join') await this.joinPugQueue(interaction, size);
      if (action === 'leave') await this.leavePugQueue(interaction, size);
      return;
    }

    if (action === 'mode') {
      await this.recordPugModeVote(interaction, first, second === 'captains' ? 'captains' : 'random');
      return;
    }

    if (action === 'draft') {
      await this.recordPugDraftPick(interaction, first, second);
      return;
    }

    if (action === 'mapban') {
      await this.recordPugMapBan(interaction, first, Number(second));
      return;
    }

    if (action === 'vote' || action === 'vote2') {
      await this.recordPugVote(interaction, first, Number(second), action === 'vote2');
      return;
    }
  }

  private async joinPugQueue(interaction: import('discord.js').ButtonInteraction, size: PugQueueSize) {
    const guild = interaction.guild?.id === config.DISCORD_GUILD_ID ? interaction.guild : await this.getGuild();
    const member = interaction.member instanceof GuildMember
      ? interaction.member
      : guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null));
    if (!member || member.user.bot) throw new Error('Only server members can join the PUG queue.');

    // A player may only ever be in one active PUG match at a time. Letting someone who is already booked
    // into a match (or reserved for one that is still spinning up) re-enter the queue is what produced the
    // "duplicate match / falsely abandoned" bug: they get drafted into a second, simultaneous match, and
    // whichever match they are not physically in then marks them abandoned for being busy in the other
    // one. Reject the join outright.
    if (this.isUserCommittedToPug(member.id)) {
      console.info(`[pug] Rejected queue join for ${member.user.username} (${member.id}) into ${pugQueueLabel(size)}: already committed to an active/forming match.`);
      throw new Error('You are already in an active PUG match. Finish (or have it cancelled) before joining the queue again.');
    }

    const [activeBlock, voiceState] = await Promise.all([
      this.store.getPugActiveAbandonBlock(member.id),
      this.fetchPugMemberVoiceState(guild, member.id)
    ]);
    if (activeBlock?.blockedUntil) {
      throw new Error(`You are temporarily blocked from PUG queues until ${new Date(activeBlock.blockedUntil).toLocaleString('en-US', { timeZone: 'UTC' })} UTC because of a recent abandon.`);
    }

    let queueLength = 0;
    await this.withPugQueueLock(async () => {
      // Re-check under the lock: a match could have started (or reserved this user) between the check
      // above and here.
      if (this.isUserCommittedToPug(member.id)) {
        throw new Error('You are already in an active PUG match. Finish (or have it cancelled) before joining the queue again.');
      }

      for (const [queueSize, players] of this.pugQueues) {
        const existingIndex = players.findIndex((player) => player.userId === member.id);
        if (existingIndex >= 0) players.splice(existingIndex, 1);
        if (!players.length) this.pugQueues.delete(queueSize);
      }

      const queue = this.pugQueues.get(size) ?? [];
      queue.push({ userId: member.id, username: member.user.username, voiceChannelId: voiceState.channelId ?? undefined });
      this.pugQueues.set(size, queue);
      queueLength = queue.length;
      for (const queueSize of pugQueueSizes) this.updatePugQueueCountdown(queueSize);

    });

    console.info(`[pug] ${member.user.username} (${member.id}) joined ${pugQueueLabel(size)} queue (${queueLength}/${size}).`);
    this.requestPugQueueMessageRefresh(interaction.message);
  }

  private async leavePugQueue(interaction: import('discord.js').ButtonInteraction, size: PugQueueSize) {
    let left = false;
    let queueLength = 0;
    await this.withPugQueueLock(async () => {
      const queue = this.pugQueues.get(size) ?? [];
      const filtered = queue.filter((player) => player.userId !== interaction.user.id);
      left = filtered.length !== queue.length;
      queueLength = filtered.length;
      if (filtered.length) this.pugQueues.set(size, filtered);
      else this.pugQueues.delete(size);
      this.updatePugQueueCountdown(size);
    });
    if (left) console.info(`[pug] ${interaction.user.username} (${interaction.user.id}) left ${pugQueueLabel(size)} queue (${queueLength}/${size}).`);
    this.requestPugQueueMessageRefresh(interaction.message);
  }

  private updatePugQueueCountdown(size: PugQueueSize) {
    const queue = this.pugQueues.get(size) ?? [];
    const countdown = this.pugQueueCountdowns.get(size);
    if (queue.length >= size) {
      this.clearPugQueueExpiration(size);
      if (countdown) return;
      const endsAt = Date.now() + PUG_QUEUE_COUNTDOWN_MS;
      const timer = setTimeout(() => {
        this.finishPugQueueCountdown(size).catch((error) => console.warn(`Unable to finish ${pugQueueLabel(size)} PUG queue countdown:`, error));
      }, PUG_QUEUE_COUNTDOWN_MS);
      this.pugQueueCountdowns.set(size, { endsAt, timer });
      console.info(`[pug] ${pugQueueLabel(size)} queue reached ${queue.length}/${size}; starting ${Math.round(PUG_QUEUE_COUNTDOWN_MS / 1000)}s match countdown.`);
      this.syncPugQueueCountdownRefresh();
      this.schedulePugQueueMessageRefresh(0);
      this.schedulePugQueueMessageRefresh(PUG_QUEUE_COUNTDOWN_MS);
      return;
    }

    if (countdown) {
      clearTimeout(countdown.timer);
      this.pugQueueCountdowns.delete(size);
      this.syncPugQueueCountdownRefresh();
      this.schedulePugQueueMessageRefresh(0);
    }
    this.updatePugQueueExpiration(size);
  }

  private updatePugQueueExpiration(size: PugQueueSize) {
    const queue = this.pugQueues.get(size) ?? [];
    if (!queue.length || queue.length >= size) {
      this.clearPugQueueExpiration(size);
      return;
    }

    if (this.pugQueueExpirations.has(size)) return;
    const timer = setTimeout(() => {
      this.expirePugQueue(size).catch((error) => console.warn(`Unable to expire ${pugQueueLabel(size)} PUG queue:`, error));
    }, PUG_QUEUE_EXPIRATION_MS);
    this.pugQueueExpirations.set(size, { timer });
  }

  private clearPugQueueExpiration(size: PugQueueSize) {
    const expiration = this.pugQueueExpirations.get(size);
    if (!expiration) return;
    clearTimeout(expiration.timer);
    this.pugQueueExpirations.delete(size);
  }

  private async expirePugQueue(size: PugQueueSize) {
    let expired = false;
    await this.withPugQueueLock(async () => {
      this.clearPugQueueExpiration(size);
      const queue = this.pugQueues.get(size) ?? [];
      if (queue.length && queue.length < size) {
        this.pugQueues.delete(size);
        expired = true;
      } else {
        this.updatePugQueueCountdown(size);
      }
    });

    if (expired) this.schedulePugQueueMessageRefresh(0);
  }

  private async finishPugQueueCountdown(size: PugQueueSize) {
    const guild = await this.getGuild();
    const countdownResult = await this.withPugQueueLock(async () => {
      const countdown = this.pugQueueCountdowns.get(size);
      if (countdown) {
        clearTimeout(countdown.timer);
        this.pugQueueCountdowns.delete(size);
        this.syncPugQueueCountdownRefresh();
      }

      const queue = this.pugQueues.get(size) ?? [];

      // Defense in depth against the duplicate-match bug: before forming matches, drop any queue entry
      // that is a duplicate userId or belongs to someone already in an active match. Without this, a
      // corrupted queue (e.g. buffered join events replayed in a burst after a reconnect) could deal the
      // same player into two matches at once — exactly the failure we saw, where three overlapping
      // matches were created within four seconds and their players were mass-marked "abandoned".
      const activeMatchPlayerIds = this.collectActivePugMatchPlayerIds();
      const seen = new Set<string>();
      const eligible: PugQueuedPlayer[] = [];
      const excluded: PugQueuedPlayer[] = [];
      for (const player of queue) {
        if (seen.has(player.userId) || activeMatchPlayerIds.has(player.userId) || this.pugReservedPlayerIds.has(player.userId)) {
          excluded.push(player);
          continue;
        }
        seen.add(player.userId);
        eligible.push(player);
      }
      if (excluded.length) {
        console.warn(`[pug] ${pugQueueLabel(size)} countdown: excluded ${excluded.length} ineligible queue entr${excluded.length === 1 ? 'y' : 'ies'} (already in a match or duplicated) before forming matches: ${excluded.map((player) => player.userId).join(', ')}`);
      }

      const matchCount = Math.floor(eligible.length / size);
      if (matchCount <= 0) {
        // Persist the cleaned (deduped, no-longer-in-match) queue so the stale entries can't accumulate.
        if (eligible.length) this.pugQueues.set(size, eligible);
        else this.pugQueues.delete(size);
        this.updatePugQueueCountdown(size);
        console.info(`[pug] ${pugQueueLabel(size)} countdown fired with only ${eligible.length}/${size} eligible players; not starting a match.`);
        return { playersForMatches: [] as PugQueuedPlayer[], matchCount: 0 };
      }

      const playersForMatches = eligible.slice(0, matchCount * size);
      const leftover = eligible.slice(matchCount * size);
      if (leftover.length) this.pugQueues.set(size, leftover);
      else this.pugQueues.delete(size);
      // Reserve the drafted players synchronously, inside the queue lock, BEFORE the async match build
      // begins. This closes the window in which a player is out of the queue but not yet in `pugMatches`
      // and could otherwise be re-queued and double-booked. `startPugMatch` releases the reservation once
      // the match is registered (or if the build fails).
      for (const player of playersForMatches) this.pugReservedPlayerIds.add(player.userId);
      this.updatePugQueueCountdown(size);
      return { playersForMatches, matchCount };
    });

    const matchesToStart = countdownResult.playersForMatches.length
      ? await this.createEloBalancedPugMatches(countdownResult.playersForMatches, size, countdownResult.matchCount).catch((error) => {
          // Reservations were taken under the lock above; if we fail before handing them to startPugMatch
          // (which is what normally releases them) we must free them here or those players are locked out.
          this.releasePugReservations(countdownResult.playersForMatches.map((player) => player.userId));
          console.warn(`Unable to balance ${pugQueueLabel(size)} PUG matches; releasing reservations:`, error);
          return [] as PugQueuedPlayer[][];
        })
      : [];

    if (matchesToStart.length) {
      console.info(`[pug] Forming ${matchesToStart.length} ${pugQueueLabel(size)} match(es) from countdown; rosters: ${matchesToStart.map((players) => `[${players.map((player) => player.userId).join(', ')}]`).join(' ')}`);
    }

    this.schedulePugQueueMessageRefresh(0);
    for (const players of matchesToStart) {
      this.startPugMatch(guild, size, players).catch((error) => {
        // The match failed to spin up before it was registered; free its reserved players so a failed
        // build can never permanently lock them out of the queue. They can re-join to be matched again.
        this.releasePugReservations(players.map((player) => player.userId));
        console.warn(`Unable to start ${pugQueueLabel(size)} PUG match:`, error);
      });
    }
  }

  private async createEloBalancedPugMatches(players: PugQueuedPlayer[], size: PugQueueSize, matchCount: number) {
    const settings = await this.store.getPugEloSettings();
    const ratings = await this.store.getPugEloRatings();
    const ratingsByUserId = new Map(ratings.map((rating) => [rating.userId, rating.rating]));
    const sortedPlayers = [...players].sort((a, b) => {
      const ratingDifference = (ratingsByUserId.get(b.userId) ?? settings.startingRating) - (ratingsByUserId.get(a.userId) ?? settings.startingRating);
      return ratingDifference || a.username.localeCompare(b.username) || a.userId.localeCompare(b.userId);
    });

    const matches: PugQueuedPlayer[][] = [];
    for (let index = 0; index < matchCount; index += 1) {
      matches.push(sortedPlayers.slice(index * size, (index + 1) * size));
    }
    return matches;
  }

  private async startPugMatch(guild: Guild, size: PugQueueSize, players: PugQueuedPlayer[]) {
    const me = await assertBotPermissions(guild);
    const matchId = randomUUID();
    const playerIds = players.map((player) => player.userId);
    const overwrites = buildPugMatchPermissionOverwrites(guild, me.id, playerIds);

    await this.ensurePugLobbyChannel(guild);
    const matchDisplayId = formatPugMatchId(matchId);
    const category = await guild.channels.create({ name: `pug match ${matchDisplayId}`, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason: 'PUG match category created when queue filled' });
    const [queueVoice, text] = await Promise.all([
      guild.channels.create({ name: 'queue', type: ChannelType.GuildVoice, parent: category.id, permissionOverwrites: overwrites, reason: 'PUG queue voice channel created when queue filled' }),
      guild.channels.create({ name: 'pug-match', type: ChannelType.GuildText, parent: category.id, permissionOverwrites: overwrites, topic: `PUG match ${matchDisplayId} (${matchId})`, reason: 'PUG match text channel created when queue filled' })
    ]);

    const fetchedPlayers = await Promise.all(playerIds.map(async (playerId) => this.fetchPugMemberVoiceState(guild, playerId)));
    const playerUsernames = new Map(playerIds.map((playerId, index) => [playerId, fetchedPlayers[index].member?.user.username ?? players[index].username]));

    // Dispatch the voice moves first and let nothing non-essential gate them. Discord rate-limits member
    // moves per guild (one shared bucket for PATCH /guilds/{id}/members/{id}), so any REST call issued
    // before or alongside the moves only delays the first move and steals slots from that scarce bucket.
    // Rank-role assignment, the match-log write and the lobby rename are cosmetic/bookkeeping and run
    // after the moves are dispatched.
    const movePromise = Promise.all(players.map(async (player, index) => {
      const { member, channelId } = fetchedPlayers[index];
      if (!member) return;
      if (channelId === queueVoice.id) return;
      if (channelId) {
        const moved = await member.voice.setChannel(queueVoice, 'PUG queue filled').then(() => true, (error) => {
          console.warn(`Unable to move PUG player ${player.userId}:`, error);
          return false;
        });
        if (moved) return;
      }
      await member.send({ content: `Your PUG queue is ready in **${guild.name}**. Join ${queueVoice.toString()} so the match can begin.` }).catch((error) => console.warn(`Unable to DM PUG player ${player.userId}:`, error));
    }));

    const playerRanks = await this.buildPugPlayerRanks(guild, playerIds);
    const now = new Date().toISOString();
    const match: PugMatch = { id: matchId, size, playerIds, playerUsernames, playerRankLabels: playerRanks.labels, playerRankRoleIds: playerRanks.roleIds, categoryId: category.id, queueVoiceChannelId: queueVoice.id, textChannelId: text.id, teamVoiceChannelIds: [], modeVotes: new Map(), votes: new Map(), createdAt: now, updatedAt: now };
    this.pugMatches.set(matchId, match);
    // The match is now discoverable via `pugMatches`, so the reservation has done its job — release it.
    // (Any pre-registration failure releases it via the caller's .catch below.)
    this.releasePugReservations(playerIds);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
    this.armPugMatchWatchdog(match);
    console.info(`[pug] Created ${pugQueueLabel(size)} match ${matchDisplayId} (${matchId}); players: ${playerIds.map((id) => `${playerUsernames.get(id) ?? id} (${id})`).join(', ')}.`);

    try {
      await movePromise;
      // Rank-role edits share the per-guild member rate-limit bucket with the moves, so run them strictly
      // after the moves rather than concurrently; the lobby rename is throttle-prone (2/10min) and must
      // never gate motion. Failures here are cosmetic and should not abort an already-started match.
      await this.applyPugRankRoles(guild, playerRanks.assignments).catch((error) => console.warn('Unable to assign PUG rank roles after match start:', error));
      await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after match start:', error));

      await text.send({ content: `${playerIds.map((id) => `<@${id}>`).join(' ')} PUG queue is full. Waiting for everyone to join ${queueVoice.toString()} before team selection starts.`, allowedMentions: { users: playerIds } });
      await this.waitForPugPlayersInQueue(guild, match);
      if (!this.pugMatches.has(match.id)) return;
      await this.sendPugModeVotePrompt(text, match, `${match.playerIds.map((id) => `<@${id}>`).join(' ')} everyone is in the queue voice channel. Vote on how teams should be created. A majority vote decides the team selection mode.`);
    } catch (error) {
      // Without this, a throw here (transient Discord error, gateway reconnect, rate limit) would leave the
      // match stuck "ongoing" with its channels orphaned forever. Clean it up instead.
      console.warn(`PUG match ${match.id} failed during setup or the queue-join wait; cleaning it up:`, error);
      await this.cancelStalledPugMatch(match, 'Canceled after an error during match setup').catch((cleanupError) => console.warn(`Unable to clean up failed PUG match ${match.id}:`, cleanupError));
    }
  }

  private async buildPugPlayerRanks(guild: Guild, playerIds: string[]) {
    const [ratings, rankSettings, rankRoles, rankEmojis] = await Promise.all([this.store.getPugEloRatings(), this.store.getPugRankSettings(), this.ensurePugRankRoles(guild), this.ensurePugRankEmojis(guild)]);
    const topMasterUserIds = getTopMasterUserIds(ratings, rankSettings.masterEnabled ? rankSettings.masterPlayerCount : 0);
    const ratingsByUserId = new Map(ratings.map((rating) => [rating.userId, rating]));
    const labels = new Map<string, string>();
    const roleIds = new Map<string, string>();
    const assignments = new Map<string, string>();
    await Promise.all(playerIds.map(async (userId) => {
      const rating = ratingsByUserId.get(userId);
      if (!rating) return;
      const rank = resolvePugRank(rating, rankSettings, topMasterUserIds);
      const role = rankRoles.get(rank.id);
      labels.set(userId, formatPugRankDisplay(rank, role, rankEmojis.get(rank.id)));
      if (role) {
        roleIds.set(userId, role.id);
        assignments.set(userId, role.id);
      }
    }));
    return { labels, roleIds, assignments };
  }

  private async waitForPugPlayersInQueue(guild: Guild, match: PugMatch) {
    const firstMissingAt = new Map<string, number>();
    const abandonedMissingPlayerIds = new Set<string>();
    const firstUnreplacedMissingAt = new Map<string, number>();

    while (this.pugMatches.has(match.id)) {
      const polledPlayerIds = [...match.playerIds];
      const polledStates = await Promise.all(polledPlayerIds.map((userId) => this.fetchPugMemberVoiceState(guild, userId)));
      let missingPlayerIds = polledPlayerIds.filter((userId, index) => polledStates[index].channelId !== match.queueVoiceChannelId);

      // The bulk check above reads the gateway-maintained voice-state cache. Before treating anyone as
      // missing — which can escalate to an abandon penalty — confirm the stragglers with a forced REST
      // fetch so a momentarily stale cache can never wrongly penalize a player who has actually joined.
      const observedChannelIds = new Map<string, string | null>();
      if (missingPlayerIds.length) {
        const confirmations = await Promise.all(missingPlayerIds.map(async (userId) => {
          const { channelId, reliable } = await this.fetchPugMemberVoiceState(guild, userId, { force: true });
          return { userId, channelId, reliable, present: channelId === match.queueVoiceChannelId };
        }));
        for (const confirmation of confirmations) observedChannelIds.set(confirmation.userId, confirmation.channelId);

        // Only players we can RELIABLY confirm are not in the queue channel count as missing. When the
        // forced fetch failed (Discord unreachable), the read is unreliable — treat them as "still here
        // for now" so a connectivity blip can never mark an actually-present player as abandoned.
        const unreliable = confirmations.filter((confirmation) => !confirmation.present && !confirmation.reliable);
        if (unreliable.length) {
          console.warn(`[pug] Match ${formatPugMatchId(match.id)}: could not reliably read voice state for ${unreliable.map((confirmation) => confirmation.userId).join(', ')} (Discord API failing); deferring any abandon decision this cycle.`);
        }
        missingPlayerIds = confirmations.filter((confirmation) => !confirmation.present && confirmation.reliable).map((confirmation) => confirmation.userId);
      }

      if (!missingPlayerIds.length) {
        for (const userId of firstMissingAt.keys()) {
          if (!abandonedMissingPlayerIds.has(userId)) console.info(`[pug] Match ${formatPugMatchId(match.id)}: ${match.playerUsernames.get(userId) ?? userId} rejoined the queue voice channel before the abandon grace elapsed.`);
        }
        return;
      }

      const now = Date.now();
      for (const userId of missingPlayerIds) {
        if (abandonedMissingPlayerIds.has(userId)) {
          const replacement = await this.pullPugReplacement(match);
          if (replacement) {
            abandonedMissingPlayerIds.delete(userId);
            firstUnreplacedMissingAt.delete(userId);
            console.info(`[pug] Match ${formatPugMatchId(match.id)}: replacing abandoned ${match.playerUsernames.get(userId) ?? userId} with queued ${replacement.username} (${replacement.userId}).`);
            await this.replacePugPlayer(guild, match, userId, replacement);
            firstMissingAt.set(replacement.userId, Date.now());
            continue;
          }

          if (!firstUnreplacedMissingAt.has(userId)) firstUnreplacedMissingAt.set(userId, now);
          if (now - (firstUnreplacedMissingAt.get(userId) ?? now) >= PUG_UNREPLACED_PLAYER_CANCEL_MS) {
            console.warn(`[pug] Match ${formatPugMatchId(match.id)}: no replacement found within ${Math.round(PUG_UNREPLACED_PLAYER_CANCEL_MS / 60000)}min for missing ${missingPlayerIds.join(', ')}; cancelling.`);
            await this.cancelPugMatchForInsufficientPlayers(guild, match, missingPlayerIds);
            return;
          }
          continue;
        }
        if (!firstMissingAt.has(userId)) {
          firstMissingAt.set(userId, now);
          console.info(`[pug] Match ${formatPugMatchId(match.id)}: ${match.playerUsernames.get(userId) ?? userId} (${userId}) not in queue voice (observed channel ${observedChannelIds.get(userId) ?? 'none'}); starting ${Math.round(PUG_ABANDON_GRACE_MS / 1000)}s grace before abandon.`);
        }
        if (now - (firstMissingAt.get(userId) ?? now) < PUG_ABANDON_GRACE_MS) continue;

        console.warn(`[pug] Match ${formatPugMatchId(match.id)}: marking ${match.playerUsernames.get(userId) ?? userId} (${userId}) ABANDONED after ${Math.round(PUG_ABANDON_GRACE_MS / 1000)}s missing (observed channel ${observedChannelIds.get(userId) ?? 'none'}, expected queue channel ${match.queueVoiceChannelId}).`);
        const replacement = await this.pullPugReplacement(match);
        await this.recordPugAbandon(guild, match, userId, replacement);
        firstMissingAt.delete(userId);
        if (replacement) {
          await this.replacePugPlayer(guild, match, userId, replacement);
          firstMissingAt.set(replacement.userId, Date.now());
        } else {
          abandonedMissingPlayerIds.add(userId);
          firstUnreplacedMissingAt.set(userId, now);
          const channel = await guild.channels.fetch(match.textChannelId).catch(() => null);
          if (channel?.type === ChannelType.GuildText) {
            await channel.send(`<@${userId}> did not join within 2 minutes and has been marked abandoned. Waiting up to 10 minutes for the next queued player to replace them.`).catch(() => undefined);
          }
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  private async pullPugReplacement(match: PugMatch) {
    return this.withPugQueueLock(async () => {
      const queue = this.pugQueues.get(match.size) ?? [];
      while (queue.length) {
        const candidate = queue.shift()!;
        // Skip anyone already committed to a match (this one or another) or reserved for a forming one, so
        // a replacement can never pull a player into a second simultaneous match.
        if (!this.isUserCommittedToPug(candidate.userId) && !(await this.store.getPugActiveAbandonBlock(candidate.userId))) {
          if (queue.length) this.pugQueues.set(match.size, queue);
          else this.pugQueues.delete(match.size);
          this.updatePugQueueCountdown(match.size);
          this.schedulePugQueueMessageRefresh(0);
          return candidate;
        }
      }
      this.pugQueues.delete(match.size);
      this.updatePugQueueCountdown(match.size);
      this.schedulePugQueueMessageRefresh(0);
      return undefined;
    });
  }

  private async cancelPugMatchForInsufficientPlayers(guild: Guild, match: PugMatch, missingPlayerIds: string[]) {
    if (!this.pugMatches.has(match.id)) return;
    console.warn(`[pug] Cancelling match ${formatPugMatchId(match.id)} for insufficient players; still missing: ${missingPlayerIds.map((userId) => `${match.playerUsernames.get(userId) ?? userId} (${userId})`).join(', ')}.`);
    this.stopPugVoteTimers(match);
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    const missingList = missingPlayerIds.map((userId) => `<@${userId}>`).join(', ');
    if (text?.type === ChannelType.GuildText) {
      await text.send(`This PUG match did not have enough players in the queue voice channel after waiting 10 minutes for a replacement${missingList ? ` (${missingList})` : ''}. Canceling the match with no ELO changes.`).catch(() => undefined);
    }
    const endedAt = new Date().toISOString();
    match.updatedAt = endedAt;
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match, { status: 'deleted', result: 'Canceled after 10 minutes without a replacement for a missing player', endedAt }));
    this.pugMatches.delete(match.id);
    await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after insufficient-player cancellation:', error));
    await this.cleanupPugMatchChannels(match, 'PUG match canceled after 10 minutes without a replacement for a missing player');
  }

  private async recordPugAbandon(guild: Guild, match: PugMatch, userId: string, replacement?: PugQueuedPlayer) {
    const settings = await this.store.getPugAbandonSettings();
    const now = new Date();
    const blockedUntil = settings.blockMinutes > 0 ? new Date(now.getTime() + settings.blockMinutes * 60 * 1000).toISOString() : undefined;
    const log: PugAbandonLog = {
      id: randomUUID(),
      matchId: match.id,
      size: match.size,
      userId,
      username: match.playerUsernames.get(userId),
      replacementUserId: replacement?.userId,
      replacementUsername: replacement?.username,
      eloPenalty: settings.eloPenalty,
      blockedUntil,
      createdAt: now.toISOString()
    };
    await this.store.recordPugAbandon(log);
    await this.syncPugRankRolesForUsers([userId]).catch((error) => console.warn('Unable to sync PUG rank role after abandon:', error));
    const channel = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (channel?.type === ChannelType.GuildText) {
      const penaltyText = settings.eloPenalty > 0 ? ` They received a ${settings.eloPenalty} ELO abandon penalty.` : '';
      const blockText = blockedUntil ? ` They are blocked from queues until ${new Date(blockedUntil).toLocaleString('en-US', { timeZone: 'UTC' })} UTC.` : '';
      await channel.send(`<@${userId}> did not join the queue voice channel in time and has been marked abandoned.${penaltyText}${blockText}`).catch(() => undefined);
    }
  }

  private async replacePugPlayer(guild: Guild, match: PugMatch, abandonedUserId: string, replacement: PugQueuedPlayer) {
    const index = match.playerIds.indexOf(abandonedUserId);
    if (index < 0) return;
    match.playerIds[index] = replacement.userId;
    match.playerUsernames.delete(abandonedUserId);
    match.playerUsernames.set(replacement.userId, replacement.username);
    match.playerRankLabels.delete(abandonedUserId);
    match.playerRankRoleIds.delete(abandonedUserId);
    const playerRanks = await this.buildPugPlayerRanks(guild, [replacement.userId]);
    const replacementRank = playerRanks.labels.get(replacement.userId);
    const replacementRoleId = playerRanks.roleIds.get(replacement.userId);
    if (replacementRank) match.playerRankLabels.set(replacement.userId, replacementRank);
    if (replacementRoleId) match.playerRankRoleIds.set(replacement.userId, replacementRoleId);
    await this.applyPugRankRoles(guild, playerRanks.assignments);
    match.modeVotes.delete(abandonedUserId);
    match.votes.delete(abandonedUserId);
    match.updatedAt = new Date().toISOString();

    await Promise.all([match.categoryId, match.queueVoiceChannelId, match.textChannelId].map(async (channelId) => {
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel || !('permissionOverwrites' in channel)) return;
      await channel.permissionOverwrites.delete(abandonedUserId, 'PUG abandoned before joining').catch(() => undefined);
      await channel.permissionOverwrites.edit(replacement.userId, { ViewChannel: true, Connect: true, Speak: true, SendMessages: true, ReadMessageHistory: true }, { type: OverwriteType.Member, reason: 'PUG replacement added' }).catch(() => undefined);
    }));

    const { member, channelId } = await this.fetchPugMemberVoiceState(guild, replacement.userId);
    const queueVoice = await guild.channels.fetch(match.queueVoiceChannelId).catch(() => null);
    if (member && queueVoice?.type === ChannelType.GuildVoice) {
      const moved = !channelId
        ? false
        : channelId === queueVoice.id
          ? true
          : await member.voice.setChannel(queueVoice, 'PUG replacement added').then(() => true, () => false);
      if (!moved) await member.send({ content: `You are replacing a player who did not join in time for a PUG match in **${guild.name}**. Join ${queueVoice.toString()} now.` }).catch(() => undefined);
    }
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (text?.type === ChannelType.GuildText) {
      await text.send({ content: `<@${replacement.userId}> you are replacing a player who did not join in time. Please join ${queueVoice?.toString() ?? 'the queue voice channel'} now.`, allowedMentions: { users: [replacement.userId] } }).catch(() => undefined);
      await this.refreshPugModeVoteMessage(match);
    }
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async recordPugModeVote(interaction: import('discord.js').ButtonInteraction, matchId: string, mode: PugTeamMode) {
    const match = this.pugMatches.get(matchId);
    if (!match) throw new Error('This PUG match is no longer active.');
    if (!match.playerIds.includes(interaction.user.id)) throw new Error('Only queued players can vote on the team mode.');
    if (match.selectedMode) throw new Error('The team mode has already been selected.');

    const previous = match.modeVotes.get(interaction.user.id);
    if (previous === mode) {
      match.modeVotes.delete(interaction.user.id);
      await this.respondToPugInteraction(interaction, 'Team mode vote canceled.');
    } else {
      match.modeVotes.set(interaction.user.id, mode);
      await this.respondToPugInteraction(interaction, 'Team mode vote recorded.');
    }
    await this.refreshPugModeVoteMessage(match);

    const selectedMode = majorityModeVote(match);
    if (!selectedMode) return;
    await this.choosePugMode(match, selectedMode);
  }

  private async refreshPugModeVoteMessage(match: PugMatch) {
    if (!match.modeVoteMessageId) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;
    const message = await text.messages.fetch(match.modeVoteMessageId).catch(() => null);
    await message?.edit({ embeds: [buildPugModeVoteEmbed(match)] }).catch((error) => console.warn('Unable to refresh PUG mode vote message:', error));
  }

  private async choosePugMode(match: PugMatch, mode: PugTeamMode) {
    if (match.selectedMode) return;
    match.selectedMode = mode;
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));

    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) throw new Error('PUG text channel no longer exists.');

    this.stopPugModeVoteReposter(match);
    if (match.modeVoteMessageId) {
      const message = await text.messages.fetch(match.modeVoteMessageId).catch(() => null);
      await message?.edit({ embeds: [buildPugModeVoteEmbed(match)], components: [] }).catch((error) => console.warn('Unable to finalize PUG mode vote message:', error));
    }

    if (mode === 'captains') {
      await this.startPugCaptainDraft(text, match);
      return;
    }

    const teams = await this.createRandomPugTeams(match.playerIds, match.size);
    await this.finalizePugTeams(guild, text, match, teams, 'Random teams won the majority vote and teams have been created.');
  }

  private async createRandomPugTeams(playerIds: string[], size: PugQueueSize) {
    const [settings, ratings] = await Promise.all([this.store.getPugEloSettings(), this.store.getPugEloRatings()]);
    const ratingsByUserId = new Map(ratings.map((rating) => [rating.userId, rating.rating]));
    return createEloSeededRandomTeams(playerIds, size, ratingsByUserId, settings.startingRating);
  }

  private async startPugCaptainDraft(text: import('discord.js').TextChannel, match: PugMatch) {
    const captainIds = shuffle(match.playerIds).slice(0, getPugTeamCount(match.size));
    const captainSet = new Set(captainIds);
    const teams = captainIds.map((captainId) => [captainId]);
    match.captainDraft = {
      captainIds,
      teams,
      availablePlayerIds: match.playerIds.filter((playerId) => !captainSet.has(playerId)),
      currentCaptainIndex: 0,
      picksThisTurn: 0
    };

    const message = await text.send({
      content: `${captainIds.map((id) => `<@${id}>`).join(' ')} Captains won the majority vote. Captains will now draft one player per turn in order.`,
      embeds: [buildPugCaptainDraftEmbed(match)],
      components: buildPugCaptainDraftRows(match),
      allowedMentions: { users: captainIds }
    });
    match.captainDraft.messageId = message.id;
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private autoAssignFinalPugDraftPlayer(match: PugMatch) {
    const draft = match.captainDraft;
    if (!draft || draft.availablePlayerIds.length !== 1) return undefined;
    const playerId = draft.availablePlayerIds[0];
    draft.teams[draft.currentCaptainIndex].push(playerId);
    draft.availablePlayerIds = [];
    draft.picksThisTurn = 0;
    return playerId;
  }

  private async recordPugDraftPick(interaction: import('discord.js').ButtonInteraction, matchId: string, playerId: string) {
    const match = this.pugMatches.get(matchId);
    if (!match?.captainDraft) throw new Error('This captain draft is no longer active.');
    const draft = match.captainDraft;
    const currentCaptainId = draft.captainIds[draft.currentCaptainIndex];
    if (interaction.user.id !== currentCaptainId) throw new Error(`It is <@${currentCaptainId}>'s turn to pick.`);
    if (!draft.availablePlayerIds.includes(playerId)) throw new Error('That player is no longer available to pick.');

    draft.teams[draft.currentCaptainIndex].push(playerId);
    draft.availablePlayerIds = draft.availablePlayerIds.filter((availableId) => availableId !== playerId);
    draft.picksThisTurn += 1;

    if (draft.availablePlayerIds.length && draft.picksThisTurn >= getPugCaptainPicksPerTurn(match.size)) {
      draft.currentCaptainIndex = (draft.currentCaptainIndex + 1) % draft.captainIds.length;
      draft.picksThisTurn = 0;
    }

    const automaticallyAssignedPlayerId = this.autoAssignFinalPugDraftPlayer(match);
    await this.respondToPugInteraction(interaction, automaticallyAssignedPlayerId ? `You picked <@${playerId}>. <@${automaticallyAssignedPlayerId}> was automatically assigned to the last team to pick.` : `You picked <@${playerId}>.`);

    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;

    if (draft.availablePlayerIds.length) {
      await this.refreshPugCaptainDraftMessage(text, match);
      match.updatedAt = new Date().toISOString();
      await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
      return;
    }

    await this.refreshPugCaptainDraftMessage(text, match, true);
    await this.finalizePugTeams(guild, text, match, draft.teams, 'Captains drafted their teams.');
  }

  private async refreshPugCaptainDraftMessage(text: import('discord.js').TextChannel, match: PugMatch, completed = false) {
    const draft = match.captainDraft;
    if (!draft?.messageId) return;
    const message = await text.messages.fetch(draft.messageId).catch(() => null);
    await message?.edit({
      embeds: [buildPugCaptainDraftEmbed(match)],
      components: completed ? [] : buildPugCaptainDraftRows(match)
    }).catch((error) => console.warn('Unable to refresh PUG captain draft message:', error));
  }

  private async finalizePugTeams(guild: Guild, text: import('discord.js').TextChannel, match: PugMatch, teams: string[][], description: string, options: { reuseTeamVoiceChannels?: boolean; preserveMap?: boolean } = {}) {
    const preservedMap = options.preserveMap ? match.map : undefined;
    match.teams = teams.map((team) => [...team]);
    match.map = preservedMap;
    match.mapBan = undefined;
    match.updatedAt = new Date().toISOString();
    await this.createPugTeamVoiceChannels(guild, match, teams, { reuseExisting: options.reuseTeamVoiceChannels });
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));

    await text.send({
      embeds: [new EmbedBuilder().setTitle('PUG Teams').setColor(0xc90820).setDescription(`${description}${preservedMap ? `\n\n**Map:** ${preservedMap}` : '\n\nMap bans will start next.'}`).addFields(teams.map((team, index) => ({ name: `Team ${index + 1}`, value: team.map((id, playerIndex) => `${playerIndex === 0 && match.selectedMode === 'captains' ? '⭐ ' : ''}${formatPugPlayerLabel(match, id)}`).join('\n') || 'No players', inline: true })))],
      allowedMentions: { users: match.playerIds }
    });

    if (preservedMap) {
      await this.sendPugVotePrompt(text, match, teams.length);
      return;
    }

    await this.startPugMapBan(text, match);
  }


  private async startPugMapBan(text: import('discord.js').TextChannel, match: PugMatch) {
    if (!match.teams?.length) return;
    const candidateMaps = await this.pickPugMapCandidates(match.teams.length + 1);
    if (candidateMaps.length <= 1) {
      match.map = candidateMaps[0];
      match.mapBan = undefined;
      if (match.map) this.lastPickedPugMap = match.map;
      match.updatedAt = new Date().toISOString();
      await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
      await text.send({ content: match.map ? `**Map selected:** ${match.map}` : 'No PUG maps are configured. Starting the result vote without a map.' });
      await this.sendPugVotePrompt(text, match, match.teams.length);
      return;
    }

    const teamOrder = shuffle(Array.from({ length: match.teams.length }, (_, index) => String(index))).map(Number);
    match.mapBan = {
      candidateMaps,
      teamOrder,
      currentTurn: 0,
      bans: [],
      votes: {},
      endsAt: new Date(Date.now() + PUG_MAP_BAN_TURN_MS).toISOString()
    };
    match.map = undefined;
    const currentTeamIndex = this.getCurrentPugMapBanTeam(match);
    const message = await text.send({
      content: this.buildPugMapBanContent(match),
      embeds: [buildPugMapBanEmbed(match)],
      components: buildPugMapBanRows(match),
      allowedMentions: currentTeamIndex === undefined ? undefined : { users: match.teams[currentTeamIndex] ?? [] }
    });
    match.mapBan.messageId = message.id;
    match.updatedAt = new Date().toISOString();
    this.startPugMapBanTimer(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async resumePugMapBan(text: import('discord.js').TextChannel, match: PugMatch) {
    if (!match.mapBan || !match.teams?.length) return;
    if (this.getAvailablePugMapBanMaps(match).length <= 1 || match.mapBan.currentTurn >= match.mapBan.teamOrder.length) {
      await this.completePugMapBan(text, match);
      return;
    }
    match.mapBan.endsAt ??= new Date(Date.now() + PUG_MAP_BAN_TURN_MS).toISOString();
    if (match.mapBan.messageId) await this.refreshPugMapBanMessage(text, match).catch((error) => console.warn('Unable to refresh PUG map ban message:', error));
    else {
      const currentTeamIndex = this.getCurrentPugMapBanTeam(match);
      const message = await text.send({
        content: this.buildPugMapBanContent(match),
        embeds: [buildPugMapBanEmbed(match)],
        components: buildPugMapBanRows(match),
        allowedMentions: currentTeamIndex === undefined ? undefined : { users: match.teams[currentTeamIndex] ?? [] }
      });
      match.mapBan.messageId = message.id;
    }
    this.startPugMapBanTimer(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async pickPugMapCandidates(count: number) {
    const previousPick = this.pugMapPickOperation;
    let releasePickLock!: () => void;
    this.pugMapPickOperation = new Promise((resolve) => {
      releasePickLock = resolve;
    });

    await previousPick;
    try {
      const settings = await this.store.getAdministratorSettings();
      const maps = uniqueMapPool(settings.pugs?.mapPool ?? []);
      return shuffle(maps).slice(0, Math.min(count, maps.length));
    } finally {
      releasePickLock();
    }
  }

  private async recordPugMapBan(interaction: import('discord.js').ButtonInteraction, matchId: string, mapIndex: number) {
    const match = this.pugMatches.get(matchId);
    if (!match?.mapBan || !match.teams?.length) throw new Error('Map bans are no longer active for this PUG match.');
    const teamIndex = this.getCurrentPugMapBanTeam(match);
    if (teamIndex === undefined) throw new Error('Map bans are already complete.');
    const team = match.teams[teamIndex] ?? [];
    if (!team.includes(interaction.user.id)) throw new Error(`It is Team ${teamIndex + 1}'s turn to vote on a map ban.`);
    const map = match.mapBan.candidateMaps[mapIndex];
    if (!map || !this.getAvailablePugMapBanMaps(match).includes(map)) throw new Error('That map is no longer available to ban.');

    match.mapBan.votes ??= {};
    if (match.mapBan.votes[interaction.user.id] === map) delete match.mapBan.votes[interaction.user.id];
    else match.mapBan.votes[interaction.user.id] = map;

    const threshold = getPugMapBanVoteThreshold(team.length);
    const voteCount = getPugMapBanVoteCount(match, teamIndex, map);
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) {
      match.updatedAt = new Date().toISOString();
      await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
      await this.respondToPugInteraction(interaction, `Map ban vote recorded (${voteCount}/${threshold}).`);
      return;
    }

    if (voteCount >= threshold) {
      this.stopPugMapBanTimer(match);
      await this.applyPugMapBan(text, match, teamIndex, map);
      await this.respondToPugInteraction(interaction, `Team ${teamIndex + 1} reached ${threshold}/${team.length} votes and banned ${map}.`);
      return;
    }

    match.updatedAt = new Date().toISOString();
    await this.respondToPugInteraction(interaction, `Map ban vote recorded (${voteCount}/${threshold} for ${map}).`);
    await this.refreshPugMapBanMessage(text, match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async applyPugMapBan(text: import('discord.js').TextChannel, match: PugMatch, teamIndex: number, map: string, auto = false) {
    if (!match.mapBan) return;
    match.mapBan.bans.push({ teamIndex, map });
    match.mapBan.currentTurn += 1;
    match.mapBan.votes = {};
    match.mapBan.endsAt = new Date(Date.now() + PUG_MAP_BAN_TURN_MS).toISOString();
    match.updatedAt = new Date().toISOString();

    if (auto) await text.send({ content: `Team ${teamIndex + 1} did not vote to ban within 30 seconds, so ${map} was auto-banned.` });
    if (this.getAvailablePugMapBanMaps(match).length <= 1 || match.mapBan.currentTurn >= match.mapBan.teamOrder.length) {
      await this.completePugMapBan(text, match);
      return;
    }

    await this.refreshPugMapBanMessage(text, match);
    this.startPugMapBanTimer(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private startPugMapBanTimer(match: PugMatch) {
    this.stopPugMapBanTimer(match);
    if (!match.mapBan) return;
    const delay = Math.max(0, new Date(match.mapBan.endsAt ?? Date.now()).getTime() - Date.now());
    match.mapBan.timer = setTimeout(() => {
      this.expirePugMapBanTurn(match.id).catch((error) => console.warn('Unable to expire PUG map ban turn:', error));
    }, delay);
  }

  private stopPugMapBanTimer(match: PugMatch) {
    if (!match.mapBan?.timer) return;
    clearTimeout(match.mapBan.timer);
    match.mapBan.timer = undefined;
  }

  private async expirePugMapBanTurn(matchId: string) {
    const match = this.pugMatches.get(matchId);
    if (!match?.mapBan || !match.teams?.length || match.map || match.voteMode) return;
    const teamIndex = this.getCurrentPugMapBanTeam(match);
    const availableMaps = this.getAvailablePugMapBanMaps(match);
    if (teamIndex === undefined || availableMaps.length <= 1) return;
    const map = availableMaps[randomIndex(availableMaps.length)];

    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;
    await this.applyPugMapBan(text, match, teamIndex, map, true);
  }

  private async completePugMapBan(text: import('discord.js').TextChannel, match: PugMatch) {
    if (!match.mapBan || !match.teams?.length) return;
    this.stopPugMapBanTimer(match);
    const availableMaps = this.getAvailablePugMapBanMaps(match);
    const selectedMap = availableMaps.length ? availableMaps[randomIndex(availableMaps.length)] : match.mapBan.candidateMaps[randomIndex(match.mapBan.candidateMaps.length)];
    match.map = selectedMap;
    this.lastPickedPugMap = selectedMap;
    const mapBan = match.mapBan;
    match.mapBan = undefined;
    match.updatedAt = new Date().toISOString();
    if (mapBan.messageId) {
      const message = await text.messages.fetch(mapBan.messageId).catch(() => null);
      await message?.edit({ content: `Map bans complete. **Selected map:** ${selectedMap}`, embeds: [buildCompletedPugMapBanEmbed(match, mapBan, selectedMap)], components: [] }).catch((error) => console.warn('Unable to finalize PUG map ban message:', error));
    } else {
      await text.send({ content: `Map bans complete. **Selected map:** ${selectedMap}` });
    }
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
    await this.sendPugVotePrompt(text, match, match.teams.length);
  }

  private async refreshPugMapBanMessage(text: import('discord.js').TextChannel, match: PugMatch) {
    if (!match.mapBan?.messageId) return;
    const message = await text.messages.fetch(match.mapBan.messageId).catch(() => null);
    const currentTeamIndex = this.getCurrentPugMapBanTeam(match);
    await message?.edit({
      content: this.buildPugMapBanContent(match),
      embeds: [buildPugMapBanEmbed(match)],
      components: buildPugMapBanRows(match),
      allowedMentions: currentTeamIndex === undefined ? undefined : { users: match.teams?.[currentTeamIndex] ?? [] }
    }).catch((error) => console.warn('Unable to refresh PUG map ban message:', error));
  }

  private buildPugMapBanContent(match: PugMatch) {
    const teamIndex = this.getCurrentPugMapBanTeam(match);
    if (teamIndex === undefined) return 'Map bans are complete.';
    const endsAt = match.mapBan?.endsAt ? Math.floor(new Date(match.mapBan.endsAt).getTime() / 1000) : undefined;
    const teamSize = match.teams?.[teamIndex]?.length ?? 0;
    const threshold = getPugMapBanVoteThreshold(teamSize);
    return `${match.teams?.[teamIndex]?.map((id) => `<@${id}>`).join(' ') ?? ''} Team ${teamIndex + 1}, vote to ban one map within 30 seconds. ${threshold}/${teamSize} team members must vote for the same map${endsAt ? ` (timer ends <t:${endsAt}:R>)` : ''}.`;
  }

  private getCurrentPugMapBanTeam(match: PugMatch) {
    if (!match.mapBan) return undefined;
    if (this.getAvailablePugMapBanMaps(match).length <= 1) return undefined;
    return match.mapBan.teamOrder[match.mapBan.currentTurn];
  }

  private getAvailablePugMapBanMaps(match: PugMatch) {
    if (!match.mapBan) return [];
    const bannedMaps = new Set(match.mapBan.bans.map((ban) => ban.map));
    return match.mapBan.candidateMaps.filter((map) => !bannedMaps.has(map));
  }

  private async createPugTeamVoiceChannels(guild: Guild, match: PugMatch, teams: string[][], options: { reuseExisting?: boolean } = {}) {
    const channels = await Promise.all(
      teams.map(async (_, index) => {
        const existingChannelId = options.reuseExisting ? match.teamVoiceChannelIds[index] : undefined;
        const existingChannel = existingChannelId ? await guild.channels.fetch(existingChannelId).catch(() => null) : null;
        if (existingChannel?.type === ChannelType.GuildVoice) return existingChannel;
        return guild.channels.create({ name: `Team ${index + 1}`, type: ChannelType.GuildVoice, parent: match.categoryId, reason: 'PUG team voice channel created' });
      })
    );
    match.teamVoiceChannelIds = channels.map((channel) => channel.id);

    await Promise.all(teams.flatMap((team, index) =>
      team.map(async (userId) => {
        const { member, channelId } = await this.fetchPugMemberVoiceState(guild, userId);
        if (member && channelId && channelId !== channels[index].id) await member.voice.setChannel(channels[index], 'PUG teams assigned').catch(() => undefined);
      })
    ));
  }

  private async pickPugMap(currentMap?: string) {
    const previousPick = this.pugMapPickOperation;
    let releasePickLock!: () => void;
    this.pugMapPickOperation = new Promise((resolve) => {
      releasePickLock = resolve;
    });

    await previousPick;
    try {
      const settings = await this.store.getAdministratorSettings();
      const maps = uniqueMapPool(settings.pugs?.mapPool ?? []);
      if (!maps.length) return undefined;

      const recentMaps = await this.getRecentPugMaps(currentMap);
      const playedThisRotation = latestMapRotation(maps, recentMaps);
      const unplayedMaps = maps.filter((map) => !playedThisRotation.has(map));
      const previousMap = recentMaps.find((map) => maps.includes(map));
      const eligibleMaps = unplayedMaps.length
        ? unplayedMaps
        : maps.filter((map) => map !== previousMap);
      const pickableMaps = eligibleMaps.length ? eligibleMaps : maps;
      const map = pickableMaps[randomIndex(pickableMaps.length)];
      this.lastPickedPugMap = map;
      return map;
    } finally {
      releasePickLock();
    }
  }

  private async getRecentPugMaps(currentMap?: string) {
    const logs = await this.store.getPugMatchLogs();
    return [this.lastPickedPugMap, ...logs.map((log) => log.map), currentMap].filter((map): map is string => Boolean(map));
  }

  private async sendPugVotePrompt(text: import('discord.js').TextChannel, match: PugMatch, teamCount: number) {
    match.voteMode = teamCount === 2 ? 'winner' : 'placements';
    match.voteStartedAt = new Date().toISOString();
    const rows = buildPugVoteRows(match.id, teamCount, match.voteMode);
    const message = await text.send({ content: match.voteMode === 'winner' ? 'Vote for the winning team. A majority vote ends the match.' : 'Vote for the winner and second place. Separate majorities for winner and second place end the match.', embeds: [buildPugResultVoteEmbed(match, teamCount)], components: rows });
    match.voteMessageId = message.id;
    match.updatedAt = new Date().toISOString();
    this.startPugResultVoteReposter(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private async recordPugVote(interaction: import('discord.js').ButtonInteraction, matchId: string, teamIndex: number, secondPlace: boolean) {
    const match = this.pugMatches.get(matchId);
    if (!match) throw new Error('This PUG match is no longer active.');
    if (!match.playerIds.includes(interaction.user.id)) throw new Error('Only queued players can vote on this PUG match.');
    if (!Number.isInteger(teamIndex) || teamIndex < 0 || teamIndex >= getPugTeamCount(match.size)) throw new Error('Unknown team vote.');

    const previous = match.votes.get(interaction.user.id) ?? '';
    const parts = previous.split(',');
    parts[0] ??= '';
    parts[1] ??= '';
    let response = 'Vote recorded.';
    if (match.voteMode === 'winner') {
      if (previous === String(teamIndex)) {
        match.votes.delete(interaction.user.id);
        response = 'Vote canceled.';
      } else {
        match.votes.set(interaction.user.id, String(teamIndex));
      }
    } else {
      const partIndex = secondPlace ? 1 : 0;
      const otherIndex = secondPlace ? 0 : 1;
      if (parts[partIndex] === String(teamIndex)) {
        parts[partIndex] = '';
        response = 'Vote option canceled.';
      } else {
        parts[partIndex] = String(teamIndex);
        if (parts[otherIndex] === String(teamIndex)) parts[otherIndex] = '';
      }
      const nextVote = parts.join(',');
      if (nextVote === ',' || !nextVote) match.votes.delete(interaction.user.id);
      else match.votes.set(interaction.user.id, nextVote);
    }

    await this.respondToPugInteraction(interaction, response);
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
    await this.refreshPugResultVoteMessage(match);
    const winningVote = majorityVote(match);
    if (!winningVote) return;
    await this.endPugMatch(match, winningVote);
  }

  private async refreshPugResultVoteMessage(match: PugMatch) {
    if (!match.voteMessageId || !match.voteMode) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;
    const message = await text.messages.fetch(match.voteMessageId).catch(() => null);
    await message?.edit({ embeds: [buildPugResultVoteEmbed(match, getPugTeamCount(match.size))] }).catch((error) => console.warn('Unable to refresh PUG result vote message:', error));
  }

  private startPugModeVoteReposter(match: PugMatch) {
    this.stopPugModeVoteReposter(match);
    match.modeVoteRefreshTimer = setInterval(() => {
      this.repostPugModeVoteMessage(match).catch((error) => console.warn('Unable to repost PUG mode vote message:', error));
    }, PUG_VOTE_REPOST_MS);
  }

  private stopPugModeVoteReposter(match: PugMatch) {
    if (!match.modeVoteRefreshTimer) return;
    clearInterval(match.modeVoteRefreshTimer);
    match.modeVoteRefreshTimer = undefined;
  }

  private async repostPugModeVoteMessage(match: PugMatch) {
    if (match.selectedMode || !this.pugMatches.has(match.id)) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;
    const oldMessage = match.modeVoteMessageId ? await text.messages.fetch(match.modeVoteMessageId).catch(() => null) : null;
    if (oldMessage && !(await this.hasNewerNonBotMessage(text, oldMessage.id))) return;
    await oldMessage?.delete().catch(() => undefined);
    const modeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pug:mode:${match.id}:random`).setLabel('Random teams').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pug:mode:${match.id}:captains`).setLabel('Captains').setStyle(ButtonStyle.Primary)
    );
    const message = await text.send({ content: `${match.playerIds.map((id) => `<@${id}>`).join(' ')} vote on how teams should be created.`, embeds: [buildPugModeVoteEmbed(match)], components: [modeRow], allowedMentions: { users: match.playerIds } });
    match.modeVoteMessageId = message.id;
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private startPugResultVoteReposter(match: PugMatch, deadMatchDelay = PUG_DEAD_MATCH_MS) {
    this.stopPugResultVoteReposter(match);
    match.voteRefreshTimer = setInterval(() => {
      this.repostPugResultVoteMessage(match).catch((error) => console.warn('Unable to repost PUG result vote message:', error));
    }, PUG_VOTE_REPOST_MS);
    match.deadMatchTimer = setTimeout(() => {
      this.cancelDeadPugMatch(match).catch((error) => console.warn('Unable to cancel dead PUG match:', error));
    }, deadMatchDelay);
  }

  private stopPugResultVoteReposter(match: PugMatch) {
    if (match.voteRefreshTimer) clearInterval(match.voteRefreshTimer);
    if (match.deadMatchTimer) clearTimeout(match.deadMatchTimer);
    match.voteRefreshTimer = undefined;
    match.deadMatchTimer = undefined;
  }

  private stopPugVoteTimers(match: PugMatch) {
    this.stopPugModeVoteReposter(match);
    this.stopPugMapBanTimer(match);
    this.stopPugResultVoteReposter(match);
    this.clearPugMatchWatchdog(match);
  }

  private clearPugMatchWatchdog(match: PugMatch) {
    if (!match.matchLifetimeTimer) return;
    clearTimeout(match.matchLifetimeTimer);
    match.matchLifetimeTimer = undefined;
  }

  // Absolute safety net covering every phase of a match's life. Keyed off createdAt so it
  // survives restarts (re-armed on restore) and admin reset/force actions (which keep the
  // same match), and never fires for a match that has already been cleaned up.
  private armPugMatchWatchdog(match: PugMatch) {
    this.clearPugMatchWatchdog(match);
    const createdAt = Date.parse(match.createdAt);
    const elapsed = Number.isFinite(createdAt) ? Date.now() - createdAt : 0;
    const delay = Math.max(PUG_VOTE_REPOST_MS, PUG_MATCH_MAX_LIFETIME_MS - elapsed);
    match.matchLifetimeTimer = setTimeout(() => {
      this.cancelStalledPugMatch(match, 'Canceled automatically after exceeding the maximum PUG match lifetime')
        .catch((error) => console.warn(`Unable to clean up stalled PUG match ${match.id}:`, error));
    }, delay);
  }

  private async cancelStalledPugMatch(match: PugMatch, reason: string) {
    if (!this.pugMatches.has(match.id)) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (text?.type === ChannelType.GuildText) {
      await text.send('This PUG match stalled and is being cleaned up automatically. No ELO changes or penalties were applied.').catch(() => undefined);
    }
    this.stopPugVoteTimers(match);
    const endedAt = new Date().toISOString();
    match.updatedAt = endedAt;
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match, { status: 'deleted', result: reason, endedAt }));
    this.pugMatches.delete(match.id);
    await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after stalled match cleanup:', error));
    await this.cleanupPugMatchChannels(match, reason);
  }

  private async repostPugResultVoteMessage(match: PugMatch) {
    if (!match.voteMode || !this.pugMatches.has(match.id)) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) return;
    const oldMessage = match.voteMessageId ? await text.messages.fetch(match.voteMessageId).catch(() => null) : null;
    if (oldMessage && !(await this.hasNewerNonBotMessage(text, oldMessage.id))) return;
    await oldMessage?.delete().catch(() => undefined);
    const message = await text.send({ content: match.voteMode === 'winner' ? 'Vote for the winning team. A majority vote ends the match.' : 'Vote for the winner and second place. Separate majorities for winner and second place end the match.', embeds: [buildPugResultVoteEmbed(match, getPugTeamCount(match.size))], components: buildPugVoteRows(match.id, getPugTeamCount(match.size), match.voteMode) });
    match.voteMessageId = message.id;
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }


  private async hasNewerNonBotMessage(text: import('discord.js').TextChannel, messageId: string) {
    const botUserId = this.client.user?.id;
    const newerMessages = await text.messages.fetch({ after: messageId, limit: 100 }).catch((error) => {
      console.warn('Unable to check for newer PUG vote messages:', error);
      return null;
    });
    if (!newerMessages) return false;
    return newerMessages.some((message) => message.author.id !== botUserId);
  }

  private async cancelDeadPugMatch(match: PugMatch) {
    if (!this.pugMatches.has(match.id)) return;
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (text?.type === ChannelType.GuildText) {
      await text.send('This PUG match has been open for more than 60 minutes without a completed vote. Canceling it as dead with no ELO changes or penalties.').catch(() => undefined);
    }
    this.stopPugVoteTimers(match);
    const endedAt = new Date().toISOString();
    match.updatedAt = endedAt;
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match, { status: 'deleted', result: 'Canceled as dead match with no ELO changes', endedAt }));
    this.pugMatches.delete(match.id);
    await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after dead match cancellation:', error));
    await this.cleanupPugMatchChannels(match, 'PUG match canceled after 60 minutes without a result vote');
  }

  private async endPugMatch(match: PugMatch, result: string) {
    const existing = this.pugMatchEndLocks.get(match.id);
    if (existing) {
      await existing;
      return;
    }

    const operation = this.finishPugMatch(match, result).finally(() => {
      this.pugMatchEndLocks.delete(match.id);
    });
    this.pugMatchEndLocks.set(match.id, operation);
    await operation;
  }

  private async finishPugMatch(match: PugMatch, result: string) {
    if (!this.pugMatches.has(match.id)) return;
    this.stopPugVoteTimers(match);

    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    const eloResult = await this.applyPugEloResult(match, result);
    match.eloChanges = eloResult.changes;
    match.teamEloTotals = eloResult.teamTotals;
    if (text?.type === ChannelType.GuildText) {
      await this.refreshPugResultVoteMessage(match);
      await text.send(`PUG match ended. Result: ${result}. ${formatPugEloSummary(eloResult.changes)} Cleaning up channels now.`).catch(() => undefined);
    }
    const endedAt = new Date().toISOString();
    match.updatedAt = endedAt;
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match, { status: 'completed', result, endedAt, eloChanges: match.eloChanges, teamEloTotals: match.teamEloTotals }));
    this.pugMatches.delete(match.id);
    await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after match end:', error));

    await this.sendPugEloResultDms(guild, match, result, eloResult);
    await this.movePugVoiceChannelMembersToLobby(guild, match, 'PUG match ended').catch((error) => console.warn('Unable to move PUG players back to lobby after match end:', error));
    await this.deletePugMatchChannels(guild, match, 'PUG match ended');
  }


  private async applyPugEloResult(match: PugMatch, result: string): Promise<PugEloResult> {
    if (match.eloChanges) {
      return { changes: match.eloChanges, teamTotals: match.teamEloTotals ?? [], rankTransitions: await this.buildPugRankTransitions(match.eloChanges) };
    }
    if (!match.teams?.length) throw new Error('PUG teams were not available for ELO calculation.');
    const [settings, allRatings] = await Promise.all([this.store.getPugEloSettings(), this.store.getPugEloRatings()]);
    const ratings = new Map(allRatings.map((rating) => [rating.userId, rating]));
    for (const userId of match.playerIds) {
      if (!ratings.has(userId)) ratings.set(userId, { userId, username: match.playerUsernames.get(userId), rating: settings.startingRating, updatedAt: new Date().toISOString() });
    }

    const placements = parsePugResultPlacements(result, match.teams.length);
    const teamTotals = match.teams.map((team) => team.reduce((sum, userId) => sum + (ratings.get(userId)?.rating ?? settings.startingRating), 0));
    const changes = calculatePugEloChanges(match.teams, placements, ratings, match.playerUsernames, settings, match.size);
    const rankTransitions = await this.buildPugRankTransitions(changes, [...ratings.values()]);
    await this.store.applyPugEloChanges(changes);
    await this.syncPugRankRolesForUsers(match.playerIds).catch((error) => console.warn('Unable to sync PUG rank roles after ELO changes:', error));
    return { changes, teamTotals, rankTransitions };
  }

  private async buildPugRankTransitions(changes: PugEloChange[], baseRatings?: PugEloRating[]) {
    const [ratings, rankSettings] = await Promise.all([baseRatings ? Promise.resolve(baseRatings) : this.store.getPugEloRatings(), this.store.getPugRankSettings()]);
    const beforeRatings = new Map(ratings.map((rating) => [rating.userId, { ...rating }]));
    const afterRatings = new Map(ratings.map((rating) => [rating.userId, { ...rating }]));
    for (const change of changes) {
      const username = change.username ?? beforeRatings.get(change.userId)?.username ?? afterRatings.get(change.userId)?.username;
      beforeRatings.set(change.userId, { ...beforeRatings.get(change.userId), userId: change.userId, username, rating: change.before, updatedAt: beforeRatings.get(change.userId)?.updatedAt ?? new Date().toISOString() });
      afterRatings.set(change.userId, { ...afterRatings.get(change.userId), userId: change.userId, username, rating: change.after, updatedAt: afterRatings.get(change.userId)?.updatedAt ?? new Date().toISOString() });
    }

    const beforeTopMasterUserIds = getTopMasterUserIds(sortPugRatingsForRankResolution([...beforeRatings.values()]), rankSettings.masterEnabled ? rankSettings.masterPlayerCount : 0);
    const afterTopMasterUserIds = getTopMasterUserIds(sortPugRatingsForRankResolution([...afterRatings.values()]), rankSettings.masterEnabled ? rankSettings.masterPlayerCount : 0);
    const transitions = new Map<string, PugRankTransition>();
    for (const change of changes) {
      transitions.set(change.userId, {
        before: resolvePugRank(beforeRatings.get(change.userId)!, rankSettings, beforeTopMasterUserIds),
        after: resolvePugRank(afterRatings.get(change.userId)!, rankSettings, afterTopMasterUserIds)
      });
    }
    return transitions;
  }

  private async sendPugEloResultDms(guild: Guild, match: PugMatch, result: string, eloResult: PugEloResult) {
    await Promise.all(eloResult.changes.map(async (change) => {
      const member = guild.members.cache.get(change.userId) ?? await guild.members.fetch(change.userId).catch(() => null);
      if (!member) return;
      const rankTransition = eloResult.rankTransitions.get(change.userId);
      const content = [
        `Your PUG match in **${guild.name}** has ended.`,
        `Result: ${result}${match.map ? ` on ${match.map}` : ''}.`,
        `You ${change.delta >= 0 ? 'gained' : 'lost'} **${formatElo(Math.abs(change.delta))} ELO** (${formatElo(change.before)} → ${formatElo(change.after)}).`,
        formatPugRankTransition(rankTransition)
      ].filter(Boolean).join('\n');
      await member.send({ content }).catch((error) => console.warn(`Unable to DM PUG ELO result to ${change.userId}:`, error));
    }));
  }

  async getPugAdminState() {
    const logs = await this.store.getPugMatchLogs();
    const activeIds = new Set(this.pugMatches.keys());
    return {
      activeMatches: [...this.pugMatches.values()].map((match) => this.toPugMatchLog(match)),
      history: logs.map((log) => activeIds.has(log.id) ? { ...log, status: 'ongoing' as const } : log)
    };
  }

  async deletePugMatch(matchId: string) {
    const match = this.pugMatches.get(matchId);
    if (match) {
      const reason = 'PUG match deleted by administrator';
      this.stopPugVoteTimers(match);
      const guild = await this.getGuild();
      await this.movePugVoiceChannelMembersToLobby(guild, match, reason).catch((error) => console.warn('Unable to move PUG players back to lobby before match deletion:', error));
      const endedAt = new Date().toISOString();
      match.updatedAt = endedAt;
      await this.store.upsertPugMatchLog(this.toPugMatchLog(match, { status: 'deleted', result: 'Deleted by administrator', endedAt }));
      this.pugMatches.delete(matchId);
      await this.updatePugLobbyChannelName(guild).catch((error) => console.warn('Unable to update PUG lobby in-match count after match deletion:', error));
      await this.deletePugMatchChannels(guild, match, reason);
      return;
    }
    await this.store.removePugMatchLog(matchId);
  }

  async rollbackPugMatch(matchId: string) {
    if (this.pugMatches.has(matchId)) throw new Error('Only completed PUG matches can be rolled back.');
    await this.store.rollbackPugMatch(matchId);
  }

  async resetPugMatch(matchId: string) {
    const match = this.pugMatches.get(matchId);
    if (!match) throw new Error('PUG match is not currently active.');
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) throw new Error('PUG match text channel is not available.');

    this.stopPugVoteTimers(match);
    this.armPugMatchWatchdog(match);
    await this.deletePugTeamVoiceChannels(guild, match, 'PUG match reset by administrator');
    match.modeVotes.clear();
    match.selectedMode = undefined;
    match.captainDraft = undefined;
    match.teams = undefined;
    match.map = undefined;
    match.mapBan = undefined;
    match.voteMode = undefined;
    match.voteMessageId = undefined;
    match.voteStartedAt = undefined;
    match.eloChanges = undefined;
    match.teamEloTotals = undefined;
    match.votes.clear();
    match.updatedAt = new Date().toISOString();

    const modeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pug:mode:${matchId}:random`).setLabel('Random teams').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pug:mode:${matchId}:captains`).setLabel('Captains').setStyle(ButtonStyle.Primary)
    );
    const message = await text.send({ content: 'This PUG match was reset by an administrator. Vote again on how teams should be created.', embeds: [buildPugModeVoteEmbed(match)], components: [modeRow], allowedMentions: { users: match.playerIds } });
    match.modeVoteMessageId = message.id;
    this.startPugModeVoteReposter(match);
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  async forcePugTeams(matchId: string, teams: string[][]) {
    const match = this.pugMatches.get(matchId);
    if (!match) throw new Error('PUG match is not currently active.');
    this.assertPugTeams(match, teams);
    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) throw new Error('PUG match text channel is not available.');

    this.stopPugVoteTimers(match);
    this.armPugMatchWatchdog(match);
    match.selectedMode = 'random';
    match.captainDraft = undefined;
    match.votes.clear();
    await this.finalizePugTeams(guild, text, match, teams, 'An administrator changed the PUG teams.', { reuseTeamVoiceChannels: true, preserveMap: true });
  }

  async forcePugCaptains(matchId: string, captainIds: string[]) {
    const match = this.pugMatches.get(matchId);
    if (!match) throw new Error('PUG match is not currently active.');
    const teamCount = getPugTeamCount(match.size);
    const uniqueCaptainIds = [...new Set(captainIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueCaptainIds.length !== teamCount) throw new Error(`Select exactly ${teamCount} captains for this PUG size.`);
    const playerSet = new Set(match.playerIds);
    if (uniqueCaptainIds.some((id) => !playerSet.has(id))) throw new Error('Captains must be players in the selected PUG match.');

    const guild = await this.getGuild();
    const text = await guild.channels.fetch(match.textChannelId).catch(() => null);
    if (!text || text.type !== ChannelType.GuildText) throw new Error('PUG match text channel is not available.');

    this.stopPugVoteTimers(match);
    this.armPugMatchWatchdog(match);
    await this.deletePugTeamVoiceChannels(guild, match, 'PUG captains changed by administrator');
    match.selectedMode = 'captains';
    match.teams = undefined;
    match.map = undefined;
    match.mapBan = undefined;
    match.voteMode = undefined;
    match.voteMessageId = undefined;
    match.voteStartedAt = undefined;
    match.eloChanges = undefined;
    match.teamEloTotals = undefined;
    match.votes.clear();
    const captainSet = new Set(uniqueCaptainIds);
    match.captainDraft = {
      captainIds: uniqueCaptainIds,
      teams: uniqueCaptainIds.map((captainId) => [captainId]),
      availablePlayerIds: match.playerIds.filter((playerId) => !captainSet.has(playerId)),
      currentCaptainIndex: 0,
      picksThisTurn: 0
    };
    const message = await text.send({
      content: `${uniqueCaptainIds.map((id) => `<@${id}>`).join(' ')} An administrator changed the captains. Captains will now draft players.`,
      embeds: [buildPugCaptainDraftEmbed(match)],
      components: buildPugCaptainDraftRows(match),
      allowedMentions: { users: uniqueCaptainIds }
    });
    match.captainDraft.messageId = message.id;
    match.updatedAt = new Date().toISOString();
    await this.store.upsertPugMatchLog(this.toPugMatchLog(match));
  }

  private toPugMatchLog(match: PugMatch, overrides: Partial<PugMatchLog> = {}): PugMatchLog {
    const draft = match.captainDraft;
    const teams = match.teams ?? draft?.teams ?? [];
    const captainIds = draft?.captainIds ?? (match.selectedMode === 'captains' ? teams.map((team) => team[0]).filter(Boolean) : []);
    return {
      id: match.id,
      size: match.size,
      playerIds: [...match.playerIds],
      playerUsernames: Object.fromEntries(match.playerUsernames),
      categoryId: match.categoryId,
      queueVoiceChannelId: match.queueVoiceChannelId,
      textChannelId: match.textChannelId,
      teamVoiceChannelIds: [...match.teamVoiceChannelIds],
      playerRankLabels: Object.fromEntries(match.playerRankLabels),
      playerRankRoleIds: Object.fromEntries(match.playerRankRoleIds),
      modeVotes: Object.fromEntries(match.modeVotes),
      modeVoteMessageId: match.modeVoteMessageId,
      captainDraft: draft ? { ...draft, captainIds: [...draft.captainIds], teams: draft.teams.map((team) => [...team]), availablePlayerIds: [...draft.availablePlayerIds] } : undefined,
      voteMessageId: match.voteMessageId,
      voteStartedAt: match.voteStartedAt,
      teams: teams.map((team) => [...team]),
      captainIds,
      mode: match.selectedMode,
      map: match.map,
      mapBan: match.mapBan ? { candidateMaps: [...match.mapBan.candidateMaps], teamOrder: [...match.mapBan.teamOrder], currentTurn: match.mapBan.currentTurn, bans: match.mapBan.bans.map((ban) => ({ ...ban })), votes: { ...(match.mapBan.votes ?? {}) }, messageId: match.mapBan.messageId, endsAt: match.mapBan.endsAt } : undefined,
      voteMode: match.voteMode,
      votes: Object.fromEntries(match.votes),
      status: 'ongoing',
      createdAt: match.createdAt,
      updatedAt: match.updatedAt,
      ...overrides
    };
  }

  private async cleanupPugMatchChannels(match: PugMatch, reason: string) {
    const guild = await this.getGuild();
    await this.movePugVoiceChannelMembersToLobby(guild, match, reason);
    await this.deletePugMatchChannels(guild, match, reason);
  }

  private async deletePugMatchChannels(guild: Guild, match: PugMatch, reason: string) {
    const channelIds = new Set([...match.teamVoiceChannelIds, match.queueVoiceChannelId, match.textChannelId]);
    for (const channelId of await this.getPugMatchChildChannelIds(guild, match)) {
      channelIds.add(channelId);
    }

    for (const channelId of channelIds) {
      if (channelId === match.categoryId) continue;
      await guild.channels.delete(channelId, reason).catch((error) => console.warn(`Unable to delete PUG match channel ${channelId}:`, error));
    }
    await guild.channels.delete(match.categoryId, reason).catch((error) => console.warn(`Unable to delete PUG match category ${match.categoryId}:`, error));
    match.teamVoiceChannelIds = [];
  }

  private async getPugMatchChildChannelIds(guild: Guild, match: PugMatch) {
    const channels = await guild.channels.fetch().catch((error) => {
      console.warn(`Unable to fetch PUG match category children for ${match.id}:`, error);
      return null;
    });
    if (!channels) return [];
    return Array.from(channels.values()).flatMap((channel) => channel?.parentId === match.categoryId ? [channel.id] : []);
  }

  private async movePugVoiceChannelMembersToLobby(guild: Guild, match: PugMatch, reason: string) {
    const previousReturn = this.pugLobbyReturnOperation;
    let releaseReturnLock!: () => void;
    this.pugLobbyReturnOperation = new Promise((resolve) => {
      releaseReturnLock = resolve;
    });

    await previousReturn;
    try {
      const lobby = await this.selectPugReturnLobby(guild);
      const voiceChannelIds = new Set([match.queueVoiceChannelId, ...match.teamVoiceChannelIds, ...await this.getPugMatchChildChannelIds(guild, match)]);
      await Promise.all([...voiceChannelIds].map(async (channelId) => {
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel || channel.type !== ChannelType.GuildVoice) return;
        await Promise.all(channel.members.filter((member) => member.voice.channelId !== lobby.id).map((member) => member.voice.setChannel(lobby, reason).catch(() => undefined)));
      }));
    } finally {
      releaseReturnLock();
    }
  }

  private async deletePugTeamVoiceChannels(guild: Guild, match: PugMatch, reason: string) {
    await Promise.all(match.teamVoiceChannelIds.map((channelId) => guild.channels.delete(channelId, reason).catch(() => undefined)));
    match.teamVoiceChannelIds = [];
  }

  private assertPugTeams(match: PugMatch, teams: string[][]) {
    const teamCount = getPugTeamCount(match.size);
    if (teams.length !== teamCount) throw new Error(`Provide exactly ${teamCount} teams for this PUG size.`);
    const playerSet = new Set(match.playerIds);
    const seen = new Set<string>();
    for (const team of teams) {
      if (!team.length) throw new Error('Each PUG team must include at least one player.');
      for (const playerId of team) {
        if (!playerSet.has(playerId)) throw new Error(`Player ${playerId} is not in this PUG match.`);
        if (seen.has(playerId)) throw new Error(`Player ${playerId} appears more than once.`);
        seen.add(playerId);
      }
    }
    if (seen.size !== match.playerIds.length) throw new Error('Forced teams must include every player in the PUG match exactly once.');
  }

  private async selectPugReturnLobby(guild: Guild) {
    return this.ensurePugLobbyChannel(guild);
  }

  private async ensurePugLobbyChannel(guild: Guild) {
    if (this.pugLobbyEnsureOperation) return this.pugLobbyEnsureOperation;
    this.pugLobbyEnsureOperation = this.ensurePugLobbyChannelUnlocked(guild).finally(() => {
      this.pugLobbyEnsureOperation = undefined;
    });
    return this.pugLobbyEnsureOperation;
  }

  private async ensurePugLobbyChannelUnlocked(guild: Guild) {
    const channels = await guild.channels.fetch();
    const existingVoiceChannels = channels.filter((channel): channel is VoiceChannel => channel?.type === ChannelType.GuildVoice);
    const existingLobby = existingVoiceChannels.find((channel) => pugLobbyChannelNamePattern.test(channel.name));
    if (existingLobby) return this.renamePugLobbyChannel(existingLobby, 'Persistent PUG lobby in-match count updated');

    const splitLobby = existingVoiceChannels.find((channel) => channel.name === 'PUG Lobby 1') ?? existingVoiceChannels.find((channel) => channel.name === 'PUG Lobby 2');
    if (splitLobby) return this.renamePugLobbyChannel(splitLobby, 'Persistent PUG lobby reverted to a single voice channel');

    return guild.channels.create({ name: this.formatPugLobbyChannelName(), type: ChannelType.GuildVoice, reason: 'Persistent PUG lobby channel created by queue system' });
  }

  private async updatePugLobbyChannelName(guild: Guild) {
    const lobby = await this.ensurePugLobbyChannel(guild);
    await this.renamePugLobbyChannel(lobby, 'PUG lobby in-match count updated');
  }

  private async renamePugLobbyChannel(channel: VoiceChannel, reason: string) {
    const name = this.formatPugLobbyChannelName();
    if (channel.name === name) return channel;
    return channel.setName(name, reason).catch(() => channel);
  }

  private formatPugLobbyChannelName() {
    return `${pugLobbyChannelBaseName} - ${this.countPugPlayersInActiveMatches()} in-match`;
  }

  private countPugPlayersInActiveMatches() {
    return [...this.pugMatches.values()].reduce((total, match) => total + match.playerIds.length, 0);
  }

  async ensureTeamRolesDisplayed() {
    const guild = await this.getGuild();
    const teams = await this.store.getTeams();
    const organizationRoleIds = await this.ensureOrganizationalRoles(guild);
    const rankRoleIds = await this.ensurePugRankRoles(guild);
    await this.ensurePugRankRolePlacement(guild, [...rankRoleIds.values()], teams.map((team) => team.roleId)).catch((error) => {
      console.warn('Unable to place PUG rank roles above team roles:', error);
    });
    for (const team of teams) {
      await this.ensureTeamRolePlacement(guild, team.roleId, organizationRoleIds, [...rankRoleIds.values()]).catch((error) => {
        console.warn(`Unable to place team role ${team.roleId} above organization roles:`, error);
      });
    }
  }

  async searchInvitableMembers(currentUserId: string, rawQuery: string) {
    const query = rawQuery.trim();
    if (query.length < 2) return [];

    const guild = await this.getGuild();
    const members = await guild.members.search({ query, limit: 25 });
    const unavailableUserIds = await this.store.getTeamMemberUserIds();
    return members
      .filter((member) => !member.user.bot && member.id !== currentUserId && !unavailableUserIds.has(member.id))
      .map((member) => ({
        id: member.id,
        displayName: member.displayName,
        username: member.user.username,
        tag: member.user.tag,
        avatarUrl: member.displayAvatarURL({ size: 64 })
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  async getTeamMemberDetails(teamId: string) {
    const guild = await this.getGuild();
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');

    const members = await this.store.getTeamMembers(teamId);
    return Promise.all(
      members.map(async (membership) => {
        const member = await guild.members.fetch(membership.userId).catch(() => null);
        return {
          ...membership,
          displayName: member?.displayName ?? membership.userId,
          username: member?.user.username ?? membership.userId,
          avatarUrl: member?.displayAvatarURL({ size: 64 }) ?? '',
          isOwner: membership.userId === team.ownerId
        };
      })
    );
  }

  async getTeamInviteDetails(teamId: string) {
    const guild = await this.getGuild();
    const invites = await this.store.getTeamInvites(teamId);
    return Promise.all(
      invites.map(async (invite) => {
        const member = await guild.members.fetch(invite.inviteeId).catch(() => null);
        return {
          ...invite,
          displayName: member?.displayName ?? invite.inviteeId,
          username: member?.user.username ?? invite.inviteeId,
          avatarUrl: member?.displayAvatarURL({ size: 64 }) ?? ''
        };
      })
    );
  }

  async createTeam(ownerId: string, rawTeamName: string, inviteeIds: string[]) {
    const activeCreation = this.teamCreationLocks.get(ownerId);
    if (activeCreation) {
      await activeCreation.catch(() => undefined);
      if (await this.store.getTeamForUser(ownerId)) {
        throw new Error('You are already in a team. Leave or delete your current team before creating another one.');
      }
    }

    const creation = this.createTeamUnlocked(ownerId, rawTeamName, inviteeIds);
    this.teamCreationLocks.set(ownerId, creation);
    try {
      return await creation;
    } finally {
      if (this.teamCreationLocks.get(ownerId) === creation) {
        this.teamCreationLocks.delete(ownerId);
      }
    }
  }

  private async createTeamUnlocked(ownerId: string, rawTeamName: string, inviteeIds: string[]) {
    if (await this.store.getTeamForUser(ownerId)) {
      throw new Error('You are already in a team. Leave or delete your current team before creating another one.');
    }

    const guild = await this.getGuild();
    const owner = await guild.members.fetch(ownerId);
    const teamName = normalizeTeamName(rawTeamName);
    const safeChannelName = toChannelName(teamName);

    await assertBotPermissions(guild);
    const organizationRoleIds = await this.ensureOrganizationalRoles(guild);

    const role = await guild.roles.create({
      name: teamName,
      color: 'Random',
      hoist: true,
      permissions: [],
      reason: `Team role created by ${owner.user.tag}`
    });

    const category = await guild.channels.create({
      name: teamName,
      type: ChannelType.GuildCategory,
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          type: OverwriteType.Role,
          deny: [PermissionsBitField.Flags.ViewChannel]
        },
        {
          id: role.id,
          type: OverwriteType.Role,
          allow: [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.SendMessages,
            PermissionsBitField.Flags.ReadMessageHistory,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak
          ]
        }
      ],
      reason: `Team category created by ${owner.user.tag}`
    });

    const textChannel = await guild.channels.create({
      name: safeChannelName,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: `Private text channel for ${teamName}`,
      reason: `Team text channel created by ${owner.user.tag}`
    });

    const voiceChannel = await guild.channels.create({
      name: `${teamName} Voice`,
      type: ChannelType.GuildVoice,
      parent: category.id,
      reason: `Team voice channel created by ${owner.user.tag}`
    });

    const team: Team = {
      id: randomUUID(),
      name: teamName,
      ownerId,
      guildId: guild.id,
      roleId: role.id,
      roleColor: role.hexColor,
      categoryId: category.id,
      textChannelId: textChannel.id,
      voiceChannelId: voiceChannel.id,
      createdAt: new Date().toISOString()
    };
    try {
      const rankRoles = [...(await this.ensurePugRankRoles(guild)).values()];
      await this.ensurePugRankRolePlacement(guild, rankRoles, [role.id]).catch((error) => {
        console.warn('Unable to place PUG rank roles above newly created team role:', error);
      });
      await this.ensureTeamRolePlacement(guild, role, organizationRoleIds, rankRoles).catch((error) => {
        console.warn(`Unable to place newly created team role ${role.id} above organization roles:`, error);
      });
      await owner.roles.add(role, 'Team owner role assignment');
      await this.applyOrganizationalRole(owner, 'captain');
      await this.store.addTeam(team, 'captain');
    } catch (error) {
      await guild.channels.delete(textChannel.id, 'Team creation rolled back').catch(() => undefined);
      await guild.channels.delete(voiceChannel.id, 'Team creation rolled back').catch(() => undefined);
      await guild.channels.delete(category.id, 'Team creation rolled back').catch(() => undefined);
      await guild.roles.delete(role.id, 'Team creation rolled back').catch(() => undefined);
      await owner.roles.remove(role.id, 'Team creation rolled back').catch(() => undefined);
      await this.removeOrganizationalRoles(owner).catch(() => undefined);
      throw error;
    }

    const invites = await this.createAndSendInvites(guild, owner, team, inviteeIds);

    return { team, invites };
  }

  async inviteTeamMembers(teamId: string, inviterId: string, inviteeIds: string[], allowNonOwner = false) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');
    if (!allowNonOwner && team.ownerId !== inviterId) throw new Error('Only the team owner can invite new members.');

    const guild = await this.getGuild();
    const inviter = await guild.members.fetch(inviterId);
    return this.createAndSendInvites(guild, inviter, team, inviteeIds);
  }

  async setTeamMemberRole(teamId: string, userId: string, role: TeamMemberRole) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');

    const memberRecord = await this.store.getTeamMember(teamId, userId);
    if (!memberRecord) throw new Error('Team member not found.');

    const guild = await this.getGuild();
    const member = await guild.members.fetch(userId);
    await this.applyOrganizationalRole(member, role);
    await this.store.setTeamMemberRole(teamId, userId, role);
  }

  async transferTeamOwnership(teamId: string, newOwnerId: string) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');
    if (team.ownerId === newOwnerId) throw new Error('That member is already the team captain.');

    const newOwnerRecord = await this.store.getTeamMember(teamId, newOwnerId);
    if (!newOwnerRecord) throw new Error('New captain must already be a team member.');

    const guild = await this.getGuild();
    const newOwner = await guild.members.fetch(newOwnerId);
    const previousOwner = await guild.members.fetch(team.ownerId).catch(() => null);

    await newOwner.roles.add(team.roleId, 'Team captain transfer');
    await this.applyOrganizationalRole(newOwner, 'captain');
    if (previousOwner) await this.applyOrganizationalRole(previousOwner, 'coach');
    await this.store.transferTeamOwnership(teamId, newOwnerId);
  }

  async kickTeamMember(teamId: string, userId: string, options: { notify?: boolean } = { notify: true }) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');
    if (team.ownerId === userId) throw new Error('Team owners cannot be kicked. Delete the team instead.');

    const guild = await this.getGuild();
    const member = await guild.members.fetch(userId).catch(() => null);
    if (member) {
      await member.roles.remove(team.roleId, 'Removed from team');
      await this.removeOrganizationalRoles(member);
    }
    await this.store.removeTeamMember(teamId, userId);

    if (options.notify ?? true) {
      await this.sendTeamKickDm(userId, team);
    }
  }

  async leaveTeam(userId: string) {
    const team = await this.store.getTeamForUser(userId);
    if (!team) throw new Error('You are not currently in a team.');
    await this.kickTeamMember(team.id, userId, { notify: false });
  }

  async setTeamRoleColor(teamId: string, rawColor: string) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');

    const color = normalizeHexColor(rawColor);
    const guild = await this.getGuild();
    const role = await guild.roles.fetch(team.roleId);
    if (!role) throw new Error('Team role no longer exists in Discord.');

    await role.setColor(color, 'Team role color changed from 7th Circle Team Hub');
    await this.store.updateTeamRoleColor(teamId, color);
  }

  async renameTeam(teamId: string, rawTeamName: string) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');

    const teamName = normalizeTeamName(rawTeamName);
    const safeChannelName = toChannelName(teamName);
    const guild = await this.getGuild();
    await assertBotPermissions(guild);

    const role = await guild.roles.fetch(team.roleId);
    if (!role) throw new Error('Team role no longer exists in Discord.');

    await role.setName(teamName, 'Team renamed from 7th Circle Team Hub');
    await renameGuildChannel(guild, team.categoryId, teamName, 'Team category renamed from 7th Circle Team Hub');
    await renameGuildChannel(guild, team.textChannelId, safeChannelName, 'Team text channel renamed from 7th Circle Team Hub');
    await renameGuildChannel(guild, team.voiceChannelId, `${teamName} Voice`, 'Team voice channel renamed from 7th Circle Team Hub');
    await this.store.updateTeamName(teamId, teamName);
  }

  async deleteTeam(teamId: string) {
    const team = await this.store.getTeam(teamId);
    if (!team) throw new Error('Team not found.');

    const guild = await this.getGuild();
    const members = await this.store.getTeamMembers(teamId);

    await Promise.all(
      members.map(async (membership) => {
        const member = await guild.members.fetch(membership.userId).catch(() => null);
        if (!member) return;
        await member.roles.remove(team.roleId, 'Team deleted').catch(() => undefined);
        await this.removeOrganizationalRoles(member);
      })
    );

    await guild.channels.delete(team.textChannelId, 'Team deleted').catch(() => undefined);
    await guild.channels.delete(team.voiceChannelId, 'Team deleted').catch(() => undefined);
    await guild.channels.delete(team.categoryId, 'Team deleted').catch(() => undefined);
    await guild.roles.delete(team.roleId, 'Team deleted').catch(() => undefined);
    await this.store.removeTeam(teamId);
  }

  private async sendTeamKickDm(userId: string, team: Team) {
    const guild = await this.getGuild();
    const member = await guild.members.fetch(userId).catch(() => null);
    const recipient = member?.user ?? (await this.client.users.fetch(userId).catch(() => null));
    if (!recipient) return;

    await recipient
      .send({
        content: `You have been kicked from "${team.name}" team.`,
        allowedMentions: { parse: [] }
      })
      .catch((error) => {
        console.warn(`Unable to send team kick DM to ${userId} for team ${team.id}:`, error);
      });
  }

  private async createAndSendInvites(guild: Guild, inviter: GuildMember, team: Team, inviteeIds: string[]) {
    const unavailableUserIds = await this.store.getTeamMemberUserIds();
    const now = new Date().toISOString();
    const inviteCandidates = await Promise.all(
      unique(inviteeIds)
        .filter((inviteeId) => inviteeId !== inviter.id && !unavailableUserIds.has(inviteeId))
        .map(async (inviteeId) => guild.members.fetch(inviteeId).catch(() => null))
    );

    const invites: TeamInvite[] = inviteCandidates
      .filter((member): member is GuildMember => Boolean(member && !member.user.bot))
      .map((member) => ({
        id: randomUUID(),
        teamId: team.id,
        inviterId: inviter.id,
        inviteeId: member.id,
        status: 'pending',
        createdAt: now
      }));

    const addedInvites = await this.store.addInvites(invites);
    await Promise.all(addedInvites.map((invite) => this.sendInviteDm(guild, inviter, team, invite)));
    return addedInvites;
  }

  private async ensurePugRankRoles(guild: Guild) {
    const settings = await this.store.getPugRankSettings();
    const definitions = pugRankRoleDefinitions(settings);
    const existingRoles = await guild.roles.fetch();
    const rankRoles = new Map<string, Role>();

    for (const definition of definitions) {
      const name = pugRankRoleName(definition.rank);
      const existingRole = existingRoles.find((role) => role.name === name);
      const color = pugRankRoleColor(definition.rank);
      if (existingRole) {
        if (!existingRole.managed) {
          const needsStyleUpdate = existingRole.hexColor.toLowerCase() !== String(color).toLowerCase() || existingRole.hoist || existingRole.icon !== (definition.rank.iconDataUrl ? existingRole.icon : null);
          if (needsStyleUpdate || definition.rank.iconDataUrl) {
            await existingRole.edit({ colors: { primaryColor: color }, hoist: false, icon: definition.rank.iconDataUrl ?? null, reason: 'PUG rank role style synchronized by 7th Circle Team Hub' }).catch((error) => {
              console.warn(`Unable to update PUG rank role ${existingRole.id}:`, error);
            });
          }
        }
        rankRoles.set(definition.rank.id, existingRole);
        continue;
      }

      const createdRole = await guild.roles.create({
        name,
        colors: { primaryColor: color },
        hoist: false,
        icon: definition.rank.iconDataUrl,
        permissions: [],
        reason: 'PUG rank role created by 7th Circle Team Hub'
      }).catch(async (error) => {
        console.warn(`Unable to create PUG rank role with icon for ${definition.rank.id}; retrying without icon:`, error);
        return guild.roles.create({
          name,
          colors: { primaryColor: color },
          hoist: false,
          permissions: [],
          reason: 'PUG rank role created by 7th Circle Team Hub'
        });
      });
      rankRoles.set(definition.rank.id, createdRole);
    }

    return rankRoles;
  }

  private async ensurePugRankEmojis(guild: Guild) {
    const settings = await this.store.getPugRankSettings();
    const emojiByRankId = new Map<string, string>();
    const definitions = pugRankRoleDefinitions(settings).filter((definition) => definition.rank.iconDataUrl);
    if (!definitions.length) return emojiByRankId;

    const existingEmojis = await guild.emojis.fetch().catch((error) => {
      console.warn('Unable to fetch PUG rank emojis:', error);
      return null;
    });
    if (!existingEmojis) return emojiByRankId;

    for (const definition of definitions) {
      const iconDataUrl = definition.rank.iconDataUrl;
      if (!iconDataUrl) continue;
      const baseName = pugRankEmojiBaseName(definition.rank);
      const name = `${baseName}_${hashDataUrl(iconDataUrl).slice(0, 8)}`.slice(0, 32);
      const existing = existingEmojis.find((emoji) => emoji.name === name);
      if (existing) {
        emojiByRankId.set(definition.rank.id, existing.toString());
        continue;
      }

      const stale = existingEmojis.filter((emoji) => emoji.name?.startsWith(`${baseName}_`));
      const created = await guild.emojis.create({ attachment: iconDataUrl, name, reason: 'PUG rank emblem emoji synchronized by 7th Circle Team Hub' }).catch((error) => {
        console.warn(`Unable to create PUG rank emoji for ${definition.rank.id}:`, error);
        return null;
      });
      if (created) {
        emojiByRankId.set(definition.rank.id, created.toString());
        await Promise.all(stale.map((emoji) => emoji.delete('PUG rank emblem changed').catch(() => undefined)));
      } else {
        const fallback = stale.first();
        if (fallback) emojiByRankId.set(definition.rank.id, fallback.toString());
      }
    }

    return emojiByRankId;
  }

  private async ensurePugRankRolePlacement(guild: Guild, rankRoles: Role[], teamRoleIds: string[]) {
    if (!rankRoles.length) return;
    const roles = await guild.roles.fetch();
    const editableRankRoles = rankRoles.filter((role) => role.editable);
    if (!editableRankRoles.length) return;

    const me = await guild.members.fetchMe();
    const highestManageablePosition = me.roles.highest.position - 1;
    if (highestManageablePosition < 1) return;

    const belowRole = roles.get(pugRankRoleBelowRoleId);
    const aboveRole = roles.get(pugRankRoleAboveRoleId);
    const teamRoles = teamRoleIds.map((roleId) => roles.get(roleId)).filter((role): role is Role => Boolean(role));
    const highestTeamRolePosition = teamRoles.length ? Math.max(...teamRoles.map((role) => role.position)) : 0;
    const lowestDesiredPosition = Math.max(1, highestTeamRolePosition + 1, aboveRole ? aboveRole.position + 1 : 1);
    const highestDesiredPosition = Math.min(highestManageablePosition, belowRole ? belowRole.position - 1 : highestManageablePosition);
    const highestFittingStartPosition = Math.max(1, highestDesiredPosition - editableRankRoles.length + 1);
    const startPosition = Math.min(lowestDesiredPosition, highestFittingStartPosition);

    if (!belowRole) console.warn(`Unable to find configured PUG rank upper boundary role ${pugRankRoleBelowRoleId}; rank roles will be placed as high as the bot can manage.`);
    if (!aboveRole) console.warn(`Unable to find configured PUG rank lower boundary role ${pugRankRoleAboveRoleId}; rank roles will only use team role placement as their lower bound.`);
    if (lowestDesiredPosition > highestDesiredPosition) {
      console.warn('Configured PUG rank role boundaries do not leave enough manageable space; placing rank roles as close to the requested range as possible.');
    }

    await Promise.all(editableRankRoles.map((role) => role.hoist
      ? role.setHoist(false, 'PUG rank roles are not displayed separately by 7th Circle Team Hub')
      : Promise.resolve(role)));

    const rolePositions = editableRankRoles.map((role, index) => ({ role, position: startPosition + index }));
    if (rolePositions.some(({ role, position }) => role.position !== position)) {
      await guild.roles.setPositions(rolePositions);
    }
  }

  private async syncPugRankRolesForUsers(userIds: string[], pruneUnassignedMembers = false) {
    const guild = await this.getGuild();
    const rankRoles = await this.ensurePugRankRoles(guild);
    const [ratings, rankSettings] = await Promise.all([this.store.getPugEloRatings(), this.store.getPugRankSettings()]);
    const topMasterUserIds = getTopMasterUserIds(ratings, rankSettings.masterEnabled ? rankSettings.masterPlayerCount : 0);
    const ratingsByUserId = new Map(ratings.map((rating) => [rating.userId, rating]));
    const assignments = new Map<string, string>();
    for (const userId of new Set(userIds)) {
      const rating = ratingsByUserId.get(userId);
      if (!rating) continue;
      const rank = resolvePugRank(rating, rankSettings, topMasterUserIds);
      const role = rankRoles.get(rank.id);
      if (role) assignments.set(userId, role.id);
    }
    await this.applyPugRankRoles(guild, assignments, [...rankRoles.values()].map((role) => role.id), pruneUnassignedMembers);
  }

  private async syncPugRankRolesForRatedMembers(guild: Guild) {
    const ratings = await this.store.getPugEloRatings();
    await this.syncPugRankRolesForUsers(ratings.map((rating) => rating.userId), true);
  }

  private async applyPugRankRoles(guild: Guild, assignments: Map<string, string>, knownRankRoleIds?: string[], pruneUnassignedMembers = false) {
    const rankRoleIds = knownRankRoleIds ?? [...(await this.ensurePugRankRoles(guild)).values()].map((role) => role.id);
    const membersByUserId = new Map<string, GuildMember>();
    if (pruneUnassignedMembers) {
      const members = await guild.members.fetch().catch((error) => {
        console.warn('Unable to fetch guild members while pruning PUG rank roles:', error);
        return null;
      });
      members?.forEach((member) => {
        if (assignments.has(member.id) || rankRoleIds.some((roleId) => member.roles.cache.has(roleId))) {
          membersByUserId.set(member.id, member);
        }
      });
    }

    const targetUserIds = new Set(pruneUnassignedMembers ? [...membersByUserId.keys(), ...assignments.keys()] : assignments.keys());
    await Promise.all([...targetUserIds].map(async (userId) => {
      const selectedRoleId = assignments.get(userId);
      const member = membersByUserId.get(userId) ?? guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
      if (!member) return;
      const staleRoleIds = rankRoleIds.filter((roleId) => roleId !== selectedRoleId && member.roles.cache.has(roleId));
      if (staleRoleIds.length) await member.roles.remove(staleRoleIds, 'PUG rank role changed').catch((error) => console.warn(`Unable to remove stale PUG rank roles from ${userId}:`, error));
      if (selectedRoleId && !member.roles.cache.has(selectedRoleId)) await member.roles.add(selectedRoleId, 'PUG rank role changed').catch((error) => console.warn(`Unable to add PUG rank role to ${userId}:`, error));
    }));
  }

  private async ensureTeamRolePlacement(guild: Guild, roleOrId: Role | string, organizationRoleIds?: Map<TeamMemberRole, string>, rankRoles: Role[] = []) {
    const roleIds = organizationRoleIds ?? (await this.ensureOrganizationalRoles(guild));
    const roles = await guild.roles.fetch();
    let teamRole = typeof roleOrId === 'string' ? roles.get(roleOrId) ?? (await guild.roles.fetch(roleOrId)) : roleOrId;
    if (!teamRole) return;

    const organizationRoles = [...roleIds.values()]
      .map((roleId) => roles.get(roleId))
      .filter((role): role is Role => Boolean(role));
    if (!organizationRoles.length) return;

    if (!teamRole.editable) {
      console.warn(`Team role ${teamRole.id} is not editable by the bot; skipping role placement.`);
      return;
    }

    const me = await guild.members.fetchMe();
    const highestManageablePosition = me.roles.highest.position - 1;
    if (highestManageablePosition < 1) {
      console.warn('Bot role is not high enough to place team roles; skipping role placement.');
      return;
    }

    const highestOrganizationRolePosition = Math.max(...organizationRoles.map((role) => role.position));
    const lowestRankRolePosition = rankRoles.length ? Math.min(...rankRoles.map((role) => role.position)) : undefined;
    if (!teamRole.hoist) {
      teamRole = await teamRole.setHoist(true, 'Team roles are displayed separately by 7th Circle Team Hub');
    }

    const rankCeiling = lowestRankRolePosition === undefined ? highestManageablePosition : Math.max(1, lowestRankRolePosition - 1);
    const desiredPosition = Math.min(highestOrganizationRolePosition + 1, rankCeiling, highestManageablePosition);
    if (highestOrganizationRolePosition >= highestManageablePosition) {
      console.warn(
        `Bot role is not high enough to place team role ${teamRole.id} above organization roles; placing it as high as the bot can manage.`
      );
    }

    if (teamRole.position < desiredPosition) {
      await teamRole.setPosition(desiredPosition, {
        reason: 'Team roles are placed above 7th Circle Team Hub organization roles when Discord role hierarchy allows it'
      });
    }
  }

  private async sendInviteDm(guild: Guild, owner: GuildMember, team: Team, invite: TeamInvite) {
    const member = await guild.members.fetch(invite.inviteeId).catch(() => null);
    if (!member) {
      await this.store.updateInviteStatus(invite.id, 'failed_dm');
      return;
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`team-invite:accept:${invite.id}`)
        .setLabel('Accept invite')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`team-invite:decline:${invite.id}`)
        .setLabel('Decline')
        .setStyle(ButtonStyle.Secondary)
    );

    try {
      await member.send({
        content: `${owner.displayName} invited you to join **${team.name}** in **${guild.name}**. Accepting adds the team role and unlocks the team's channels.`,
        components: [row]
      });
    } catch {
      await this.store.updateInviteStatus(invite.id, 'failed_dm');
    }
  }

  private async declineInvite(inviteId: string, userId: string) {
    const invite = await this.store.getInvite(inviteId);
    if (!invite || invite.inviteeId !== userId || invite.status !== 'pending') {
      throw new Error('Invite is not available.');
    }
    await this.store.updateInviteStatus(invite.id, 'declined');
  }

  private async acceptInvite(inviteId: string, userId: string) {
    const invite = await this.store.getInvite(inviteId);
    if (!invite || invite.inviteeId !== userId || invite.status !== 'pending') {
      throw new Error('Invite is not available.');
    }

    const team = await this.store.getTeam(invite.teamId);
    if (!team) throw new Error('Team no longer exists.');

    if (await this.store.getTeamForUser(userId)) {
      throw new Error('You already own or belong to a team. Leave or delete your current team before accepting another invite.');
    }

    const guild = await this.getGuild();
    const member = await guild.members.fetch(userId);
    await member.roles.add(team.roleId, `Accepted team invite ${invite.id}`);
    await this.applyOrganizationalRole(member, 'main');

    try {
      await this.store.acceptInvite(invite.id, userId, 'main');
    } catch (error) {
      await member.roles.remove(team.roleId, 'Team invite accept rolled back').catch(() => undefined);
      await this.removeOrganizationalRoles(member).catch(() => undefined);
      throw error;
    }
  }

  private async ensureOrganizationalRoles(guild: Guild) {
    const existingRoles = await guild.roles.fetch();
    const roleIds = new Map<TeamMemberRole, string>();

    for (const [role, settings] of Object.entries(organizationalRoleConfig) as Array<[TeamMemberRole, (typeof organizationalRoleConfig)[TeamMemberRole]]>) {
      const existingRole = existingRoles.find((item) => item.name === settings.name);
      if (existingRole) {
        if (!existingRole.managed && (existingRole.hexColor.toLowerCase() !== String(settings.color).toLowerCase() || existingRole.hoist)) {
          await existingRole.edit({ colors: { primaryColor: settings.color }, hoist: false, reason: 'Team organization role style normalized by 7th Circle Team Hub' });
        }
        roleIds.set(role, existingRole.id);
        continue;
      }

      const createdRole = await guild.roles.create({
        name: settings.name,
        colors: { primaryColor: settings.color },
        hoist: false,
        permissions: [],
        reason: 'Generic team organization role created by 7th Circle Team Hub'
      });
      roleIds.set(role, createdRole.id);
    }

    return roleIds;
  }

  private async applyOrganizationalRole(member: GuildMember, selectedRole: TeamMemberRole) {
    const roleIds = await this.ensureOrganizationalRoles(member.guild);
    const selectedRoleId = roleIds.get(selectedRole);
    if (!selectedRoleId) throw new Error(`Unable to find ${selectedRole} role.`);

    await member.roles.remove([...roleIds.values()].filter((roleId) => roleId !== selectedRoleId), 'Team organization role changed');
    await member.roles.add(selectedRoleId, 'Team organization role changed');
  }

  private async removeOrganizationalRoles(member: GuildMember) {
    const roleIds = await this.ensureOrganizationalRoles(member.guild);
    await member.roles.remove([...roleIds.values()], 'Removed from team');
  }
}



function parsePugResultPlacements(result: string, teamCount: number) {
  const placements = Array.from({ length: teamCount }, () => teamCount);
  const indexes = [...result.matchAll(/Team\s+(\d+)/gi)].map((match) => Number(match[1]) - 1).filter((index) => Number.isInteger(index) && index >= 0 && index < teamCount);
  if (indexes[0] !== undefined) placements[indexes[0]] = 1;
  if (teamCount > 2 && indexes[1] !== undefined && indexes[1] !== indexes[0]) placements[indexes[1]] = 2;
  for (let index = 0; index < teamCount; index += 1) {
    if (placements[index] === teamCount) placements[index] = teamCount === 2 ? 2 : 3;
  }
  return placements;
}

function calculatePugEloChanges(
  teams: string[][],
  placements: number[],
  ratings: Map<string, PugEloRating>,
  playerUsernames: Map<string, string>,
  settings: PugEloSettings,
  size: PugQueueSize
): PugEloChange[] {
  const teamTotals = teams.map((team) => team.reduce((sum, userId) => sum + (ratings.get(userId)?.rating ?? settings.startingRating), 0));
  return teams.flatMap((team, teamIndex) => {
    const teamAverage = teamTotals[teamIndex] / Math.max(1, team.length);
    const opponents = teams.flatMap((otherTeam, otherIndex) => otherIndex === teamIndex ? [] : otherTeam);
    const opponentAverage = opponents.reduce((sum, userId) => sum + (ratings.get(userId)?.rating ?? settings.startingRating), 0) / Math.max(1, opponents.length);
    const placement = placements[teamIndex] ?? teams.length;
    return team.map((userId) => {
      const before = ratings.get(userId)?.rating ?? settings.startingRating;
      const possibleGain = calculatePugEloGain(before, teamAverage, opponentAverage, settings);
      const baseDelta = placement === 1
        ? possibleGain
        : placement === 2 && teams.length > 2
          ? Math.max(MINIMUM_PUG_ELO_CHANGE, Math.round(possibleGain / 2))
          : -calculatePugEloLoss(before, teamAverage, opponentAverage, possibleGain, settings);
      const delta = Math.round(baseDelta * getPugEloValueMultiplier(settings, size, baseDelta));
      return {
        userId,
        username: playerUsernames.get(userId) ?? ratings.get(userId)?.username,
        teamIndex,
        placement,
        before,
        after: Math.max(0, before + delta),
        delta
      };
    });
  });
}

function getPugEloValueMultiplier(settings: PugEloSettings, size: PugQueueSize, delta: number) {
  if (size === 12 && delta <= 0) return 1;
  return size === 12 ? settings.cashoutMultiplier : settings.finalRoundMultiplier;
}

const MINIMUM_PUG_ELO_CHANGE = 200;
const MAXIMUM_PUG_ELO_GAIN = 2000;
const MAXIMUM_PUG_ELO_LOSS_MULTIPLIER = 2;

function calculatePugEloGain(playerRating: number, teamAverage: number, opponentAverage: number, settings: PugEloSettings) {
  const teamFactor = Math.exp(((opponentAverage - teamAverage) / settings.startingRating) * settings.strength);
  const playerFactor = Math.exp(((teamAverage - playerRating) / (settings.startingRating * 2)) * settings.strength);
  return Math.max(MINIMUM_PUG_ELO_CHANGE, Math.min(MAXIMUM_PUG_ELO_GAIN, Math.round(settings.baseChange * teamFactor * playerFactor)));
}

function calculatePugEloLoss(playerRating: number, _teamAverage: number, opponentAverage: number, possibleGain: number, settings: PugEloSettings) {
  const opponentRatio = opponentAverage > 0 ? playerRating / opponentAverage : MAXIMUM_PUG_ELO_LOSS_MULTIPLIER;
  const cappedRatio = Math.min(MAXIMUM_PUG_ELO_LOSS_MULTIPLIER, opponentRatio);
  const baseLoss = Math.max(MINIMUM_PUG_ELO_CHANGE, Math.round(possibleGain * cappedRatio));
  return Math.round(baseLoss * (settings.fairLossPercentage / 100));
}

function formatPugEloSummary(changes: PugEloChange[]) {
  if (!changes.length) return 'No ELO changes were applied.';
  return `ELO changes: ${changes.map((change) => `${change.username ?? change.userId} ${change.delta >= 0 ? '+' : ''}${change.delta}`).join(', ')}.`;
}

function formatElo(rating: number) {
  return Math.round(rating).toLocaleString('en-US');
}

function escapeDiscordMarkdown(value: string) {
  return value.replace(/([\\*_~`|])/g, '\\$1');
}

function formatPugRankTransition(transition?: PugRankTransition) {
  if (!transition) return undefined;
  if (transition.before.id === transition.after.id) return `Rank: **${transition.after.label}** (no rank change).`;
  const direction = getPugRankSortValue(transition.after) > getPugRankSortValue(transition.before) ? 'ranked up' : 'ranked down';
  return `Rank: **${transition.before.label}** → **${transition.after.label}** (${direction}).`;
}

function getPugRankSortValue(rank: Pick<PugRankDefinition, 'id' | 'minRating'>) {
  return rank.id === 'master-infernal' ? Number.MAX_SAFE_INTEGER : rank.minRating;
}

function sortPugRatingsForRankResolution(ratings: PugEloRating[]) {
  return [...ratings].sort((a, b) => b.rating - a.rating || (a.username ?? a.userId).localeCompare(b.username ?? b.userId));
}

function getPugTeamCount(size: PugQueueSize) {
  return size === 6 ? 2 : 4;
}

function pugQueueLabel(size: PugQueueSize) {
  return size === 6 ? 'Final Round' : 'Cashout';
}

function formatPugMatchId(matchId: string) {
  return matchId.replace(/-/g, '').slice(0, 8);
}

function getPugCaptainPicksPerTurn(_size: PugQueueSize) {
  return 1;
}

function buildPugCaptainDraftEmbed(match: PugMatch) {
  const draft = match.captainDraft;
  if (!draft) return new EmbedBuilder().setTitle('Captain Draft').setColor(0xc90820).setDescription('Captain draft has not started.');

  const currentCaptainId = draft.captainIds[draft.currentCaptainIndex];
  const picksRemaining = Math.min(getPugCaptainPicksPerTurn(match.size) - draft.picksThisTurn, draft.availablePlayerIds.length);
  return new EmbedBuilder()
    .setTitle('Captain Draft')
    .setColor(0xc90820)
    .setDescription(draft.availablePlayerIds.length ? `${formatPugPlayerLabel(match, currentCaptainId)} is picking now. Pick ${picksRemaining} more player${picksRemaining === 1 ? '' : 's'} this turn.` : 'Draft complete.')
    .addFields(
      ...draft.teams.map((team, index) => ({
        name: `Team ${index + 1} Captain: ${formatPugPlayerLabel(match, draft.captainIds[index])}`,
        value: team.map((id, playerIndex) => `${playerIndex === 0 ? '⭐ ' : ''}${formatPugPlayerLabel(match, id)}`).join('\n'),
        inline: true
      })),
      { name: 'Available players', value: draft.availablePlayerIds.map((id) => formatPugPlayerLabel(match, id)).join('\n') || 'No players remaining', inline: false }
    );
}

function buildPugCaptainDraftRows(match: PugMatch) {
  const draft = match.captainDraft;
  if (!draft) return [];
  const buttons = draft.availablePlayerIds.map((playerId) =>
    new ButtonBuilder()
      .setCustomId(`pug:draft:${match.id}:${playerId}`)
      .setLabel(truncateButtonLabel(getPugPlayerUsername(match, playerId)))
      .setStyle(ButtonStyle.Primary)
  );
  const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
  for (let index = 0; index < buttons.length; index += 5) {
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(index, index + 5)));
  }
  return rows;
}

function formatPugPlayerLabel(match: PugMatch, playerId: string) {
  const rankLabel = match.playerRankLabels.get(playerId);
  return `${getPugPlayerUsername(match, playerId)}${rankLabel ? ` [${rankLabel}]` : ''}`;
}

function getPugPlayerUsername(match: PugMatch, playerId: string) {
  return match.playerUsernames.get(playerId) ?? 'Unknown player';
}


function isDeveloperAccount(userId: string) {
  return userId === DEVELOPER_DISCORD_USER_ID;
}

function getTopMasterUserIds(ratings: Pick<PugEloRating, 'userId'>[], count: number) {
  return new Set(ratings.filter((rating) => !isDeveloperAccount(rating.userId)).slice(0, Math.max(0, count)).map((rating) => rating.userId));
}

function resolvePugRank(rating: Pick<PugEloRating, 'userId' | 'rating'>, settings: PugRankSettings, topMasterUserIds: Set<string>): PugRankDefinition {
  if (settings.masterEnabled && !isDeveloperAccount(rating.userId) && topMasterUserIds.has(rating.userId)) return { id: 'master-infernal', label: 'Master Infernal', abbreviation: 'M1', minRating: 0, iconDataUrl: settings.masterIconDataUrl };
  const ranks = settings.ranks.length ? settings.ranks : [];
  return [...ranks].reverse().find((item) => rating.rating >= item.minRating && (item.maxRating === undefined || rating.rating <= item.maxRating)) ?? ranks[0] ?? { id: 'unranked', label: 'Unranked', abbreviation: 'UR', minRating: 0 };
}

function pugRankRoleDefinitions(settings: PugRankSettings) {
  return [
    ...settings.ranks.map((rank) => ({ rank })),
    { rank: { id: 'master-infernal', label: 'Master Infernal', abbreviation: 'M1', minRating: 0, iconDataUrl: settings.masterIconDataUrl } satisfies PugRankDefinition }
  ];
}

function pugRankRoleName(rank: Pick<PugRankDefinition, 'id' | 'label'>) {
  return `PUG Rank · ${rank.id}`.slice(0, 100);
}

function formatPugRankDisplay(rank: PugRankDefinition, role?: Role, emoji?: string) {
  if (rank.iconDataUrl && emoji) return emoji;
  if (rank.iconDataUrl && role) return `<@&${role.id}>`;
  return rank.abbreviation || rank.label;
}

function pugRankEmojiBaseName(rank: Pick<PugRankDefinition, 'id'>) {
  return `pug_${rank.id.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 19) || 'rank'}`.slice(0, 23);
}

function hashDataUrl(dataUrl: string) {
  return createHash('sha256').update(dataUrl).digest('hex');
}

function pugRankRoleColor(rank: Pick<PugRankDefinition, 'id' | 'label'>): ColorResolvable {
  const key = `${rank.id} ${rank.label}`.toLowerCase();
  if (key.includes('bronze')) return '#cd7f32';
  if (key.includes('silver')) return '#c0c0c0';
  if (key.includes('gold')) return '#facc15';
  if (key.includes('platinum')) return '#67e8f9';
  if (key.includes('diamond')) return '#60a5fa';
  if (key.includes('master')) return '#c2410c';
  if (key.includes('infernal')) return '#f97316';
  return '#f5d0fe';
}

function truncateButtonLabel(label: string) {
  return label.length > 80 ? `${label.slice(0, 77)}...` : label;
}

function majorityModeVote(match: PugMatch) {
  const threshold = getMajorityThreshold(match.playerIds.length);
  const counts = countVotes([...match.modeVotes.values()]);
  for (const mode of ['random', 'captains'] as const) {
    if ((counts.get(mode) ?? 0) >= threshold) return mode;
  }
  if (match.modeVotes.size === match.playerIds.length && (counts.get('random') ?? 0) === (counts.get('captains') ?? 0)) return 'random';
  return undefined;
}

function buildPugModeVoteEmbed(match: PugMatch) {
  const totalVoters = match.playerIds.length;
  const counts = countVotes([...match.modeVotes.values()]);
  const lines = ([
    ['random', 'Random teams'],
    ['captains', 'Captains']
  ] as Array<[PugTeamMode, string]>).map(([mode, label]) => formatVotePercentageLine(label, counts.get(mode) ?? 0, totalVoters));

  return new EmbedBuilder()
    .setTitle('Team Selection Vote')
    .setColor(0xc90820)
    .setDescription(`${match.selectedMode ? `**${modeLabel(match.selectedMode)} selected by majority vote.**\n\n` : ''}${lines.join('\n')}`)
    .setFooter({ text: `Majority required: ${getMajorityThreshold(totalVoters)}/${totalVoters}` });
}

function buildPugResultVoteEmbed(match: PugMatch, teamCount: number) {
  const totalVoters = match.playerIds.length;
  const lines = match.voteMode === 'winner'
    ? buildWinnerVoteLines(match, teamCount, totalVoters)
    : buildPlacementVoteLines(match, teamCount, totalVoters);

  return new EmbedBuilder()
    .setTitle(match.voteMode === 'winner' ? 'Winning Team Vote' : 'Placement Vote')
    .setColor(0xc90820)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Majority required: ${getMajorityThreshold(totalVoters)}/${totalVoters}` });
}

function buildWinnerVoteLines(match: PugMatch, teamCount: number, totalVoters: number) {
  const counts = countVotes([...match.votes.values()].filter((vote) => isCompletePugResultVote(vote)));
  return Array.from({ length: teamCount }, (_, index) => formatVotePercentageLine(`Team ${index + 1}`, counts.get(String(index)) ?? 0, totalVoters));
}

function buildPlacementVoteLines(match: PugMatch, teamCount: number, totalVoters: number) {
  const { winnerCounts, secondCounts } = countPlacementVotes(match.votes.values());
  const winnerLines = Array.from({ length: teamCount }, (_, index) => formatVotePercentageLine(`Winner: Team ${index + 1}`, winnerCounts.get(String(index)) ?? 0, totalVoters));
  const secondLines = Array.from({ length: teamCount }, (_, index) => formatVotePercentageLine(`Second: Team ${index + 1}`, secondCounts.get(String(index)) ?? 0, totalVoters));
  return [...winnerLines, '', ...secondLines];
}

function countPlacementVotes(votes: Iterable<string>) {
  const winnerCounts = new Map<string, number>();
  const secondCounts = new Map<string, number>();
  for (const vote of votes) {
    const [winner, second] = vote.split(',');
    if (winner) winnerCounts.set(winner, (winnerCounts.get(winner) ?? 0) + 1);
    if (second) secondCounts.set(second, (secondCounts.get(second) ?? 0) + 1);
  }
  return { winnerCounts, secondCounts };
}

function isCompletePugResultVote(vote: string) {
  return Boolean(vote && !vote.endsWith(',') && !vote.startsWith(','));
}

function countVotes<T extends string>(votes: T[]) {
  const counts = new Map<T, number>();
  for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1);
  return counts;
}

function formatVotePercentageLine(label: string, count: number, total: number) {
  return `**${label}:** ${count}/${total} (${formatPercentage(count, total)})`;
}

function formatPercentage(count: number, total: number) {
  if (!total) return '0%';
  return `${Math.round((count / total) * 100)}%`;
}

function getMajorityThreshold(totalVoters: number) {
  return Math.floor(totalVoters / 2) + 1;
}

function modeLabel(mode: PugTeamMode) {
  return mode === 'captains' ? 'Captains' : 'Random teams';
}

function createEloSeededRandomTeams(playerIds: string[], size: PugQueueSize, ratingsByUserId: Map<string, number>, startingRating: number) {
  const teamCount = getPugTeamCount(size);
  const teamCapacity = Math.ceil(size / teamCount);
  const teams = Array.from({ length: teamCount }, () => [] as string[]);
  const rankedPlayers = shuffle(playerIds).sort((a, b) => (ratingsByUserId.get(b) ?? startingRating) - (ratingsByUserId.get(a) ?? startingRating));
  const seededPlayerCount = Math.min(4, rankedPlayers.length);
  const seededPlayers = rankedPlayers.slice(0, seededPlayerCount);

  // For Final Round, split the top four ELO players 1/4 vs. 2/3, then randomize the remaining slots.
  if (teamCount === 2 && seededPlayers.length === 4) {
    teams[0].push(seededPlayers[0], seededPlayers[3]);
    teams[1].push(seededPlayers[1], seededPlayers[2]);
  } else {
    seededPlayers.forEach((playerId, index) => teams[index % teamCount].push(playerId));
  }

  for (const playerId of shuffle(rankedPlayers.slice(seededPlayerCount))) {
    const availableTeams = teams
      .map((team, index) => ({ team, index }))
      .filter(({ team }) => team.length < teamCapacity);
    const fewestPlayers = Math.min(...availableTeams.map(({ team }) => team.length));
    const candidateTeams = availableTeams.filter(({ team }) => team.length === fewestPlayers);
    teams[candidateTeams[randomIndex(candidateTeams.length)].index].push(playerId);
  }

  return teams;
}


function uniqueMapPool(mapPool: string[]) {
  const maps: string[] = [];
  const seenMaps = new Set<string>();
  for (const map of mapPool.map((item) => item.trim()).filter(Boolean)) {
    if (seenMaps.has(map)) continue;
    seenMaps.add(map);
    maps.push(map);
  }
  return maps;
}

function latestMapRotation(mapPool: string[], recentMaps: string[]) {
  const mapPoolSet = new Set(mapPool);
  const playedMaps = new Set<string>();
  let previousCollectedMap: string | undefined;

  for (const map of recentMaps) {
    if (!mapPoolSet.has(map)) continue;
    if (map === previousCollectedMap) continue;
    if (playedMaps.has(map)) break;
    playedMaps.add(map);
    previousCollectedMap = map;
    if (playedMaps.size === mapPool.length) break;
  }

  return playedMaps;
}

function randomIndex(length: number) {
  if (!Number.isSafeInteger(length) || length <= 0) throw new Error('Random index length must be a positive integer.');
  return randomInt(length);
}

function shuffle(values: string[]) {
  const shuffled = [...values];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = randomIndex(index + 1);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}


function buildPugMapBanEmbed(match: PugMatch) {
  const mapBan = match.mapBan;
  if (!mapBan) return new EmbedBuilder().setTitle('PUG Map Bans').setColor(0xc90820).setDescription('Map bans are not active.');
  const currentTeamIndex = getCurrentPugMapBanTeamIndex(match);
  const currentTeamSize = currentTeamIndex === undefined ? 0 : match.teams?.[currentTeamIndex]?.length ?? 0;
  const threshold = getPugMapBanVoteThreshold(currentTeamSize);
  const currentVoteLines = currentTeamIndex === undefined
    ? ['No active vote.']
    : getAvailablePugMapBanMapNames(match).map((map) => formatVotePercentageLine(map, getPugMapBanVoteCount(match, currentTeamIndex, map), currentTeamSize));
  const embed = new EmbedBuilder()
    .setTitle('PUG Map Bans')
    .setColor(0xc90820)
    .setDescription(currentTeamIndex === undefined ? 'Map bans are complete.' : `Team ${currentTeamIndex + 1} is voting to ban now.`)
    .addFields([
      { name: 'Available maps', value: getAvailablePugMapBanMapNames(match).map((map) => `• ${map}`).join('\n') || 'None', inline: false },
      { name: 'Current team vote', value: currentVoteLines.join('\n') || 'No votes yet', inline: false },
      { name: 'Bans', value: mapBan.bans.map((ban) => `Team ${ban.teamIndex + 1}: ${ban.map}`).join('\n') || 'No maps banned yet', inline: false },
      { name: 'Ban order', value: mapBan.teamOrder.map((teamIndex, index) => `${index === mapBan.currentTurn ? '➡️ ' : ''}Team ${teamIndex + 1}`).join('\n'), inline: true }
    ]);
  if (currentTeamIndex !== undefined) embed.setFooter({ text: `Ban vote required: ${threshold}/${currentTeamSize}` });
  return embed;
}

function buildCompletedPugMapBanEmbed(match: PugMatch, mapBan: PugMapBanState, selectedMap: string) {
  return new EmbedBuilder()
    .setTitle('PUG Map Bans')
    .setColor(0xc90820)
    .setDescription(`**Selected map:** ${selectedMap}`)
    .addFields([
      { name: 'Original map pool', value: mapBan.candidateMaps.map((map) => `• ${map}`).join('\n') || 'None', inline: false },
      { name: 'Bans', value: mapBan.bans.map((ban) => `Team ${ban.teamIndex + 1}: ${ban.map}`).join('\n') || 'No maps banned', inline: false },
      ...(match.teams?.map((team, index) => ({ name: `Team ${index + 1}`, value: team.map((id) => formatPugPlayerLabel(match, id)).join('\n') || 'No players', inline: true })) ?? [])
    ]);
}

function buildPugMapBanRows(match: PugMatch) {
  const mapBan = match.mapBan;
  if (!mapBan) return [];
  const availableMaps = new Set(getAvailablePugMapBanMapNames(match));
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    mapBan.candidateMaps.map((map, index) => new ButtonBuilder()
      .setCustomId(`pug:mapban:${match.id}:${index}`)
      .setLabel(map.slice(0, 80))
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!availableMaps.has(map)))
  )];
}

function getCurrentPugMapBanTeamIndex(match: PugMatch) {
  if (!match.mapBan) return undefined;
  if (getAvailablePugMapBanMapNames(match).length <= 1) return undefined;
  return match.mapBan.teamOrder[match.mapBan.currentTurn];
}

function getPugMapBanVoteThreshold(teamSize: number) {
  return Math.max(1, Math.ceil((teamSize * 2) / 3));
}

function getPugMapBanVoteCount(match: PugMatch, teamIndex: number, map: string) {
  const team = match.teams?.[teamIndex] ?? [];
  const votes = match.mapBan?.votes ?? {};
  return team.filter((userId) => votes[userId] === map).length;
}

function getAvailablePugMapBanMapNames(match: PugMatch) {
  if (!match.mapBan) return [];
  const bannedMaps = new Set(match.mapBan.bans.map((ban) => ban.map));
  return match.mapBan.candidateMaps.filter((map) => !bannedMaps.has(map));
}

function buildPugVoteRows(matchId: string, teamCount: number, voteMode: 'winner' | 'placements') {
  const winnerRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    Array.from({ length: teamCount }, (_, index) => new ButtonBuilder().setCustomId(`pug:vote:${matchId}:${index}`).setLabel(`Winner: Team ${index + 1}`).setStyle(ButtonStyle.Primary))
  );
  if (voteMode === 'winner') return [winnerRow];
  return [
    winnerRow,
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      Array.from({ length: teamCount }, (_, index) => new ButtonBuilder().setCustomId(`pug:vote2:${matchId}:${index}`).setLabel(`Second: Team ${index + 1}`).setStyle(ButtonStyle.Secondary))
    )
  ];
}

function majorityVote(match: PugMatch) {
  const threshold = Math.floor(match.playerIds.length / 2) + 1;
  if (match.voteMode === 'placements') {
    const { winnerCounts, secondCounts } = countPlacementVotes(match.votes.values());
    const winningTeam = findMajorityTeam(winnerCounts, threshold);
    const secondPlaceTeam = findMajorityTeam(secondCounts, threshold);
    if (winningTeam && secondPlaceTeam) return `Team ${Number(winningTeam) + 1} wins, Team ${Number(secondPlaceTeam) + 1} second place`;
    return undefined;
  }

  const counts = new Map<string, number>();
  for (const vote of match.votes.values()) {
    if (!vote || vote.endsWith(',') || vote.startsWith(',')) continue;
    counts.set(vote, (counts.get(vote) ?? 0) + 1);
  }
  const winningTeam = findMajorityTeam(counts, threshold);
  return winningTeam ? `Team ${Number(winningTeam) + 1} wins` : undefined;
}

function findMajorityTeam(counts: Map<string, number>, threshold: number) {
  for (const [team, count] of counts) {
    if (count >= threshold) return team;
  }
  return undefined;
}

function normalizeTeamName(teamName: string) {
  const normalized = teamName.trim().replace(/\s+/g, ' ').slice(0, 80);
  if (normalized.length < 2) throw new Error('Team name must be at least 2 characters.');
  return normalized;
}

function normalizeHexColor(color: string) {
  const normalized = color.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(normalized)) throw new Error('Role color must be a hex color like #5865f2.');
  return normalized.toUpperCase() as `#${string}`;
}

function toChannelName(teamName: string) {
  return teamName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 90) || 'team';
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function buildPugMatchPermissionOverwrites(guild: Guild, botUserId: string, playerIds: string[]) {
  const playerPermissions = [
    PermissionsBitField.Flags.ViewChannel,
    PermissionsBitField.Flags.Connect,
    PermissionsBitField.Flags.Speak,
    PermissionsBitField.Flags.SendMessages,
    PermissionsBitField.Flags.ReadMessageHistory
  ];
  const botPermissions = [
    ...playerPermissions,
    PermissionsBitField.Flags.MoveMembers,
    PermissionsBitField.Flags.ManageChannels
  ];

  return [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.Connect] },
    { id: botUserId, type: OverwriteType.Member, allow: botPermissions },
    ...playerIds.map((userId) => ({ id: userId, type: OverwriteType.Member, allow: playerPermissions }))
  ];
}


async function findInviteChannel(guild: Guild): Promise<GuildInvitableChannelResolvable> {
  const me = await guild.members.fetchMe();
  const channels = await guild.channels.fetch();
  const candidates = [
    guild.systemChannelId ? channels.get(guild.systemChannelId) : undefined,
    ...channels.values()
  ];

  const channel = candidates.find((item) => {
    if (!item) return false;
    if (![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia].includes(item.type)) return false;
    return item.permissionsFor(me)?.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.CreateInstantInvite]) ?? false;
  });

  if (!channel) throw new Error('Bot needs Create Instant Invite permission in at least one server channel.');
  return channel as GuildInvitableChannelResolvable;
}

async function renameGuildChannel(guild: Guild, channelId: string, name: string, reason: string) {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !('setName' in channel)) return;
  await channel.setName(name, reason);
}

async function assertBotPermissions(guild: Guild) {
  const me = await guild.members.fetchMe();
  const needed = [PermissionsBitField.Flags.ManageRoles, PermissionsBitField.Flags.ManageChannels, PermissionsBitField.Flags.MoveMembers, PermissionsBitField.Flags.CreateInstantInvite];
  if (!me.permissions.has(needed)) {
    throw new Error('Bot needs Manage Roles, Manage Channels, Move Members, and Create Instant Invite permissions.');
  }
  return me;
}


function isDiscordNotFoundError(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: number; code?: number | string };
  return candidate.status === 404 || candidate.code === 10065 || candidate.code === '10065';
}

export type TeamBotApi = Pick<
  TeamBot,
  | 'getGuildInviteUrl'
  | 'getGuildMember'
  | 'getGuildMemberProfiles'
  | 'getAdministratorAccess'
  | 'getTeamMemberDetails'
  | 'getGuildRoles'
  | 'getDeveloperStats'
  | 'restart'
  | 'updateDeveloperSettings'
  | 'syncPugRankRoles'
  | 'publishPugQueueMessage'
  | 'getPugAdminState'
  | 'deletePugMatch'
  | 'rollbackPugMatch'
  | 'resetPugMatch'
  | 'forcePugTeams'
  | 'forcePugCaptains'
  | 'searchInvitableMembers'
  | 'createTeam'
  | 'getTeamInviteDetails'
  | 'inviteTeamMembers'
  | 'setTeamRoleColor'
  | 'renameTeam'
  | 'setTeamMemberRole'
  | 'kickTeamMember'
  | 'transferTeamOwnership'
  | 'deleteTeam'
  | 'leaveTeam'
>;
