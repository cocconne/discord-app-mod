// Public entry point for Distra's built-in Bot Client engine.

import {
    botFetchJson,
    fetchApplicationEmojis,
    getCachedApplicationEmojis,
    openBotDirectMessage,
    validateAndFetchBotMetadata,
} from "./api";
import { loginWithBotToken, logoutBotSession, snapshotCurrentAccount, switchToSavedAccount } from "./auth";
import { openEmbedSheet } from "./EmbedSheet";
import { installBotFeatures } from "./features";
import { installBotGatewayPatches } from "./gateway";
import { installLoginScreenOverlay } from "./loginOverlay";
import { installDiscordRestApiPatches, installEarlyBotNetworkHooks } from "./network";
import {
    botStore,
    deactivateBotSession,
    getActiveBotId,
    getCachedDMChannels,
    getSavedBotAccount,
    initBotState,
    isBotAuthorization,
    isBotModeActive,
    removeCachedDMChannel,
    removeSavedAccount,
    subscribeBotState,
} from "./state";
import { extractIdFromToken, normalizeBotToken, parseSnowflakeId } from "./tokens";

export { installEarlyBotNetworkHooks };

export async function initBotClientCore() {
    await initBotState();
    installDiscordRestApiPatches();
    installBotGatewayPatches();
}

export function initBotClientUI() {
    installLoginScreenOverlay();
    installBotFeatures();
}

export const botClientApi = {
    get store() {
        return botStore;
    },
    isBotModeActive,
    getActiveBotId,
    getSavedBotAccount,
    isBotAuthorization,
    loginWithBotToken,
    switchToSavedAccount,
    logoutBotSession,
    snapshotCurrentAccount,
    deactivateBotSession,
    removeSavedAccount,
    openBotDirectMessage,
    getCachedDMChannels,
    removeCachedDMChannel,
    validateAndFetchBotMetadata,
    fetchApplicationEmojis,
    getCachedApplicationEmojis,
    botFetchJson,
    normalizeBotToken,
    extractIdFromToken,
    parseSnowflakeId,
    openEmbedSheet,
    subscribe: subscribeBotState,
};
