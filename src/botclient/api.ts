// Direct Discord Bot REST helpers (token validation, profile synthesis, DM creation,
// thread/message search translation, and Application Emojis cache).

import { callNative, isBridgeAvailable } from "@/core/bridge";
import { Logger } from "@/lib/logger";
import { findByStoreName } from "@/metro";

import { BOT_USER_AGENT, botStore, getActiveBotId, getSavedBotAccount, saveCachedDMChannel } from "./state";
import { computeIntentsFromApplicationFlags, extractIdFromToken, normalizeBotToken, parseSnowflakeId } from "./tokens";
import type { ApplicationEmojiItem, BotGatewayMetadata } from "./types";

const logger = new Logger("BotAPI");

export const BYPASS_FETCH_SYMBOL = Symbol.for("distra.botclient.rawFetch");

type RawFetchFn = typeof fetch;

export function getUnpatchedFetch(): RawFetchFn {
    return (globalThis as any)[BYPASS_FETCH_SYMBOL] ?? globalThis.fetch;
}

/**
 * Performs a clean Discord REST API request authenticated as `Bot <token>`.
 * Prefers the native Objective-C `bot.fetchApi` bridge (immune to JS XHR/cookie state),
 * falling back to unpatched `fetch` in dev/test environments.
 */
export async function botFetchJson<T = any>(
    pathOrUrl: string,
    token: string,
    options: { method?: string; body?: unknown } = {},
): Promise<{ ok: boolean; status: number; data: T | null; rawText: string }> {
    const cleanToken = normalizeBotToken(token);
    const url = pathOrUrl.startsWith("http")
        ? pathOrUrl
        : `https://discord.com/api/v10${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;
    const method = (options.method ?? "GET").toUpperCase();
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : undefined;

    if (isBridgeAvailable()) {
        try {
            const res = await callNative<{ status: number; ok: boolean; body: string }>("bot.fetchApi", {
                url,
                token: cleanToken,
                method,
                body: bodyText ?? null,
            });
            let parsed: T | null = null;
            try {
                parsed = res.body ? JSON.parse(res.body) : null;
            } catch { }
            return { ok: res.ok, status: res.status, data: parsed, rawText: res.body };
        } catch (e) {
            logger.debug("bot.fetchApi bridge fallback to fetch", e);
        }
    }

    const rawFetch = getUnpatchedFetch();
    const headers: Record<string, string> = {
        Authorization: `Bot ${cleanToken}`,
        "User-Agent": BOT_USER_AGENT,
    };
    if (bodyText !== undefined) headers["Content-Type"] = "application/json";

    const response = await rawFetch(url, { method, headers, body: bodyText });
    const rawText = await response.text();
    let parsed: T | null = null;
    try {
        parsed = rawText ? JSON.parse(rawText) : null;
    } catch { }
    return { ok: response.ok, status: response.status, data: parsed, rawText };
}

const gatewayMetadataCache = new Map<string, { meta: BotGatewayMetadata; expiresAt: number }>();

/**
 * Validates a Bot Token against Discord's API (`/users/@me` + `/applications/@me?with_counts=true`),
 * verifies it is genuinely a Bot account, and computes its exact Gateway Intents & Shard count.
 */
export async function validateAndFetchBotMetadata(rawToken: string, forceRefresh = false): Promise<BotGatewayMetadata> {
    const token = normalizeBotToken(rawToken);
    if (!token) {
        return {
            ok: false, botId: "", username: "", globalName: null, discriminator: "0", avatar: null,
            applicationId: "", applicationFlags: 0, description: null, intents: 0,
            missingMessageContent: true, missingGuildMembers: true, missingPresences: true, allShards: 1,
            error: "Bot token is empty.",
        };
    }

    const cached = !forceRefresh ? gatewayMetadataCache.get(token) : undefined;
    if (cached && cached.expiresAt > Date.now()) return cached.meta;

    try {
        const userRes = await botFetchJson<any>("/users/@me", token);
        if (!userRes.ok || !userRes.data?.id) {
            const msg = userRes.data?.message ?? `HTTP ${userRes.status}`;
            return {
                ok: false, botId: "", username: "", globalName: null, discriminator: "0", avatar: null,
                applicationId: "", applicationFlags: 0, description: null, intents: 0,
                missingMessageContent: true, missingGuildMembers: true, missingPresences: true, allShards: 1,
                error: userRes.status === 401
                    ? "Invalid Bot Token (401 Unauthorized). Make sure this is a Bot Token from Discord Developer Portal, not a User Token."
                    : `Discord API Error (${userRes.status}): ${msg}`,
            };
        }

        const botUser = userRes.data;
        if (botUser.bot !== true) {
            return {
                ok: false, botId: String(botUser.id), username: String(botUser.username ?? ""),
                globalName: botUser.global_name ?? null, discriminator: String(botUser.discriminator ?? "0"),
                avatar: botUser.avatar ?? null, applicationId: "", applicationFlags: 0, description: null,
                intents: 0, missingMessageContent: true, missingGuildMembers: true, missingPresences: true, allShards: 1,
                error: "This token belongs to a normal User account, not a Bot account.",
            };
        }

        const appRes = await botFetchJson<any>("/applications/@me?with_counts=true", token);
        const appData = appRes.ok && appRes.data ? appRes.data : {};
        const appFlags = typeof appData.flags === "number" ? appData.flags : 0;
        const computed = computeIntentsFromApplicationFlags(appFlags);

        const saved = getSavedBotAccount(String(botUser.id));
        const customIntents = typeof saved?.customIntents === "number" ? saved.customIntents : null;
        const guildCount = Number(appData.bot_approximate_guild_count ?? appData.approximate_guild_count ?? 0);
        const perShard = Math.max(100, Number(botStore.preferences.guildsPerShard || 1000));
        const allShards = Math.max(1, Math.ceil(guildCount / perShard) || 1);

        const meta: BotGatewayMetadata = {
            ok: true,
            botId: String(botUser.id),
            username: String(botUser.username ?? "Bot"),
            globalName: botUser.global_name ?? appData.name ?? null,
            discriminator: String(botUser.discriminator ?? "0000"),
            avatar: botUser.avatar ?? null,
            applicationId: String(appData.id ?? botUser.id),
            applicationFlags: appFlags,
            description: typeof appData.description === "string" ? appData.description : null,
            intents: customIntents ?? computed.intents,
            missingMessageContent: computed.missingMessageContent,
            missingGuildMembers: computed.missingGuildMembers,
            missingPresences: computed.missingPresences,
            allShards,
        };

        gatewayMetadataCache.set(token, { meta, expiresAt: Date.now() + 5 * 60 * 1000 });
        return meta;
    } catch (e: any) {
        return {
            ok: false, botId: extractIdFromToken(token) ?? "", username: "", globalName: null,
            discriminator: "0", avatar: null, applicationId: "", applicationFlags: 0, description: null,
            intents: 0, missingMessageContent: true, missingGuildMembers: true, missingPresences: true, allShards: 1,
            error: e?.message ?? String(e),
        };
    }
}

export function invalidateBotMetadataCache(rawToken?: string) {
    if (rawToken) gatewayMetadataCache.delete(normalizeBotToken(rawToken));
    else gatewayMetadataCache.clear();
}

/** Synthesizes the user-only `/users/:id/profile` payload using bot-accessible endpoints. */
export async function synthesizeUserProfile(
    targetUserId: string,
    guildId: string | null,
    token: string,
): Promise<Record<string, unknown>> {
    const botId = extractIdFromToken(token) ?? getActiveBotId();
    const isSelf = targetUserId === "@me" || (botId != null && targetUserId === botId);
    const resolvedId = isSelf && botId ? botId : targetUserId;

    const [userRes, memberRes, appRes] = await Promise.all([
        botFetchJson<any>(isSelf ? "/users/@me" : `/users/${resolvedId}`, token),
        guildId
            ? botFetchJson<any>(`/guilds/${guildId}/members/${isSelf ? "@me" : resolvedId}`, token).catch(() => null)
            : Promise.resolve(null),
        isSelf
            ? botFetchJson<any>("/applications/@me", token).catch(() => null)
            : Promise.resolve(null),
    ]);

    const userStoreUser = findByStoreName("UserStore")?.getUser?.(resolvedId);
    const userData = userRes.ok && userRes.data
        ? userRes.data
        : userStoreUser
            ? {
                id: userStoreUser.id,
                username: userStoreUser.username,
                global_name: userStoreUser.globalName ?? null,
                discriminator: userStoreUser.discriminator ?? "0",
                avatar: userStoreUser.avatar ?? null,
                bot: Boolean(userStoreUser.bot),
                public_flags: userStoreUser.publicFlags ?? 0,
            }
            : { id: resolvedId, username: "Unknown User", discriminator: "0", avatar: null, bot: false };

    const guildMember = memberRes?.ok && memberRes.data?.user ? memberRes.data : null;
    const bio = isSelf && typeof appRes?.data?.description === "string"
        ? appRes.data.description
        : null;

    return {
        application_role_connections: [],
        badges: userData.bot
            ? [{ id: "bot_commands", description: "Supports Commands", icon: "6f9e37f9029ff57aef81db857890005e" }]
            : [],
        connected_accounts: [],
        guild_badges: [],
        guild_member: guildMember,
        guild_member_profile: guildMember
            ? {
                guild_id: guildId,
                pronouns: "",
                bio: guildMember.bio ?? bio,
                banner: guildMember.banner ?? null,
                accent_color: null,
                theme_colors: null,
                popout_animation_particle_type: null,
                emoji: null,
                profile_effect: null,
            }
            : null,
        legacy_username: null,
        mutual_friends: [],
        mutual_friends_count: 0,
        mutual_guilds: [],
        premium_since: null,
        premium_guild_since: null,
        premium_type: userData.bot && botStore.preferences.spoofNitroForBot ? 2 : (userData.premium_type ?? 0),
        profile_themes_experiment_bucket: 4,
        user: userData,
        user_profile: {
            accent_color: userData.accent_color ?? null,
            banner: userData.banner ?? null,
            bio,
            collectibles: [],
            emoji: null,
            popout_animation_particle_type: null,
            profile_effect: null,
            pronouns: "",
            theme_colors: null,
        },
        widgets: [],
        wishlist_settings: {},
    };
}

/**
 * Fetches starter messages & owners for Forum threads (`GET /channels/:tid/messages/:tid`),
 * mirroring DiscordBotClient's `ForumPosts.ts` so Forum channels render full post cards on iOS.
 */
export async function fetchForumPostData(
    threadIds: string[],
    token: string,
): Promise<Record<string, { first_message: any | null; owner: any | null }>> {
    const unique = [...new Set(threadIds.filter(id => typeof id === "string" && /^[1-9]\d{16,19}$/.test(id)))].slice(0, 50);
    const out: Record<string, { first_message: any | null; owner: any | null }> = {};
    let nonNullCount = 0;
    let firstError = "";
    for (let offset = 0; offset < unique.length; offset += 4) {
        await Promise.all(
            unique.slice(offset, offset + 4).map(async threadId => {
                try {
                    let msg: any = null;
                    const res = await botFetchJson<any>(`/channels/${threadId}/messages/${threadId}`, token);
                    if (res.ok && res.data?.id) {
                        msg = res.data;
                    } else if (res.status === 404) {
                        // Starter message deleted or different ID: fallback to earliest message in thread
                        const listRes = await botFetchJson<any[]>(`/channels/${threadId}/messages?limit=1&after=0`, token);
                        if (listRes.ok && Array.isArray(listRes.data) && listRes.data[0]?.id) {
                            msg = listRes.data[0];
                        } else if (!firstError) {
                            firstError = `404+list=${listRes.status}`;
                        }
                    } else if (!firstError) {
                        firstError = `HTTP ${res.status}: ${String(res.rawText ?? "").slice(0, 120)}`;
                    }
                    if (msg) {
                        nonNullCount++;
                        out[threadId] = { first_message: msg, owner: null };
                    } else {
                        out[threadId] = { first_message: null, owner: null };
                    }
                } catch (e: any) {
                    if (!firstError) firstError = String(e?.message ?? e);
                    out[threadId] = { first_message: null, owner: null };
                }
            }),
        );
    }
    if (unique.length > 0) {
        logger.info(`fetchForumPostData: ${nonNullCount}/${unique.length} loaded${firstError ? ` (firstErr=${firstError})` : ""}`);
    }
    return out;
}

/** Synthesizes `/channels/:id/threads/search` for Forum & Thread lists using bot-allowed endpoints. */
export async function synthesizeThreadsSearch(
    channelId: string,
    searchParams: { get(key: string): string | null },
    token: string,
): Promise<Record<string, unknown>> {
    const archived = searchParams.get("archived") === "true";
    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "25", 10) || 25, 1), 50);
    let threads: any[] = [];
    let members: any[] = [];
    let hasMore = false;

    if (archived) {
        const res = await botFetchJson<any>(`/channels/${channelId}/threads/archived/public?limit=${limit}`, token);
        if (res.ok && res.data) {
            threads = Array.isArray(res.data.threads) ? res.data.threads : [];
            members = Array.isArray(res.data.members) ? res.data.members : [];
            hasMore = Boolean(res.data.has_more);
        }
    } else {
        const ChannelStore = findByStoreName("ChannelStore");
        const parent = ChannelStore?.getChannel?.(channelId);
        const guildId = parent?.guild_id;
        if (guildId) {
            const activeRes = await botFetchJson<any>(`/guilds/${guildId}/threads/active`, token);
            if (activeRes.ok && activeRes.data) {
                const allThreads: any[] = Array.isArray(activeRes.data.threads) ? activeRes.data.threads : [];
                threads = allThreads.filter(t => t?.parent_id === channelId).slice(0, limit);
                members = Array.isArray(activeRes.data.members) ? activeRes.data.members : [];
            }
        }
        // Also include recent archived public threads if there are fewer than `limit` active threads
        if (threads.length < limit) {
            const archRes = await botFetchJson<any>(`/channels/${channelId}/threads/archived/public?limit=${limit - threads.length}`, token);
            if (archRes.ok && archRes.data && Array.isArray(archRes.data.threads)) {
                const seen = new Set(threads.map(t => t?.id));
                for (const t of archRes.data.threads) {
                    if (t?.id && !seen.has(t.id)) {
                        threads.push(t);
                        seen.add(t.id);
                    }
                }
                if (Array.isArray(archRes.data.members)) members = members.concat(archRes.data.members);
                hasMore = Boolean(archRes.data.has_more);
            }
        }
    }

    const posts = await fetchForumPostData(threads.map(t => String(t?.id ?? "")), token);
    const first_messages = Object.values(posts).flatMap(p => (p.first_message ? [p.first_message] : []));
    const owners = Object.values(posts).flatMap(p => (p.owner ? [p.owner] : []));

    return {
        threads,
        members,
        has_more: hasMore,
        total_results: threads.length,
        first_messages,
        owners,
    };
}

/** Synthesizes basic message search using recent channel messages (since `/messages/search` is 20001 for bots). */
export async function synthesizeMessagesSearch(
    channelId: string | null,
    searchParams: { get(key: string): string | null },
    token: string,
): Promise<Record<string, unknown>> {
    const targetChannel = channelId ?? searchParams.get("channel_id");
    if (!targetChannel) {
        return { analytics_id: "distra-bot-search", messages: [], total_results: 0 };
    }
    const query = (searchParams.get("content") ?? "").trim().toLowerCase();
    const authorId = searchParams.get("author_id");
    const res = await botFetchJson<any[]>(`/channels/${targetChannel}/messages?limit=100`, token);
    if (!res.ok || !Array.isArray(res.data)) {
        return { analytics_id: "distra-bot-search", messages: [], total_results: 0 };
    }
    const filtered = res.data.filter(msg => {
        if (authorId && msg?.author?.id !== authorId) return false;
        if (query && !String(msg?.content ?? "").toLowerCase().includes(query)) return false;
        return true;
    });
    return {
        analytics_id: "distra-bot-search",
        messages: filtered.map(m => [{ ...m, hit: true }]),
        total_results: filtered.length,
    };
}

/** Opens (or creates) a Bot DM channel with `recipientId` via `POST /users/@me/channels`, persists it, and dispatches `CHANNEL_CREATE`. */
export async function openBotDirectMessage(
    rawUserId: string,
    options: { navigate?: boolean } = {},
): Promise<{ ok: boolean; channel?: any; error?: string }> {
    const userId = parseSnowflakeId(rawUserId);
    if (!userId) return { ok: false, error: "Invalid Discord User ID (expected a 17-20 digit Snowflake)." };

    const botAcc = getSavedBotAccount();
    if (!botAcc) return { ok: false, error: "Bot Mode is not currently active." };
    if (userId === botAcc.id) return { ok: false, error: "A bot cannot open a DM with itself." };

    const res = await botFetchJson<any>("/users/@me/channels", botAcc.token, {
        method: "POST",
        body: { recipient_id: userId },
    });
    if (!res.ok || !res.data?.id) {
        return {
            ok: false,
            error: res.data?.message ?? `Failed to open DM (HTTP ${res.status})`,
        };
    }

    const channel = res.data;
    saveCachedDMChannel(botAcc.id, channel);

    try {
        const FluxDispatcher = findByStoreName("UserStore")?._dispatcher
            ?? (globalThis as any).distra?.metro?.common?.FluxDispatcher;
        FluxDispatcher?.dispatch?.({ type: "CHANNEL_CREATE", channel });

        if (options.navigate !== false) {
            const ChannelActions = (globalThis as any).distra?.metro?.findByProps?.("transitionToGuild", "selectPrivateChannel")
                ?? (globalThis as any).distra?.metro?.findByProps?.("selectPrivateChannel");
            ChannelActions?.selectPrivateChannel?.(channel.id);
        }
    } catch (e) {
        logger.debug("Post-DM navigation helper skipped", e);
    }

    return { ok: true, channel };
}

// #region Application Emojis Cache

let appEmojiOwnerId: string | null = null;
let appEmojis: ApplicationEmojiItem[] = [];
let appEmojiExpiresAt = 0;
let appEmojiPending: Promise<ApplicationEmojiItem[]> | null = null;

export function getCachedApplicationEmojis(): ApplicationEmojiItem[] {
    return appEmojis;
}

export function clearApplicationEmojisCache() {
    appEmojiOwnerId = null;
    appEmojis = [];
    appEmojiExpiresAt = 0;
    appEmojiPending = null;
}

export async function fetchApplicationEmojis(force = false): Promise<ApplicationEmojiItem[]> {
    const bot = getSavedBotAccount();
    if (!bot?.applicationId && !bot?.id) return [];
    const appId = bot.applicationId || bot.id;

    if (appEmojiOwnerId !== bot.id) {
        clearApplicationEmojisCache();
        appEmojiOwnerId = bot.id;
    }
    if (!force && Date.now() < appEmojiExpiresAt) return appEmojis;
    if (appEmojiPending) return appEmojiPending;

    appEmojiPending = botFetchJson<{ items?: any[] }>(`/applications/${appId}/emojis`, bot.token)
        .then(res => {
            const rawItems = Array.isArray(res.data?.items)
                ? res.data!.items
                : Array.isArray(res.data)
                    ? (res.data as any[])
                    : [];
            const seen = new Set<string>();
            const normalized: ApplicationEmojiItem[] = [];
            for (const item of rawItems) {
                if (!item || typeof item.id !== "string" || !item.name || seen.has(item.id)) continue;
                seen.add(item.id);
                normalized.push({
                    id: item.id,
                    name: item.name,
                    animated: item.animated === true,
                    available: item.available !== false,
                    guildId: "0",
                    type: 1,
                    require_colons: true,
                    managed: false,
                    roles: [],
                });
            }
            appEmojis = normalized;
            appEmojiExpiresAt = Date.now() + 5 * 60 * 1000;
            return appEmojis;
        })
        .catch(() => {
            appEmojiExpiresAt = Date.now() + 30_000;
            return appEmojis;
        })
        .finally(() => {
            appEmojiPending = null;
        });

    return appEmojiPending;
}

// #endregion
