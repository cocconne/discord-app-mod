// High-level authentication & seamless User <-> Bot account switching actions.

import { reloadApp } from "@/core/native";
import { findAssetId } from "@/lib/assets";
import { Logger } from "@/lib/logger";
import { findByProps, findByStoreName } from "@/metro";
import { showToast } from "@/ui/toasts";

import { clearApplicationEmojisCache, invalidateBotMetadataCache, validateAndFetchBotMetadata } from "./api";
import { patchGatewaySocketPrototype } from "./gateway";
import {
    activateBotSession,
    botStore,
    deactivateBotSession,
    isBotAuthorization,
    isBotModeActive,
    setUserInitiatedLogout,
    upsertSavedAccount,
} from "./state";
import { isPlausibleDiscordToken, normalizeBotToken } from "./tokens";
import type { SavedAccount } from "./types";

const logger = new Logger("BotAuth");

function ensureGatewayPatchedBeforeLogin() {
    try {
        const GatewayConnectionStore = findByStoreName("GatewayConnectionStore") ?? findByProps("getSocket");
        const socket = GatewayConnectionStore?.getSocket?.();
        if (socket) patchGatewaySocketPrototype(socket);
    } catch { }
}

/** Saves the currently logged-in account (User or Bot) into BotClient's unified Account Switcher so the user never loses it. */
export function snapshotCurrentAccount(): SavedAccount | null {
    try {
        const UserStore = findByStoreName("UserStore");
        const TokenManager = findByProps("getToken", "setToken") ?? findByProps("getToken");
        const currentUser = UserStore?.getCurrentUser?.();
        const rawToken = TokenManager?.getToken?.();
        if (!currentUser?.id || typeof rawToken !== "string" || !rawToken) return null;

        const cleanToken = normalizeBotToken(rawToken);
        const existing = botStore.accounts?.[currentUser.id];
        const kind = existing?.kind ?? (isBotModeActive() || isBotAuthorization(rawToken) ? "bot" : "user");

        const saved: SavedAccount = {
            ...existing,
            id: String(currentUser.id),
            kind,
            username: String(currentUser.username ?? existing?.username ?? "Account"),
            globalName: currentUser.globalName ?? currentUser.global_name ?? existing?.globalName ?? null,
            discriminator: String(currentUser.discriminator ?? existing?.discriminator ?? "0"),
            avatar: currentUser.avatar ?? existing?.avatar ?? null,
            token: cleanToken,
            addedAt: existing?.addedAt ?? Date.now(),
        };
        upsertSavedAccount(saved);
        return saved;
    } catch (e) {
        logger.debug("Could not snapshot current account", e);
        return null;
    }
}

async function performDiscordTokenSwitch(rawToken: string): Promise<void> {
    ensureGatewayPatchedBeforeLogin();

    const UserStore = findByStoreName("UserStore");
    const isLoggedIn = UserStore?.getCurrentUser?.() != null;
    const AccountSwitcher = findByProps("login", "logout", "switchAccountToken");
    const LoginActions = findByProps("loginToken", "login");
    const TokenManager = findByProps("getToken", "setToken") ?? findByProps("getToken");
    const FluxDispatcher = findByProps("_interceptors", "dispatch");

    if (isLoggedIn && typeof AccountSwitcher?.switchAccountToken === "function") {
        await AccountSwitcher.switchAccountToken(rawToken);
        return;
    }
    if (typeof LoginActions?.loginToken === "function") {
        await LoginActions.loginToken(rawToken);
        return;
    }
    if (typeof TokenManager?.setToken === "function") {
        TokenManager.setToken(rawToken);
        FluxDispatcher?.dispatch?.({ type: "LOGIN_SUCCESS", token: rawToken });
        setTimeout(() => {
            try { reloadApp(); } catch { }
        }, 400);
        return;
    }
    throw new Error("Discord login module not found in this build.");
}

/**
 * Validates a Bot Token, saves any currently logged-in User account for 1-tap return,
 * activates Bot Mode (both JS and native Objective-C), and logs Discord into the Bot!
 */
export async function loginWithBotToken(
    inputToken: string,
    options: { customIntents?: number | null; shardId?: number } = {},
): Promise<{ ok: boolean; account?: SavedAccount; warning?: string; error?: string }> {
    const cleanToken = normalizeBotToken(inputToken);
    if (!cleanToken) {
        return { ok: false, error: "Please enter a Bot Token." };
    }
    if (!isPlausibleDiscordToken(cleanToken)) {
        return { ok: false, error: "Invalid token format. Copy the full Bot Token from Discord Developer Portal > Bot > Reset Token." };
    }

    invalidateBotMetadataCache(cleanToken);
    const meta = await validateAndFetchBotMetadata(cleanToken, true);
    if (!meta.ok) {
        return { ok: false, error: meta.error ?? "Bot token validation failed." };
    }

    if (meta.missingMessageContent && !botStore.preferences.allowWithoutMessageContent) {
        return {
            ok: false,
            error: "Message Content Intent is disabled for this bot. Enable 'Message Content Intent' in Discord Developer Portal > Bot > Privileged Gateway Intents, or allow login without it in Bot Client settings.",
        };
    }

    // Preserve currently logged-in personal User account before switching
    snapshotCurrentAccount();

    const existing = botStore.accounts?.[meta.botId];
    const customIntents = options.customIntents !== undefined ? options.customIntents : (existing?.customIntents ?? null);
    const account: SavedAccount = {
        id: meta.botId,
        kind: "bot",
        username: meta.username,
        globalName: meta.globalName,
        discriminator: meta.discriminator,
        avatar: meta.avatar,
        token: cleanToken,
        addedAt: existing?.addedAt ?? Date.now(),
        applicationId: meta.applicationId,
        applicationFlags: meta.applicationFlags,
        description: meta.description,
        intents: customIntents ?? meta.intents,
        customIntents,
        shardId: options.shardId ?? existing?.shardId ?? 0,
        allShards: meta.allShards,
    };

    await activateBotSession(account);

    let warning: string | undefined;
    if (meta.missingMessageContent) {
        warning = "Note: Message Content Intent is OFF in Developer Portal (other users' message text may appear blank until enabled).";
    }

    try {
        await performDiscordTokenSwitch(cleanToken);
        showToast(
            warning ? `Logged in as ${account.username} (Message Content Intent off)` : `Logged in as Bot: ${account.username}`,
            findAssetId("CheckmarkLargeIcon"),
        );
        return { ok: true, account, warning };
    } catch (e: any) {
        logger.error("Failed to switch Discord into Bot Token", e);
        return { ok: false, error: e?.message ?? String(e) };
    }
}

/** Switches to any saved account (either a Bot account or a normal User account). */
export async function switchToSavedAccount(accountId: string): Promise<{ ok: boolean; error?: string }> {
    const target = botStore.accounts?.[accountId];
    if (!target) return { ok: false, error: "Saved account not found." };

    snapshotCurrentAccount();

    if (target.kind === "bot") {
        return loginWithBotToken(target.token, {
            customIntents: target.customIntents,
            shardId: target.shardId,
        });
    }

    // Switching back to a normal User account: deactivate Bot Mode first so all requests go 100% stock!
    setUserInitiatedLogout(true);
    try {
        clearApplicationEmojisCache();
        await deactivateBotSession();
        await performDiscordTokenSwitch(target.token);
        showToast(`Switched to User: ${target.username}`, findAssetId("CheckmarkLargeIcon"));
        return { ok: true };
    } catch (e: any) {
        logger.error("Failed switching to User account", e);
        return { ok: false, error: e?.message ?? String(e) };
    } finally {
        setTimeout(() => setUserInitiatedLogout(false), 1500);
    }
}

/** Cleanly logs out of the active Bot (or User) session back to Discord's Login screen. */
export async function logoutBotSession(): Promise<void> {
    snapshotCurrentAccount();
    setUserInitiatedLogout(true);
    try {
        clearApplicationEmojisCache();
        const AuthActions = findByProps("login", "logout");
        if (typeof AuthActions?.logout === "function") {
            await AuthActions.logout();
        }
        await deactivateBotSession();
        showToast("Logged out of Bot session", findAssetId("CheckmarkLargeIcon"));
    } catch (e) {
        logger.warn("Logout threw; forcing Bot Mode deactivation", e);
        await deactivateBotSession();
    } finally {
        setTimeout(() => setUserInitiatedLogout(false), 1500);
    }
}
