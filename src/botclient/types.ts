// Types and Discord Gateway/Application bitfields for Distra's Bot Client engine.

export type AccountKind = "bot" | "user";

export interface SavedAccount {
    id: string;
    kind: AccountKind;
    username: string;
    globalName?: string | null;
    discriminator?: string;
    avatar?: string | null;
    token: string;
    addedAt: number;
    /** Bot-specific metadata from /applications/@me */
    applicationId?: string;
    applicationFlags?: number;
    description?: string | null;
    /** Computed or custom Gateway intents bitmask */
    intents?: number;
    /** Optional custom intents override (null = auto from application flags) */
    customIntents?: number | null;
    shardId?: number;
    allShards?: number;
}

export interface CachedDMChannel {
    id: string;
    type: 1;
    last_message_id: string | null;
    recipient_ids: string[];
    recipients: Array<{
        id: string;
        username: string;
        global_name?: string | null;
        discriminator: string;
        avatar: string | null;
        bot?: boolean;
        public_flags?: number;
    }>;
    updatedAt: number;
}

export interface BotReadStateEntry {
    id: string;
    last_message_id: string;
    mention_count: number;
}

export interface BotSettingsProtoRecord {
    proto1?: string;
    proto2?: string;
}

export interface BotClientPreferences {
    /** Persist opened/received DM channels across restarts for each bot. */
    saveDirectMessages: boolean;
    /** Unlock Nitro client capabilities (application emojis, 20MB upload UI, profile themes) while in Bot Mode. */
    spoofNitroForBot: boolean;
    /** Show the Embed Builder button in the chat bar while logged into a Bot account. */
    showChatBarEmbedButton: boolean;
    /** Inject a "Login with Bot Token" button onto Discord's logged-out Login screen. */
    showLoginScreenButton: boolean;
    /** Guilds per shard used to calculate total shard count. */
    guildsPerShard: number;
    /** Allow logging in even if Message Content privileged intent is off in Developer Portal. */
    allowWithoutMessageContent: boolean;
}

export interface BotClientStoreData {
    enabled: boolean;
    activeBotId: string | null;
    accounts: Record<string, SavedAccount>;
    accountOrder: string[];
    dms: Record<string, Record<string, CachedDMChannel>>;
    readStates: Record<string, Record<string, BotReadStateEntry>>;
    settingsProto: Record<string, BotSettingsProtoRecord>;
    preferences: BotClientPreferences;
}

export interface BotGatewayMetadata {
    ok: boolean;
    botId: string;
    username: string;
    globalName: string | null;
    discriminator: string;
    avatar: string | null;
    applicationId: string;
    applicationFlags: number;
    description: string | null;
    intents: number;
    missingMessageContent: boolean;
    missingGuildMembers: boolean;
    missingPresences: boolean;
    allShards: number;
    error?: string;
}

export interface ApplicationEmojiItem {
    id: string;
    name: string;
    animated: boolean;
    available: boolean;
    guildId: string;
    type: number;
    require_colons: boolean;
    managed: boolean;
    roles: string[];
}

export const GatewayIntentBits = {
    Guilds: 1 << 0,
    GuildMembers: 1 << 1,
    GuildModeration: 1 << 2,
    GuildExpressions: 1 << 3,
    GuildIntegrations: 1 << 4,
    GuildWebhooks: 1 << 5,
    GuildInvites: 1 << 6,
    GuildVoiceStates: 1 << 7,
    GuildPresences: 1 << 8,
    GuildMessages: 1 << 9,
    GuildMessageReactions: 1 << 10,
    GuildMessageTyping: 1 << 11,
    DirectMessages: 1 << 12,
    DirectMessageReactions: 1 << 13,
    DirectMessageTyping: 1 << 14,
    MessageContent: 1 << 15,
    GuildScheduledEvents: 1 << 16,
    AutoModerationConfiguration: 1 << 20,
    AutoModerationExecution: 1 << 21,
    GuildMessagePolls: 1 << 24,
    DirectMessagePolls: 1 << 25,
} as const;

export const PRIVILEGED_INTENTS =
    GatewayIntentBits.GuildMembers |
    GatewayIntentBits.GuildPresences |
    GatewayIntentBits.MessageContent;

// Discord Mobile connects to Gateway v9; bits 0..16 (131071) are universally valid on both v9 and v10.
export const ALL_GATEWAY_INTENTS: number =
    GatewayIntentBits.Guilds |
    GatewayIntentBits.GuildMembers |
    GatewayIntentBits.GuildModeration |
    GatewayIntentBits.GuildExpressions |
    GatewayIntentBits.GuildIntegrations |
    GatewayIntentBits.GuildWebhooks |
    GatewayIntentBits.GuildInvites |
    GatewayIntentBits.GuildVoiceStates |
    GatewayIntentBits.GuildPresences |
    GatewayIntentBits.GuildMessages |
    GatewayIntentBits.GuildMessageReactions |
    GatewayIntentBits.GuildMessageTyping |
    GatewayIntentBits.DirectMessages |
    GatewayIntentBits.DirectMessageReactions |
    GatewayIntentBits.DirectMessageTyping |
    GatewayIntentBits.MessageContent |
    GatewayIntentBits.GuildScheduledEvents;

export const UNPRIVILEGED_GATEWAY_INTENTS: number = ALL_GATEWAY_INTENTS & ~PRIVILEGED_INTENTS;

export const MINIMAL_SAFE_INTENTS: number =
    GatewayIntentBits.Guilds |
    GatewayIntentBits.GuildVoiceStates |
    GatewayIntentBits.GuildMessages |
    GatewayIntentBits.GuildMessageReactions |
    GatewayIntentBits.DirectMessages |
    GatewayIntentBits.DirectMessageReactions;

export const ApplicationFlags = {
    GatewayPresence: 1 << 12,
    GatewayPresenceLimited: 1 << 13,
    GatewayGuildMembers: 1 << 14,
    GatewayGuildMembersLimited: 1 << 15,
    GatewayMessageContent: 1 << 18,
    GatewayMessageContentLimited: 1 << 19,
} as const;
