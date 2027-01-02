// Runtime GatewaySocket & FluxDispatcher patches for Bot Mode on Hermes / React Native.
//
// Because Discord iOS compiles main.jsbundle to Hermes bytecode, source-text regex patches
// (like Vencord's) cannot run. Instead, we patch `GatewaySocket.prototype` methods (`_doIdentify`,
// `send`, `_consumeQOSPayload`, `_handleDispatch`, `_handleClose`, `updateGuildSubscriptions`,
// `voiceStateUpdate`) and `FluxDispatcher`, guarded strictly by `isBotAuthorization(token)` so
// normal User sessions execute 100% unmodified stock Discord code.

import { callNative, isBridgeAvailable } from "@/core/bridge";
import { Logger } from "@/lib/logger";
import { corePatcher } from "@/lib/patcher";
import { byProps, findByProps, findByStoreName, fromPredicate, waitFor } from "@/metro";
import { ReactNative } from "@/metro/common";
import { showToast } from "@/ui/toasts";

import {
    botFetchJson,
    clearApplicationEmojisCache,
    fetchApplicationEmojis,
    validateAndFetchBotMetadata,
} from "./api";
import {
    botStore,
    clearPendingBotToken,
    deactivateBotSession,
    getActiveBotId,
    getBotReadStates,
    getCachedDMChannels,
    getSavedBotAccount,
    getSettingsProto,
    isBotAuthorization,
    isBotModeActive,
    isUserInitiatedLogout,
    saveBotReadState,
    saveCachedDMChannel,
    upsertSavedAccount,
} from "./state";
import { encodeBase64Ascii, extractIdFromToken, normalizeBotToken } from "./tokens";
import { MINIMAL_SAFE_INTENTS, UNPRIVILEGED_GATEWAY_INTENTS } from "./types";

const logger = new Logger("BotGateway");

const patchedSocketProtos = new WeakSet<object>();
const patchedSendOwners = new WeakSet<object>();
const patchedWebSockets = new WeakSet<object>();

/** Opcodes unsupported by Discord Gateway for Bot accounts. */
const DROPPED_BOT_OPCODES = new Set<number>([
    13, // CALL_CONNECT
    14, // GUILD_SUBSCRIPTIONS (LAZY_REQUEST)
    18, // STREAM_CREATE
    19, // STREAM_DELETE
    20, // STREAM_WATCH
    21, // STREAM_PING
    22, // STREAM_SET_PAUSED
    28, // REQUEST_FORUM_UNREADS
    29, // REMOTE_COMMAND
    31, // GET_DELETED_ENTITY_IDS_NOT_MATCHING_HASH
    35, // REQUEST_SOUNDBOARD_SOUNDS
    36, // SPEED_TEST_CREATE
    37, // SPEED_TEST_DELETE
]);

interface ActiveIdentifyContext {
    intents: number;
    shardId: number;
    allShards: number;
    downgradedPrivileged: boolean;
    downgradedMinimal: boolean;
}

const socketContexts = new WeakMap<object, ActiveIdentifyContext>();
let latestVoiceGuildId = "0";
let suppressAutoLogoutUntil = 0;
let suppressAutoLogoutDepth = 0;

function isSocketInBotMode(socket: any): boolean {
    const token = socket?.token;
    if (typeof token === "string" && token.length > 0) {
        return isBotAuthorization(token);
    }
    return isBotModeActive();
}

function resolveChannelLastMessageId(channelId: string, explicitId?: unknown): string {
    if (explicitId != null && /^\d+$/.test(String(explicitId))) return String(explicitId);
    try {
        const ReadStateStore = findByStoreName("ReadStateStore");
        const fromRead = ReadStateStore?.lastMessageId?.(channelId) ?? ReadStateStore?.ackMessageId?.(channelId);
        if (fromRead != null && /^\d+$/.test(String(fromRead))) return String(fromRead);
    } catch { }
    try {
        const ChannelStore = findByStoreName("ChannelStore");
        const ch = ChannelStore?.getChannel?.(channelId);
        const fromChan = ch?.lastMessageId ?? ch?.last_message_id;
        if (fromChan != null && /^\d+$/.test(String(fromChan))) return String(fromChan);
    } catch { }
    // Fallback: current timestamp Snowflake (always >= every existing message in the channel)
    return String((BigInt(Date.now()) - BigInt("1420070400000")) << BigInt(22));
}
function hydrateBotReadyPayload(data: any, token?: string) {
    if (!data || typeof data !== "object" || !data.user) return data;

    const botId = String(data.user.id);
    const savedAccount = getSavedBotAccount(botId);

    // Record/refresh saved bot metadata from READY
    if (token) {
        upsertSavedAccount({
            id: botId,
            kind: "bot",
            username: data.user.username ?? savedAccount?.username ?? "Bot",
            globalName: data.user.global_name ?? savedAccount?.globalName ?? null,
            discriminator: data.user.discriminator ?? savedAccount?.discriminator ?? "0000",
            avatar: data.user.avatar ?? savedAccount?.avatar ?? null,
            token: normalizeBotToken(token),
            addedAt: savedAccount?.addedAt ?? Date.now(),
            applicationId: data.application?.id ?? savedAccount?.applicationId ?? botId,
            applicationFlags: data.application?.flags ?? savedAccount?.applicationFlags ?? 0,
            description: savedAccount?.description ?? null,
            intents: savedAccount?.intents,
            customIntents: savedAccount?.customIntents ?? null,
            shardId: savedAccount?.shardId ?? 0,
            allShards: savedAccount?.allShards ?? 1,
        });
    }
    clearPendingBotToken();

    // Critical for Hermes: Discord's CONNECTION_OPEN handler executes
    // `e.user.bot ? dispatch({ type: "LOGOUT" }) : ready.measure(...)`.
    // Setting `user.bot = false` on the READY payload ensures Discord executes the normal
    // session startup branch (`ready.measure`) instead of skipping startup and logging out!
    data.user.bot = false;
    data.user.verified = true;
    data.user.mfa_enabled = 1;
    data.user.mobile = true;
    data.user.desktop = true;
    data.user.nsfw_allowed = true;
    data.user.email ??= `${botId}@bot.distra.local`;
    data.user.phone ??= "33550336";
    data.user.bio ??= "";
    data.user.pronouns ??= "";
    data.user.has_bounced_email ??= false;
    data.user.authenticator_types ??= [2, 3];
    data.user.purchased_flags ??= 3;
    data.user.age_verification_status ??= 3;
    if (botStore.preferences.spoofNitroForBot) {
        data.user.premium = true;
        data.user.premium_type = 2;
    } else {
        data.user.premium ??= false;
        data.user.premium_type ??= 0;
    }

    // Populate user-only READY collections so mobile Flux stores never crash on undefined
    data.sessions ??= [];
    data.relationships ??= [];
    data.connected_accounts ??= [];
    data.broadcaster_user_ids ??= [];
    data.linked_users ??= [];
    data.guild_join_requests ??= [];
    data.presences ??= [];
    data.notes ??= {};
    data.experiments ??= [];
    data.guild_experiments ??= [];
    data.apex_experiments ??= { assignments: {} };
    data.tutorial ??= null;
    data.pending_payments ??= [];
    data.analytics_token ??= null;
    data.explicit_content_scan_version ??= 4;
    data.friend_suggestion_count ??= 0;
    data.api_code_version ??= 1;
    data.ad_personalization_toggles_disabled ??= true;
    data.country_code ??= "US";
    data.subdivision_code ??= "CA";
    data.auth_session_id_hash ??= encodeBase64Ascii("Distra-iOS/BotClient");
    data.static_client_session_id ??= "00000000-0000-4000-8000-000000000000";
    const savedReadEntries = getBotReadStates(botId).map(entry => ({
        id: entry.id,
        last_message_id: entry.last_message_id,
        mention_count: 0,
        last_pin_timestamp: "2020-01-01T00:00:00+00:00",
        flags: 0,
    }));
    data.read_state = {
        version: savedReadEntries.length > 0 ? 1 : 0,
        partial: false,
        entries: savedReadEntries,
    };
    data.user_guild_settings ??= { version: 0, partial: false, entries: [] };
    data.notification_settings ??= { flags: 0 };
    data.regional_feature_config ??= { age_gated_features: 0, teen_by_default_settings: 0 };
    data.consents ??= { personalization: { consented: false } };
    data.auth ??= { authenticator_types: [2, 3] };
    data.user_settings ??= {
        restricted_guilds: [],
        friend_source_flags: { all: true },
        guild_positions: [],
        guild_folders: [],
        status: "online",
        theme: "dark",
    };
    data.user_settings_proto ??= getSettingsProto(botId, "1");

    // Restore persisted DM channels and merge recipients into data.users
    const cachedDMs = getCachedDMChannels(botId);
    const existingPrivate: any[] = Array.isArray(data.private_channels) ? data.private_channels : [];
    const seenChannels = new Set(existingPrivate.map(c => c?.id).filter(Boolean));
    for (const dm of cachedDMs) {
        if (!seenChannels.has(dm.id)) {
            existingPrivate.push(dm);
            seenChannels.add(dm.id);
        }
    }
    data.private_channels = existingPrivate;

    const existingUsers: any[] = Array.isArray(data.users) ? data.users : [];
    const seenUsers = new Set(existingUsers.map(u => u?.id).filter(Boolean));
    for (const dm of existingPrivate) {
        for (const r of dm?.recipients ?? []) {
            if (r?.id && !seenUsers.has(r.id)) {
                existingUsers.push(r);
                seenUsers.add(r.id);
            }
        }
    }
    data.users = existingUsers;

    // Self-heal any previously cached DM channels whose recipients were missing (e.g. showing "???")
    if (token) {
        const cleanTok = normalizeBotToken(token);
        const missingRecipientDMs = cachedDMs.filter(dm => !dm.recipients?.length || !dm.recipient_ids?.length);
        if (missingRecipientDMs.length) {
            setTimeout(() => {
                const FluxDispatcher = findByProps("_interceptors", "dispatch");
                for (const dm of missingRecipientDMs) {
                    void botFetchJson<any>(`/channels/${dm.id}`, cleanTok).then(res => {
                        if (res.ok && res.data?.id) {
                            if (!Array.isArray(res.data.recipient_ids) && Array.isArray(res.data.recipients)) {
                                res.data.recipient_ids = res.data.recipients.map((r: any) => r?.id).filter(Boolean);
                            }
                            saveCachedDMChannel(botId, res.data);
                            FluxDispatcher?.dispatch?.({ type: "CHANNEL_CREATE", channel: res.data });
                        }
                    }).catch(() => { });
                }
            }, 800);
        }
    }

    return data;
}

function normalizeBotGuildCreate(data: any) {
    if (!data || typeof data !== "object") return data;
    if (!data.unavailable) {
        if (Array.isArray(data.threads)) data.has_threads_subscription = true;
        data.threads ??= [];
        data.presences ??= [];
        data.voice_states ??= [];
        data.stage_instances ??= [];
        data.guild_scheduled_events ??= [];
        data.stickers ??= [];
        data.emojis ??= [];
        data.roles ??= [];
        data.channels ??= [];
        data.members ??= [];
        data.embedded_activities ??= [];
        data.application_command_counts ??= {};
    }
    return data;
}

async function handleSubscriptionThreadMembers(payload: any, token: string) {
    if (!payload || typeof payload !== "object") return;
    const guildId = Object.keys(payload)[0];
    const sub = guildId ? payload[guildId] : null;
    const threadId = sub?.thread_member_lists?.[0];
    if (!guildId || !threadId) return;

    const res = await botFetchJson<any[]>(`/channels/${threadId}/thread-members?with_member=true`, token);
    if (!res.ok || !Array.isArray(res.data) || !res.data.length) return;
    const FluxDispatcher = findByProps("_interceptors", "dispatch");
    FluxDispatcher?.dispatch?.({
        type: "THREAD_MEMBER_LIST_UPDATE",
        threadId,
        guildId,
        members: res.data.map(m => ({ ...m, presence: null })),
    });
}

function buildHandleOutgoingFrame() {
    return function handleOutgoingFrame(this: any, args: any[], orig: (...a: any[]) => any) {
        if (!isSocketInBotMode(this)) {
            return orig.apply(this, args);
        }
        const [op, data, ...rest] = args;

        if (DROPPED_BOT_OPCODES.has(op)) {
            if (op === 14 && data && (this.token || getSavedBotAccount()?.token)) {
                const tok = normalizeBotToken(String(this.token ?? getSavedBotAccount()?.token ?? ""));
                if (tok) void handleSubscriptionThreadMembers(data, tok);
            }
            return;
        }

        // Opcode 1 (HEARTBEAT): ensure sequence number or null, never QoS object
        if (op === 1) {
            const cleanSeq =
                typeof data === "number"
                    ? data
                    : typeof data?.seq === "number"
                        ? data.seq
                        : typeof this.seq === "number"
                            ? this.seq
                            : null;
            return orig.call(this, 1, cleanSeq, ...rest);
        }

        // Opcode 2 (IDENTIFY): strip "Bot " prefix, inject intents and shard (guard against double-patching)
        if (op === 2 && data && typeof data === "object") {
            if (typeof data.intents === "number" && Array.isArray(data.shard)) {
                return orig.apply(this, args);
            }
            const ctx = socketContexts.get(this);
            const rawToken = normalizeBotToken(String(data.token ?? this.token ?? getSavedBotAccount()?.token ?? ""));
            const saved = getSavedBotAccount(extractIdFromToken(rawToken));
            const intents = ctx?.intents ?? saved?.customIntents ?? saved?.intents ?? UNPRIVILEGED_GATEWAY_INTENTS;
            const allShards = Math.max(1, ctx?.allShards ?? saved?.allShards ?? 1);
            const shardId = Math.min(Math.max(0, ctx?.shardId ?? saved?.shardId ?? 0), allShards - 1);

            const patchedIdentify = {
                ...data,
                token: rawToken,
                intents,
                shard: [shardId, allShards],
            };
            logger.info(`Gateway IDENTIFY as Bot (intents=${intents}, shard=${shardId}/${allShards})`);
            return orig.call(this, 2, patchedIdentify, ...rest);
        }

        // Opcode 4 (VOICE_STATE_UPDATE): bots require video_stream_parameters = null and explicit previous-guild disconnect
        if (op === 4 && data && typeof data === "object") {
            const patchedVoice = { ...data };
            if ("video_stream_parameters" in patchedVoice) patchedVoice.video_stream_parameters = null;
            if ("videoStreamParameters" in patchedVoice) patchedVoice.videoStreamParameters = null;

            const targetGuild = patchedVoice.guild_id ?? patchedVoice.guildId ?? null;
            if (targetGuild) {
                if (latestVoiceGuildId !== "0" && latestVoiceGuildId !== targetGuild) {
                    orig.call(this, 4, {
                        guild_id: latestVoiceGuildId,
                        channel_id: null,
                        self_mute: Boolean(patchedVoice.self_mute ?? patchedVoice.selfMute),
                        self_deaf: Boolean(patchedVoice.self_deaf ?? patchedVoice.selfDeaf),
                    });
                }
                latestVoiceGuildId = String(targetGuild);
            } else if (latestVoiceGuildId !== "0") {
                if ("guild_id" in patchedVoice) patchedVoice.guild_id = latestVoiceGuildId;
                else patchedVoice.guildId = latestVoiceGuildId;
                latestVoiceGuildId = "0";
            }
            return orig.call(this, 4, patchedVoice, ...rest);
        }

        return orig.apply(this, args);
    };
}

const sharedHandleOutgoingFrame = buildHandleOutgoingFrame();

/**
 * Patches `send` / `_send` / `sendPayload` wherever Discord defines them:
 * on the live socket instance (arrow class fields in TS/Hermes), on its prototype,
 * OR on any superclass prototype (e.g. GatewaySocket extends BaseSocket).
 */
function ensureSocketSendPatched(socket: any) {
    if (!socket || typeof socket !== "object") return;
    const sendNames = ["_send", "send", "sendPayload", "packAndSend"];
    const patchedNames: string[] = [];

    let cur: any = socket;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 6) {
        if (!patchedSendOwners.has(cur)) {
            let anyFound = false;
            for (const name of sendNames) {
                if (Object.prototype.hasOwnProperty.call(cur, name) && typeof cur[name] === "function") {
                    corePatcher.instead(name, cur, sharedHandleOutgoingFrame);
                    patchedNames.push(`${depth === 0 ? "inst" : `proto${depth}`}.${name}`);
                    anyFound = true;
                }
            }
            if (anyFound) patchedSendOwners.add(cur);
        }
        cur = Object.getPrototypeOf(cur);
        depth++;
    }

    // Fallback: if the socket uses a JSON WebSocket directly without calling send/_send
    const ws = socket.webSocket;
    if (ws && typeof ws === "object" && typeof ws.send === "function" && !patchedWebSockets.has(ws)) {
        patchedWebSockets.add(ws);
        corePatcher.instead("send", ws, function (this: any, args: any[], orig: (...a: any[]) => any) {
            if (isSocketInBotMode(socket) && typeof args[0] === "string" && args[0].includes('"op":')) {
                try {
                    const parsed = JSON.parse(args[0]);
                    if (parsed?.op === 2 && parsed.d && typeof parsed.d.intents !== "number") {
                        const ctx = socketContexts.get(socket);
                        const rawToken = normalizeBotToken(String(parsed.d.token ?? socket.token ?? getSavedBotAccount()?.token ?? ""));
                        const saved = getSavedBotAccount(extractIdFromToken(rawToken));
                        const intents = ctx?.intents ?? saved?.customIntents ?? saved?.intents ?? UNPRIVILEGED_GATEWAY_INTENTS;
                        const allShards = Math.max(1, ctx?.allShards ?? saved?.allShards ?? 1);
                        const shardId = Math.min(Math.max(0, ctx?.shardId ?? saved?.shardId ?? 0), allShards - 1);
                        parsed.d.token = rawToken;
                        parsed.d.intents = intents;
                        parsed.d.shard = [shardId, allShards];
                        logger.info(`Gateway WS JSON IDENTIFY as Bot (intents=${intents}, shard=${shardId}/${allShards})`);
                        return orig.call(this, JSON.stringify(parsed));
                    }
                    if (DROPPED_BOT_OPCODES.has(parsed?.op)) return;
                } catch { }
            }
            return orig.apply(this, args);
        });
    }

    if (patchedNames.length) {
        logger.info(`Patched GatewaySocket send hooks: ${patchedNames.join(", ")}`);
    } else if (!patchedSendOwners.has(socket)) {
        patchedSendOwners.add(socket);
        const ownKeys = Object.keys(socket).join(", ");
        const superProto = Object.getPrototypeOf(Object.getPrototypeOf(socket) ?? {});
        const superKeys = superProto && superProto !== Object.prototype ? Object.getOwnPropertyNames(superProto).join(", ") : "(none)";
        logger.warn(`No send hook matched on GatewaySocket! own=[${ownKeys}] super=[${superKeys}]`);
    }
}

export function patchGatewaySocketPrototype(socketOrProto: any) {
    if (!socketOrProto) return;
    ensureSocketSendPatched(socketOrProto);
    const proto = typeof socketOrProto._doIdentify === "function" && !Object.prototype.hasOwnProperty.call(socketOrProto, "token")
        ? socketOrProto
        : Object.getPrototypeOf(socketOrProto);
    if (!proto || typeof proto._doIdentify !== "function" || patchedSocketProtos.has(proto)) return;
    patchedSocketProtos.add(proto);

    // 1. QoS Heartbeat: Discord closes bot sockets with 4002 if QoS heartbeat payload is non-null
    if (typeof proto._consumeQOSPayload === "function") {
        corePatcher.instead("_consumeQOSPayload", proto, function (this: any, args, orig) {
            if (isSocketInBotMode(this)) return null;
            return orig.apply(this, args);
        });
    }

    // 1b. Native FastConnect sends User IDENTIFY without `intents`; redirect Bot sessions to JS `_doIdentify`
    if (typeof proto._doFastConnectIdentify === "function") {
        corePatcher.instead("_doFastConnectIdentify", proto, function (this: any, args, orig) {
            if (isSocketInBotMode(this)) {
                logger.info("Redirecting _doFastConnectIdentify -> _doIdentify for Bot Mode");
                this.isFastConnect = false;
                return this._doIdentify();
            }
            return orig.apply(this, args);
        });
    }

    if (typeof proto._connect === "function") {
        corePatcher.before("_connect", proto, function (this: any) {
            if (isSocketInBotMode(this)) {
                this.isFastConnect = false;
            }
        });
    }

    // 2. _doIdentify: validate bot metadata (intents + shards) before sending Opcode 2
    corePatcher.instead("_doIdentify", proto, function (this: any, args, orig) {
        if (!isSocketInBotMode(this)) {
            return orig.apply(this, args);
        }

        ensureSocketSendPatched(this);

        const rawToken = normalizeBotToken(String(this.token ?? getSavedBotAccount()?.token ?? ""));
        this.token = rawToken;
        latestVoiceGuildId = "0";

        const botId = extractIdFromToken(rawToken);
        const saved = getSavedBotAccount(botId);
        const existingCtx = socketContexts.get(this);

        // If downgraded after 4013/4014 or already pre-validated during login, run synchronously!
        if (existingCtx?.downgradedPrivileged || existingCtx?.downgradedMinimal) {
            return orig.apply(this, args);
        }
        if (saved && typeof saved.intents === "number" && saved.intents > 0) {
            socketContexts.set(this, {
                intents: saved.customIntents ?? saved.intents,
                shardId: Math.min(saved.shardId ?? 0, Math.max(0, (saved.allShards ?? 1) - 1)),
                allShards: Math.max(1, saved.allShards ?? 1),
                downgradedPrivileged: false,
                downgradedMinimal: false,
            });
            // Refresh metadata in background so future reconnects stay accurate
            void validateAndFetchBotMetadata(rawToken).then(meta => {
                if (meta.ok && saved) {
                    saved.intents = meta.intents;
                    saved.allShards = meta.allShards;
                    saved.applicationFlags = meta.applicationFlags;
                }
            });
            return orig.apply(this, args);
        }

        // First-time cold connect without cached intents: fetch metadata first, then call orig
        void validateAndFetchBotMetadata(rawToken).then(meta => {
            if (!meta.ok) {
                showToast(`Bot Login Failed: ${meta.error}`);
                this._handleClose?.(true, 4004, meta.error ?? "Invalid bot token");
                return;
            }
            socketContexts.set(this, {
                intents: meta.intents,
                shardId: 0,
                allShards: meta.allShards,
                downgradedPrivileged: false,
                downgradedMinimal: false,
            });
            ensureSocketSendPatched(this);
            orig.apply(this, args);
        });
    });

    // 3. Patch send / _send on prototype chain (instance properties are patched by ensureSocketSendPatched)
    ensureSocketSendPatched(proto);

    // 4. _handleClose: auto-fallback on 4014 (Disallowed Privileged Intents) or convert 4013/4014 to 4004
    if (typeof proto._handleClose === "function") {
        corePatcher.instead("_handleClose", proto, function (this: any, args, orig) {
            if (!isSocketInBotMode(this)) {
                return orig.apply(this, args);
            }
            const [wasClean, code, reason] = args;
            logger.warn(`Bot Gateway closed: code=${code} wasClean=${wasClean} reason=${String(reason ?? "")}`);
            if (code === 4014) {
                const ctx = socketContexts.get(this);
                if (!ctx?.downgradedPrivileged) {
                    socketContexts.set(this, {
                        intents: UNPRIVILEGED_GATEWAY_INTENTS,
                        shardId: ctx?.shardId ?? 0,
                        allShards: ctx?.allShards ?? 1,
                        downgradedPrivileged: true,
                        downgradedMinimal: false,
                    });
                    showToast("Privileged Intents off in Developer Portal — reconnecting with basic intents");
                    return orig.call(this, wasClean, 4000, reason);
                }
                showToast("Bot Login Failed: Disallowed Gateway Intents (4014)");
                return orig.call(this, wasClean, 4004, reason);
            }
            if (code === 4013) {
                const ctx = socketContexts.get(this);
                if (!ctx?.downgradedMinimal) {
                    socketContexts.set(this, {
                        intents: MINIMAL_SAFE_INTENTS,
                        shardId: ctx?.shardId ?? 0,
                        allShards: ctx?.allShards ?? 1,
                        downgradedPrivileged: true,
                        downgradedMinimal: true,
                    });
                    logger.warn(`4013 Invalid intents; retrying with minimal safe intents (${MINIMAL_SAFE_INTENTS})`);
                    return orig.call(this, wasClean, 4000, reason);
                }
                showToast("Bot Login Failed: Invalid Gateway Intents (4013)");
                return orig.call(this, wasClean, 4004, reason);
            }
            return orig.apply(this, args);
        });
    }

    // 4b. Prevent user-only Flux store dispatch errors from triggering an infinite Gateway reconnect loop in Bot Mode,
    // and log only the first few unique errors (with details) so we don't spam Discoc Logs.
    if (typeof proto.resetSocketOnDispatchError === "function") {
        const seenDispatchErrors = new Set<string>();
        corePatcher.instead("resetSocketOnDispatchError", proto, function (this: any, args, orig) {
            if (isSocketInBotMode(this)) {
                const raw = args[0];
                const errObj = raw?.error ?? raw;
                const action = raw?.action ?? raw?.event ?? args[1] ?? "";
                const msg = errObj?.message ?? (typeof raw === "object" && raw ? `keys=[${Object.keys(raw).join(",")}]` : String(raw ?? "unknown"));
                const key = `${String(action)}:${String(msg)}`;
                if (!seenDispatchErrors.has(key) && seenDispatchErrors.size < 8) {
                    seenDispatchErrors.add(key);
                    const stack = typeof errObj?.stack === "string" ? `\n${errObj.stack.slice(0, 500)}` : "";
                    logger.warn(`Suppressed resetSocketOnDispatchError in Bot Mode (action=${String(action)}): ${msg}${stack}`);
                }
                return;
            }
            return orig.apply(this, args);
        });
    }
    if (typeof proto._handleReconnect === "function") {
        corePatcher.before("_handleReconnect", proto, function (this: any, args) {
            if (isSocketInBotMode(this)) {
                logger.warn(`Bot Gateway _handleReconnect called (args=${JSON.stringify(args ?? []).slice(0, 120)})`);
            }
        });
    }
    if (typeof proto._handleHeartbeatTimeout === "function") {
        corePatcher.before("_handleHeartbeatTimeout", proto, function (this: any) {
            if (isSocketInBotMode(this)) {
                logger.warn(`Bot Gateway _handleHeartbeatTimeout called (seq=${String(this.seq ?? "?")}, acked=${String(this.heartbeatAck ?? "?")})`);
            }
        });
    }
    if (typeof proto.close === "function") {
        corePatcher.before("close", proto, function (this: any, args) {
            if (isSocketInBotMode(this)) {
                logger.warn(`Bot Gateway close() called (args=${JSON.stringify(args ?? []).slice(0, 120)})`);
            }
        });
    }

    // 5. _handleDispatch: hydrate READY, normalize GUILD_CREATE, hydrate incoming DMs, set Bot presence
    if (typeof proto._handleDispatch === "function") {
        corePatcher.instead("_handleDispatch", proto, function (this: any, args, orig) {
            if (!isSocketInBotMode(this)) {
                return orig.apply(this, args);
            }
            const [data, eventName, ...rest] = args;

            if (eventName === "READY") {
                logger.info(`Bot Gateway READY received (user=${data?.user?.username ?? "?"}, guilds=${Array.isArray(data?.guilds) ? data.guilds.length : 0})`);
                suppressAutoLogoutUntil = Date.now() + 3000;
                hydrateBotReadyPayload(data, this.token);
                suppressAutoLogoutDepth++;
                try {
                    return orig.call(this, data, eventName, ...rest);
                } finally {
                    suppressAutoLogoutDepth = Math.max(0, suppressAutoLogoutDepth - 1);
                }
            }

            if (eventName === "READY_SUPPLEMENTAL") {
                const result = orig.apply(this, args);
                try {
                    this.send?.(3, {
                        status: "online",
                        since: null,
                        activities: [],
                        afk: false,
                    });
                } catch { }
                void fetchApplicationEmojis();
                return result;
            }

            if (eventName === "GUILD_CREATE") {
                normalizeBotGuildCreate(data);
                const result = orig.call(this, data, eventName, ...rest);
                // Replay persisted read states for this guild's channels right after GUILD_CREATE
                // so ReadStateStore marks previously read channels as read on mobile.
                const botId = extractIdFromToken(this.token) ?? getActiveBotId();
                if (botId && Array.isArray(data?.channels) && data.channels.length) {
                    const savedMap = botStore.readStates?.[botId];
                    if (savedMap) {
                        const ackChannels = data.channels
                            .filter((ch: any) => ch?.id && savedMap[String(ch.id)]?.last_message_id)
                            .map((ch: any) => ({
                                channelId: String(ch.id),
                                messageId: savedMap[String(ch.id)].last_message_id,
                                readStateType: 0,
                            }));
                        if (ackChannels.length) {
                            setTimeout(() => {
                                try {
                                    findByProps("_interceptors", "dispatch")?.dispatch?.({
                                        type: "BULK_ACK",
                                        channels: ackChannels,
                                    });
                                } catch { }
                            }, 250);
                        }
                    }
                }
                return result;
            }

            if (eventName === "MESSAGE_CREATE" && data && !data.guild_id && data.channel_id) {
                const botId = extractIdFromToken(this.token) ?? getActiveBotId();
                const isFromOtherUser = data.author?.id && String(data.author.id) !== botId;
                if (isFromOtherUser) {
                    const sender = data.author.global_name || data.author.username || "DM";
                    const preview = typeof data.content === "string" && data.content.trim()
                        ? data.content.trim().slice(0, 120)
                        : "[Attachment / Embed]";
                    const isBackground = ReactNative?.AppState?.currentState && ReactNative.AppState.currentState !== "active";
                    if (isBackground && isBridgeAvailable()) {
                        void callNative("bot.notify", sender, preview).catch(() => { });
                    } else {
                        showToast(`💬 ${sender}: ${preview.slice(0, 60)}`);
                    }
                }

                const ChannelStore = findByStoreName("ChannelStore");
                const existingChan = ChannelStore?.getChannel?.(data.channel_id);
                if (!existingChan && this.token) {
                    const token = normalizeBotToken(this.token);
                    void botFetchJson<any>(`/channels/${data.channel_id}`, token)
                        .then(res => {
                            const chan = (res.ok && res.data?.id) ? res.data : (isFromOtherUser ? {
                                id: data.channel_id,
                                type: 1,
                                last_message_id: data.id ?? null,
                                recipients: [data.author],
                                recipient_ids: [data.author.id],
                            } : null);
                            if (chan) {
                                if (!Array.isArray(chan.recipients) || !chan.recipients.length) {
                                    if (isFromOtherUser) chan.recipients = [data.author];
                                }
                                if (!Array.isArray(chan.recipient_ids) || !chan.recipient_ids.length) {
                                    chan.recipient_ids = (chan.recipients ?? []).map((r: any) => r?.id).filter(Boolean);
                                }
                                if (botId) saveCachedDMChannel(botId, chan);
                                orig.call(this, chan, "CHANNEL_CREATE", ...rest);
                            }
                        })
                        .finally(() => {
                            orig.call(this, data, eventName, ...rest);
                        });
                    return;
                }
            }

            return orig.apply(this, args);
        });
    }

    // 6. Optional helper methods on GatewaySocket prototype that bypass `send` in some builds
    for (const noopMethod of [
        "callConnect",
        "streamCreate",
        "streamWatch",
        "streamPing",
        "streamDelete",
        "streamSetPaused",
        "remoteCommand",
    ]) {
        if (typeof proto[noopMethod] === "function") {
            corePatcher.instead(noopMethod, proto, function (this: any, args, orig) {
                if (isSocketInBotMode(this)) return;
                return orig.apply(this, args);
            });
        }
    }

    const protoSummary = Object.getOwnPropertyNames(proto)
        .filter(k => /send|identify|heartbeat|dispatch|close|fast|connect/i.test(k))
        .join(", ");
    logger.info(`Patched GatewaySocket prototype for Bot Mode (methods: ${protoSummary})`);
}

function patchFluxDispatcherForBotMode() {
    corePatcher.addCleanup(waitFor(byProps("_interceptors", "dispatch"), dispatcher => {
        corePatcher.instead("dispatch", dispatcher, (args, orig) => {
            const [action] = args;
            if (!action || typeof action !== "object") return orig.apply(dispatcher, args);

            // Auto-detect normal User Account login (e.g. Email & Password login) -> turn off Bot Mode cleanly!
            if (action.type === "LOGIN_SUCCESS" && typeof action.token === "string") {
                if (!isBotAuthorization(action.token) && isBotModeActive()) {
                    logger.info("Detected normal User token login; deactivating Bot Mode");
                    clearApplicationEmojisCache();
                    void deactivateBotSession();
                }
            }

            if (action.type === "CONNECTION_OPEN" && action.user) {
                const currentId = String(action.user.id ?? "");
                if (isBotModeActive() && getActiveBotId() === currentId) {
                    action.user.bot = false;
                    suppressAutoLogoutUntil = Date.now() + 3000;
                    suppressAutoLogoutDepth++;
                    try {
                        return orig.apply(dispatcher, args);
                    } finally {
                        suppressAutoLogoutDepth = Math.max(0, suppressAutoLogoutDepth - 1);
                    }
                } else if (isBotModeActive() && currentId && !botStore.accounts?.[currentId]) {
                    // Switched to an unregistered normal user session
                    clearApplicationEmojisCache();
                    void deactivateBotSession();
                }
            }

            // Block Discord's automatic anti-bot LOGOUT dispatch during CONNECTION_OPEN
            if (action.type === "LOGOUT" && isBotModeActive() && !isUserInitiatedLogout()) {
                if (suppressAutoLogoutDepth > 0 || Date.now() < suppressAutoLogoutUntil) {
                    logger.info("Blocked automatic Discord anti-bot LOGOUT action");
                    return;
                }
            }

            // Persist newly created DM channels in Bot Mode
            if (action.type === "CHANNEL_CREATE" && isBotModeActive() && action.channel?.type === 1) {
                const botId = getActiveBotId();
                if (botId) saveCachedDMChannel(botId, action.channel);
            }

            // Persist local Read States in Bot Mode so marked-as-read channels stay read after reload
            if (isBotModeActive()) {
                const botId = getActiveBotId();
                if (botId) {
                    if ((action.type === "CHANNEL_ACK" || action.type === "MESSAGE_ACK") && action.channelId) {
                        const cid = String(action.channelId);
                        saveBotReadState(botId, cid, resolveChannelLastMessageId(cid, action.messageId));
                    } else if (action.type === "BULK_ACK" && Array.isArray(action.channels)) {
                        for (const ch of action.channels) {
                            const cid = ch?.channelId ?? ch?.channel_id;
                            if (cid) {
                                saveBotReadState(botId, String(cid), resolveChannelLastMessageId(String(cid), ch.messageId ?? ch.message_id));
                            }
                        }
                    }
                }
            }

            return orig.apply(dispatcher, args);
        });
        logger.info("Patched FluxDispatcher for Bot Mode");
    }));
}

export function installBotGatewayPatches() {
    patchFluxDispatcherForBotMode();

    // Hook GatewayConnectionStore.getSocket() as soon as it exists
    corePatcher.addCleanup(waitFor(byProps("getSocket"), store => {
        try {
            const existing = store.getSocket?.();
            if (existing) patchGatewaySocketPrototype(existing);
        } catch { }
        if (typeof store.getSocket === "function") {
            corePatcher.after("getSocket", store, (_args, socket) => {
                if (socket) patchGatewaySocketPrototype(socket);
            });
        }
    }));

    // Also watch for direct GatewaySocket class exports if loaded earlier than getSocket()
    corePatcher.addCleanup(waitFor(
        fromPredicate(
            (m: any) => typeof m?.default?.prototype?._doIdentify === "function" && typeof m?.default?.prototype?._handleDispatch === "function",
            "distra.GatewaySocketClass",
        ),
        (m: any) => patchGatewaySocketPrototype(m.default.prototype),
        { raw: true },
    ));
}
