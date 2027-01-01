// Dependency-free early runtime state for Bot Mode.
//
// Imported by `src/entry.ts` and `src/botclient/network.ts` BEFORE Discord's Metro
// registry or React exist, so this module must NOT import `@/core/storage`, `@/metro`, or `react`.

import { extractIdFromToken, normalizeBotToken } from "./tokens";
import type { SavedAccount } from "./types";

export const BOT_USER_AGENT = `DiscordBot (https://github.com/Distra-client/Distra-iOS, ${typeof DISTRA_VERSION !== "undefined" ? DISTRA_VERSION : "0.1.4"})`;

const loaderBot = (globalThis as any).__DISTRA_LOADER__?.botClient;
(globalThis as any).__DISTRA_BOT_ACTIVE__ = Boolean(loaderBot?.enabled);

export const botRuntime = {
    enabled: Boolean(loaderBot?.enabled),
    activeBotId: (typeof loaderBot?.activeBotId === "string" ? loaderBot.activeBotId : null) as string | null,
    botIds: new Set<string>(Array.isArray(loaderBot?.botIds) ? loaderBot.botIds : []),
    userIds: new Set<string>(),
    tokensByBotId: new Map<string, string>(),
    appIdsByBotId: new Map<string, string>(),
    settingsProto1: new Map<string, string>(),
    settingsProto2: new Map<string, string>(),
    pendingBotToken: null as string | null,
    userInitiatedLogout: false,
};

export function isBotModeActive(): boolean {
    return botRuntime.enabled;
}

export function getActiveBotId(): string | null {
    return botRuntime.activeBotId;
}

export function getActiveBotToken(): string | null {
    if (botRuntime.pendingBotToken) return botRuntime.pendingBotToken;
    if (botRuntime.activeBotId) return botRuntime.tokensByBotId.get(botRuntime.activeBotId) ?? null;
    return null;
}

export function isBotAuthorization(tokenOrHeader: string | null | undefined): boolean {
    if (!tokenOrHeader || typeof tokenOrHeader !== "string") return false;
    const trimmed = tokenOrHeader.trim();
    if (/^Bearer\s+/i.test(trimmed)) return false;
    if (/^Bot\s+/i.test(trimmed)) return true;

    const raw = normalizeBotToken(trimmed);
    if (!raw) return false;
    if (botRuntime.pendingBotToken && raw === botRuntime.pendingBotToken) return true;

    const id = extractIdFromToken(raw);
    if (id && botRuntime.botIds.has(id)) return true;
    if (id && botRuntime.userIds.has(id)) return false;

    if (botRuntime.enabled) {
        if (!botRuntime.activeBotId) return true;
        if (id === botRuntime.activeBotId) return true;
    }
    return false;
}

export function syncEarlyAccounts(accounts: Record<string, SavedAccount | undefined>) {
    const nextBots = new Set<string>();
    const nextUsers = new Set<string>();
    botRuntime.tokensByBotId.clear();
    botRuntime.appIdsByBotId.clear();

    for (const [id, acc] of Object.entries(accounts ?? {})) {
        if (!acc) continue;
        if (acc.kind === "bot") {
            nextBots.add(id);
            if (acc.token) botRuntime.tokensByBotId.set(id, normalizeBotToken(acc.token));
            if (acc.applicationId) botRuntime.appIdsByBotId.set(id, acc.applicationId);
        } else {
            nextUsers.add(id);
        }
    }
    if (botRuntime.activeBotId) nextBots.add(botRuntime.activeBotId);
    botRuntime.botIds = nextBots;
    botRuntime.userIds = nextUsers;
}
