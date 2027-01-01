// Persisted state for Bot Client, synchronized with `botRuntime` (`./early`) and native Objective-C.

import { callNative, isBridgeAvailable } from "@/core/bridge";
import { loader, type NativeBotConfig } from "@/core/loader";
import { createFileStorage } from "@/core/storage";
import { Logger } from "@/lib/logger";

import {
    BOT_USER_AGENT,
    botRuntime,
    getActiveBotId,
    isBotAuthorization,
    isBotModeActive,
    syncEarlyAccounts,
} from "./early";
import { normalizeBotToken } from "./tokens";
import type {
    BotClientPreferences,
    BotClientStoreData,
    BotReadStateEntry,
    CachedDMChannel,
    SavedAccount,
} from "./types";

export { BOT_USER_AGENT, getActiveBotId, isBotAuthorization, isBotModeActive };

const logger = new Logger("BotClient");

const DEFAULT_PREFERENCES: BotClientPreferences = {
    saveDirectMessages: true,
    spoofNitroForBot: true,
    showChatBarEmbedButton: true,
    showLoginScreenButton: true,
    guildsPerShard: 1000,
    allowWithoutMessageContent: true,
};

const DEFAULT_STORE: BotClientStoreData = {
    enabled: false,
    activeBotId: null,
    accounts: {},
    accountOrder: [],
    dms: {},
    readStates: {},
    settingsProto: {},
    preferences: { ...DEFAULT_PREFERENCES },
};

export let botStore: BotClientStoreData = {
    ...DEFAULT_STORE,
    enabled: botRuntime.enabled,
    activeBotId: botRuntime.activeBotId,
    preferences: { ...DEFAULT_PREFERENCES },
};

const listeners = new Set<() => void>();
export function subscribeBotState(listener: () => void): () => void {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
export function notifyBotState() {
    for (const listener of listeners) {
        try {
            listener();
        } catch { }
    }
}

function hydrateEarlySettingsProto() {
    botRuntime.settingsProto1.clear();
    botRuntime.settingsProto2.clear();
    for (const [botId, rec] of Object.entries(botStore.settingsProto ?? {})) {
        if (rec?.proto1) botRuntime.settingsProto1.set(botId, rec.proto1);
        if (rec?.proto2) botRuntime.settingsProto2.set(botId, rec.proto2);
    }
}

export async function syncNativeBotConfig(): Promise<void> {
    syncEarlyAccounts(botStore.accounts);
    const payload: NativeBotConfig = {
        enabled: botRuntime.enabled,
        activeBotId: botRuntime.activeBotId,
        botIds: [...botRuntime.botIds],
        userAgent: BOT_USER_AGENT,
    };
    if (!isBridgeAvailable()) return;
    try {
        await callNative("bot.setConfig", payload);
    } catch (e) {
        logger.debug("bot.setConfig unavailable or failed", e);
    }
}

export async function initBotState(): Promise<void> {
    const initialNative = loader.botClient;
    botStore = await createFileStorage<BotClientStoreData>("botclient/store.json", {
        ...DEFAULT_STORE,
        enabled: botRuntime.enabled,
        activeBotId: botRuntime.activeBotId,
    });
    botStore.preferences = { ...DEFAULT_PREFERENCES, ...(botStore.preferences ?? {}) };
    botStore.accounts ??= {};
    botStore.accountOrder ??= [];
    botStore.dms ??= {};
    botStore.readStates ??= {};
    botStore.settingsProto ??= {};

    if (initialNative?.enabled && initialNative.activeBotId) {
        botStore.enabled = true;
        botStore.activeBotId = initialNative.activeBotId;
    }
    botRuntime.enabled = Boolean(botStore.enabled);
    (globalThis as any).__DISTRA_BOT_ACTIVE__ = botRuntime.enabled;
    botRuntime.activeBotId = botStore.activeBotId ?? null;
    hydrateEarlySettingsProto();
    await syncNativeBotConfig();
    notifyBotState();
}

export function getKnownBotIds(): ReadonlySet<string> {
    return botRuntime.botIds;
}

export function getSavedBotAccount(botId?: string | null): SavedAccount | undefined {
    const id = botId ?? botRuntime.activeBotId;
    if (!id) return undefined;
    const acc = botStore.accounts?.[id];
    return acc?.kind === "bot" ? acc : undefined;
}

export async function activateBotSession(account: SavedAccount): Promise<void> {
    const cleanToken = normalizeBotToken(account.token);
    const saved: SavedAccount = {
        ...account,
        kind: "bot",
        token: cleanToken,
    };
    botStore.accounts[saved.id] = saved;
    if (!botStore.accountOrder.includes(saved.id)) {
        botStore.accountOrder.push(saved.id);
    }
    botStore.enabled = true;
    botStore.activeBotId = saved.id;

    botRuntime.enabled = true;
    (globalThis as any).__DISTRA_BOT_ACTIVE__ = true;
    botRuntime.activeBotId = saved.id;
    botRuntime.pendingBotToken = cleanToken;

    await syncNativeBotConfig();
    notifyBotState();
}

export async function deactivateBotSession(): Promise<void> {
    botStore.enabled = false;
    botStore.activeBotId = null;
    botRuntime.enabled = false;
    (globalThis as any).__DISTRA_BOT_ACTIVE__ = false;
    botRuntime.activeBotId = null;
    botRuntime.pendingBotToken = null;
    await syncNativeBotConfig();
    notifyBotState();
}

export function clearPendingBotToken() {
    botRuntime.pendingBotToken = null;
}

export function setUserInitiatedLogout(flag: boolean) {
    botRuntime.userInitiatedLogout = flag;
}

export function isUserInitiatedLogout(): boolean {
    return botRuntime.userInitiatedLogout;
}

export function upsertSavedAccount(account: SavedAccount) {
    botStore.accounts[account.id] = account;
    if (!botStore.accountOrder.includes(account.id)) {
        botStore.accountOrder.push(account.id);
    }
    void syncNativeBotConfig();
    notifyBotState();
}

export function removeSavedAccount(accountId: string) {
    delete botStore.accounts[accountId];
    botStore.accountOrder = botStore.accountOrder.filter(id => id !== accountId);
    if (botRuntime.activeBotId === accountId) {
        botRuntime.enabled = false;
        botRuntime.activeBotId = null;
        botStore.enabled = false;
        botStore.activeBotId = null;
    }
    void syncNativeBotConfig();
    notifyBotState();
}

export function saveCachedDMChannel(botId: string, channel: any) {
    if (!botStore.preferences.saveDirectMessages) return;
    if (!botId || !channel?.id || channel.type !== 1) return;
    const rawRecipients = Array.isArray(channel.recipients)
        ? channel.recipients
        : Array.isArray(channel.rawRecipients)
            ? channel.rawRecipients
            : [];
    const recipients = rawRecipients
        .filter((r: any) => r && typeof r.id === "string")
        .map((r: any) => ({
            id: r.id,
            username: r.username ?? "Unknown",
            global_name: r.global_name ?? r.globalName ?? null,
            discriminator: r.discriminator ?? "0",
            avatar: r.avatar ?? null,
            bot: Boolean(r.bot),
            public_flags: r.public_flags ?? r.publicFlags ?? 0,
        }));
    const recipient_ids = recipients.map((r: any) => String(r.id));
    if (!botStore.dms[botId]) botStore.dms[botId] = {};
    botStore.dms[botId][channel.id] = {
        id: channel.id,
        type: 1,
        last_message_id: channel.last_message_id ?? channel.lastMessageId ?? null,
        recipient_ids,
        recipients,
        updatedAt: Date.now(),
    };
}

export function saveBotReadState(botId: string, channelId: string, lastMessageId: string) {
    if (!botId || !channelId || !lastMessageId) return;
    if (!botStore.readStates[botId]) botStore.readStates[botId] = {};
    const prev = botStore.readStates[botId][channelId];
    // Only advance forward if both are valid numeric Snowflakes
    if (prev?.last_message_id) {
        try {
            if (BigInt(lastMessageId) < BigInt(prev.last_message_id)) return;
        } catch { }
    }
    botStore.readStates[botId][channelId] = {
        id: String(channelId),
        last_message_id: String(lastMessageId),
        mention_count: 0,
    };
}

export function getBotReadStates(botId: string): BotReadStateEntry[] {
    const map = botStore.readStates?.[botId];
    if (!map) return [];
    return Object.values(map);
}

export function removeCachedDMChannel(botId: string, channelId: string) {
    if (!botId || !botStore.dms[botId]) return;
    delete botStore.dms[botId][channelId];
}

export function getCachedDMChannels(botId: string): CachedDMChannel[] {
    const map = botStore.dms?.[botId];
    if (!map) return [];
    return Object.values(map)
        .map(dm => ({
            ...dm,
            recipient_ids: Array.isArray(dm.recipient_ids) && dm.recipient_ids.length
                ? dm.recipient_ids
                : (dm.recipients ?? []).map(r => r.id).filter(Boolean),
        }))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function getSettingsProto(botId: string, type: "1" | "2"): string {
    if (type === "1" && botRuntime.settingsProto1.has(botId)) return botRuntime.settingsProto1.get(botId)!;
    if (type === "2" && botRuntime.settingsProto2.has(botId)) return botRuntime.settingsProto2.get(botId)!;
    const entry = botStore.settingsProto?.[botId];
    if (!entry) return "";
    return (type === "1" ? entry.proto1 : entry.proto2) ?? "";
}

export function setSettingsProto(botId: string, type: "1" | "2", base64: string) {
    if (!botId || typeof base64 !== "string") return;
    if (type === "1") botRuntime.settingsProto1.set(botId, base64);
    else botRuntime.settingsProto2.set(botId, base64);
    if (!botStore.settingsProto[botId]) botStore.settingsProto[botId] = {};
    if (type === "1") botStore.settingsProto[botId].proto1 = base64;
    else botStore.settingsProto[botId].proto2 = base64;
}
