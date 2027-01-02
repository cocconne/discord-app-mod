// Conflict-free UI & command integrations for Bot Mode:
// - Chat Bar Embed Builder button (visible ONLY in Bot Mode)
// - Message Long-Press "Edit Bot Message / Embed" (visible ONLY on the active Bot's own messages)
// - User Profile "..." menu "Open Bot DM" (visible ONLY in Bot Mode)
// - Slash commands under section "Bot Client" (visible ONLY in Bot Mode): /dm, /purge, /embed, /appemojis

import { findAssetId } from "@/lib/assets";
import { registerChatBarButton, updateChatBar } from "@/lib/chatBar";
import { ApplicationCommandOptionType, registerCommand } from "@/lib/commands";
import { sendLocalMessage } from "@/lib/localMessage";
import { Logger } from "@/lib/logger";
import { addMessageSheetRows } from "@/lib/messageSheet";
import { corePatcher } from "@/lib/patcher";
import { addProfileMenuItems } from "@/lib/profileMenu";
import { byProps, fromPredicate, waitFor } from "@/metro";
import { openPage } from "@/ui/settings";
import { showToast } from "@/ui/toasts";

import { botFetchJson, fetchApplicationEmojis, openBotDirectMessage } from "./api";
import { logoutBotSession, switchToSavedAccount } from "./auth";
import { openEmbedSheet } from "./EmbedSheet";
import { botStore, getActiveBotId, getSavedBotAccount, isBotModeActive, subscribeBotState } from "./state";

const logger = new Logger("BotFeatures");

const DISCORD_EPOCH = BigInt("1420070400000");

function snowflakeFromTimestamp(timestampMs: number): bigint {
    return (BigInt(Math.max(0, Math.floor(timestampMs))) - DISCORD_EPOCH) << BigInt(22);
}

function getOptionValue<T = unknown>(args: any[], name: string, fallback?: T): T | undefined {
    const found = Array.isArray(args) ? args.find(opt => opt?.name === name) : undefined;
    return (found?.value as T | undefined) ?? fallback;
}

function installBotSettingsCrashShield() {
    // 1. Patch WebAuthn / Passkey credential store (returns undefined array for bots in Settings)
    corePatcher.addCleanup(waitFor(byProps("hasFetchedCredentials", "getCredentials"), store => {
        corePatcher.instead("hasFetchedCredentials", store, (args, orig) => isBotModeActive() ? true : orig.apply(store, args));
        corePatcher.instead("getCredentials", store, (args, orig) => isBotModeActive() ? [] : orig.apply(store, args));
        logger.info("Patched WebAuthn credentials store for Bot Mode");
    }));

    // 2. Guard Discord's native SETTING_RENDERER_CONFIG row predicates & trailing hooks in Bot Mode
    //    so a user-only Settings row reading a missing field can never crash the entire Settings screen.
    const guardedConfigs = new WeakSet<object>();
    const wrapConfigRows = (config: Record<string, any>) => {
        if (!config || typeof config !== "object") return;
        for (const [key, row] of Object.entries(config)) {
            if (!row || typeof row !== "object" || key.startsWith("DISTRA") || guardedConfigs.has(row)) continue;
            guardedConfigs.add(row);
            for (const hookName of ["usePredicate", "predicate"] as const) {
                if (typeof row[hookName] === "function") {
                    const orig = row[hookName];
                    row[hookName] = function (this: any, ...args: any[]) {
                        if (!isBotModeActive()) return orig.apply(this, args);
                        try {
                            return orig.apply(this, args);
                        } catch (e) {
                            logger.debug(`Guarded Settings row "${key}".${hookName} in Bot Mode`, e);
                            return false;
                        }
                    };
                }
            }
            for (const hookName of ["useTrailing", "useSubtitle", "useTitle"] as const) {
                if (typeof row[hookName] === "function") {
                    const orig = row[hookName];
                    row[hookName] = function (this: any, ...args: any[]) {
                        if (!isBotModeActive()) return orig.apply(this, args);
                        try {
                            return orig.apply(this, args);
                        } catch (e) {
                            logger.debug(`Guarded Settings row "${key}".${hookName} in Bot Mode`, e);
                            return undefined;
                        }
                    };
                }
            }
        }
    };

    const rendererConfigFilter = fromPredicate(m => {
        const cfg = m.SETTING_RENDERER_CONFIG;
        return cfg != null && typeof cfg === "object" && Object.keys(cfg).length > 0;
    }, "distra.botSettingsGuard");

    corePatcher.addCleanup(waitFor(rendererConfigFilter, mod => {
        wrapConfigRows(mod.SETTING_RENDERER_CONFIG);
        corePatcher.addCleanup(subscribeBotState(() => {
            try { wrapConfigRows(mod.SETTING_RENDERER_CONFIG); } catch { }
        }));
        logger.info("Installed Bot Mode Settings crash shield");
    }));
}

export function installBotFeatures() {
    installBotSettingsCrashShield();

    // Re-evaluate Chat Bar button visibility whenever Bot Mode toggles
    corePatcher.addCleanup(subscribeBotState(() => updateChatBar()));

    // 1. Chat Bar Embed Builder button (hidden automatically when logged in as a normal User)
    corePatcher.addCleanup(registerChatBarButton({
        id: "distra-bot-embed",
        icon: "PencilIcon",
        label: "Bot Embed Builder",
        visible: () => isBotModeActive() && botStore.preferences.showChatBarEmbedButton !== false,
        onPress: channel => {
            const channelId = channel?.id;
            if (!channelId) return;
            openEmbedSheet({ channelId });
        },
    }));

    // 2. Message Long-Press ActionSheet: "Edit Bot Message / Embed" on the active bot's own messages
    corePatcher.addCleanup(addMessageSheetRows(message => {
        if (!isBotModeActive()) return null;
        const botId = getActiveBotId();
        if (!botId || String(message?.author?.id ?? "") !== botId) return null;
        const channelId = String(message.channel_id ?? "");
        if (!channelId) return null;

        return {
            key: "distra-bot-edit-embed",
            label: "Edit Bot Message / Embed",
            icon: "PencilIcon",
            onPress: () => {
                openEmbedSheet({
                    channelId,
                    messageId: String(message.id),
                    initialMessage: {
                        content: typeof message.content === "string" ? message.content : "",
                        embeds: Array.isArray(message.embeds) ? message.embeds : [],
                    },
                });
            },
        };
    }));

    // 3. User Profile "..." Overflow Menu: "Open Bot DM"
    addProfileMenuItems(corePatcher, props => {
        if (!isBotModeActive()) return null;
        const target = props?.user;
        const botId = getActiveBotId();
        if (!target?.id || target.id === botId || target.bot) return null;
        return [
            {
                label: "Open Bot DM",
                action: () => {
                    void openBotDirectMessage(String(target.id)).then(res => {
                        if (!res.ok) showToast(res.error ?? "Could not open DM");
                    });
                },
            },
        ];
    });

    // 4. Bot-only Slash Commands (hidden automatically in User Mode so there is zero command conflict)
    const hideWhenNotBot = () => !isBotModeActive();

    corePatcher.addCleanup(registerCommand({
        name: "dm",
        description: "Open a Bot Direct Message channel by Discord User ID",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        options: [
            {
                name: "user_id",
                description: "Target Discord User ID (Snowflake) or @mention",
                type: ApplicationCommandOptionType.STRING,
                required: true,
            },
        ],
        async execute(args, ctx) {
            const rawId = getOptionValue<string>(args, "user_id", "");
            const res = await openBotDirectMessage(rawId ?? "");
            if (!res.ok) {
                sendLocalMessage(ctx.channel.id, { content: `❌ ${res.error}` });
            }
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "embed",
        description: "Open the Rich Embed & Discohook JSON Message Builder",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        execute(_args, ctx) {
            if (ctx?.channel?.id) {
                openEmbedSheet({ channelId: ctx.channel.id });
            }
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "purge",
        description: "Bulk-delete recent messages in this channel (2-100 messages, < 14 days old)",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        options: [
            {
                name: "amount",
                description: "Number of recent messages to bulk-delete (2 to 100)",
                type: ApplicationCommandOptionType.INTEGER,
                required: true,
            },
        ],
        async execute(args, ctx) {
            const channelId = ctx?.channel?.id;
            if (!channelId) return;
            const amount = Number(getOptionValue<number>(args, "amount", 0));
            if (!Number.isInteger(amount) || amount < 2 || amount > 100) {
                sendLocalMessage(channelId, {
                    content: `🚫 Amount must be an integer between **2** and **100** (got **${amount}**).`,
                });
                return;
            }
            const bot = getSavedBotAccount();
            if (!bot?.token) return;

            const listRes = await botFetchJson<any[]>(`/channels/${channelId}/messages?limit=${amount}`, bot.token);
            if (!listRes.ok || !Array.isArray(listRes.data)) {
                sendLocalMessage(channelId, {
                    content: `❌ Could not fetch channel messages (HTTP ${listRes.status}).`,
                });
                return;
            }

            const cutoff = snowflakeFromTimestamp(Date.now() - 14 * 24 * 60 * 60 * 1000);
            const deletable = listRes.data
                .filter(m => {
                    try {
                        return m?.id && BigInt(m.id) > cutoff;
                    } catch {
                        return false;
                    }
                })
                .map(m => String(m.id));

            if (deletable.length < 2) {
                sendLocalMessage(channelId, {
                    content: "⚠️ Fewer than 2 messages younger than 14 days were found to bulk-delete.",
                });
                return;
            }

            const delRes = await botFetchJson<any>(`/channels/${channelId}/messages/bulk-delete`, bot.token, {
                method: "POST",
                body: { messages: deletable },
            });
            if (!delRes.ok) {
                sendLocalMessage(channelId, {
                    content: `❌ Bulk delete failed: ${delRes.data?.message ?? `HTTP ${delRes.status}`} (ensure the bot has **Manage Messages** permission).`,
                });
                return;
            }
            showToast(`Purged ${deletable.length} messages`, findAssetId("TrashIcon"));
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "appemojis",
        description: "List Application Emojis uploaded to this Bot in Discord Developer Portal",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        async execute(_args, ctx) {
            const channelId = ctx?.channel?.id;
            if (!channelId) return;
            const list = await fetchApplicationEmojis(true);
            if (!list.length) {
                sendLocalMessage(channelId, {
                    content: "ℹ️ This bot has no Application Emojis yet. Upload emojis under **Discord Developer Portal > Your Application > Emojis**.",
                });
                return;
            }
            const formatted = list
                .map(e => {
                    const tag = `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`;
                    return `${tag} \`${tag}\``;
                })
                .join("\n");
            sendLocalMessage(channelId, {
                content: `**Application Emojis (${list.length}):**\n${formatted}`,
            });
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "botsettings",
        description: "Open Discoc Bot Client settings & Account Switcher directly",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        async execute() {
            const { default: BotClientPage } = await import("@/ui/pages/BotClient");
            openPage("Bot Client", BotClientPage);
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "switchuser",
        description: "Switch back to your saved personal User account",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        async execute(_args, ctx) {
            const userAcc = Object.values(botStore.accounts ?? {}).find(a => a?.kind === "user");
            if (!userAcc) {
                sendLocalMessage(ctx.channel.id, {
                    content: "ℹ️ No saved personal User account found. Use `/botlogout` to return to the Discord Login screen.",
                });
                return;
            }
            const res = await switchToSavedAccount(userAcc.id);
            if (!res.ok) {
                sendLocalMessage(ctx.channel.id, { content: `❌ Switch failed: ${res.error}` });
            }
        },
    }));

    corePatcher.addCleanup(registerCommand({
        name: "botlogout",
        description: "Log out of the active Bot session back to Discord Login",
        sectionName: "Bot Client",
        sectionOrder: 500,
        shouldHide: hideWhenNotBot,
        async execute() {
            await logoutBotSession();
        },
    }));

    logger.info("Installed Bot Mode UI features and slash commands");
}
