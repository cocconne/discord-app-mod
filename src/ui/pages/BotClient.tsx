// Settings > Distra > Bot Client management page:
// - Validate & login with a Discord Bot Token
// - Unified User <-> Bot Account Switcher (auto-saves personal User account so switching back is 1 tap)
// - Open Direct Message by User ID + Saved Bot DM history
// - Gateway Intents & Shard configuration
// - Application Emojis viewer & Embed Builder launcher

import { useEffect, useReducer, useState } from "react";
import { Alert, Image, ScrollView, View } from "react-native";

import {
    botStore,
    deactivateBotSession,
    getActiveBotId,
    getCachedDMChannels,
    getSavedBotAccount,
    isBotModeActive,
    removeCachedDMChannel,
    removeSavedAccount,
    subscribeBotState,
} from "@/botclient/state";
import {
    fetchApplicationEmojis,
    getCachedApplicationEmojis,
    openBotDirectMessage,
} from "@/botclient/api";
import {
    loginWithBotToken,
    logoutBotSession,
    snapshotCurrentAccount,
    switchToSavedAccount,
} from "@/botclient/auth";
import { openEmbedSheet } from "@/botclient/EmbedSheet";
import { ApplicationFlags, GatewayIntentBits, type SavedAccount } from "@/botclient/types";
import { useProxy } from "@/core/storage";
import { findAssetId } from "@/lib/assets";
import { findByProps, findByStoreName } from "@/metro";
import { clipboard } from "@/metro/common";
import { confirm, prompt } from "@/ui/alerts";
import {
    Button,
    Stack,
    TableRow,
    TableRowGroup,
    TableRowTrailingText,
    TableSwitchRow,
    Text,
    TextInput,
} from "@/ui/components";
import { showToast } from "@/ui/toasts";

const Icon = ({ name }: { name: string }) => <TableRow.Icon source={findAssetId(name)} />;

function avatarUri(user: { id: string; avatar?: string | null }) {
    if (!user.avatar) return undefined;
    const ext = user.avatar.startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=64`;
}

function intentSummary(account?: SavedAccount): string {
    if (!account) return "Auto";
    const flags = account.applicationFlags ?? 0;
    const msg = Boolean(flags & (ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited));
    const mem = Boolean(flags & (ApplicationFlags.GatewayGuildMembers | ApplicationFlags.GatewayGuildMembersLimited));
    const pres = Boolean(flags & (ApplicationFlags.GatewayPresence | ApplicationFlags.GatewayPresenceLimited));
    return [
        `MsgContent: ${msg ? "ON" : "OFF"}`,
        `Members: ${mem ? "ON" : "OFF"}`,
        `Presence: ${pres ? "ON" : "OFF"}`,
    ].join(" · ");
}

export default function BotClientPage() {
    useProxy(botStore);
    useProxy(botStore.preferences);
    const [, rerender] = useReducer((n: number) => n + 1, 0);

    const [tokenInput, setTokenInput] = useState("");
    const [dmUserId, setDmUserId] = useState("");
    const [busy, setBusy] = useState(false);
    const [loadingEmojis, setLoadingEmojis] = useState(false);

    useEffect(() => {
        const unsub = subscribeBotState(rerender);
        if (isBotModeActive()) {
            void fetchApplicationEmojis().then(rerender);
        }
        return unsub;
    }, []);

    const botActive = isBotModeActive();
    const activeBotId = getActiveBotId();
    const activeBot = getSavedBotAccount();
    const currentUser = findByStoreName("UserStore")?.getCurrentUser?.();
    const currentChannelId = findByStoreName("SelectedChannelStore")?.getChannelId?.();

    const orderedAccounts = (botStore.accountOrder ?? [])
        .map(id => botStore.accounts?.[id])
        .filter((a): a is SavedAccount => Boolean(a));

    const cachedDMs = activeBotId ? getCachedDMChannels(activeBotId) : [];
    const appEmojis = getCachedApplicationEmojis();

    async function handlePasteToken() {
        const clip = await clipboard.getString();
        if (clip) setTokenInput(clip.trim());
    }

    async function handleBotLogin() {
        if (busy) return;
        setBusy(true);
        try {
            const result = await loginWithBotToken(tokenInput);
            if (!result.ok) {
                Alert.alert("Bot Login Failed", result.error ?? "Could not log in with this Bot Token.");
            } else {
                setTokenInput("");
                if (result.warning) {
                    Alert.alert("Logged in with Warning", result.warning);
                }
            }
        } finally {
            setBusy(false);
            rerender();
        }
    }

    async function handleOpenDM() {
        if (!dmUserId.trim()) {
            const entered = await prompt({
                title: "Open Bot DM",
                message: "Enter the target user's Discord User ID (17-20 digits):",
                confirmText: "Open DM",
            });
            if (!entered) return;
            const res = await openBotDirectMessage(entered);
            if (!res.ok) Alert.alert("Could not open DM", res.error);
            else showToast("Opened Direct Message", findAssetId("CheckmarkLargeIcon"));
            rerender();
            return;
        }
        const res = await openBotDirectMessage(dmUserId);
        if (!res.ok) {
            Alert.alert("Could not open DM", res.error);
        } else {
            setDmUserId("");
            showToast("Opened Direct Message", findAssetId("CheckmarkLargeIcon"));
        }
        rerender();
    }

    function handleSelectCachedDM(channelId: string) {
        try {
            const ChannelActions = findByProps("transitionToGuild", "selectPrivateChannel") ?? findByProps("selectPrivateChannel");
            ChannelActions?.selectPrivateChannel?.(channelId);
            showToast("Switched to DM channel", findAssetId("CheckmarkLargeIcon"));
        } catch (e) {
            Alert.alert("Navigation Error", String(e));
        }
    }

    async function handleConfigureShard() {
        if (!activeBot) return;
        const val = await prompt({
            title: "Set Bot Shard ID",
            message: `Enter Shard ID (0 to ${Math.max(0, (activeBot.allShards ?? 1) - 1)}). Reconnect/switch to apply.`,
            defaultValue: String(activeBot.shardId ?? 0),
            confirmText: "Save",
        });
        if (val == null) return;
        const parsed = Math.max(0, parseInt(val, 10) || 0);
        activeBot.shardId = parsed;
        showToast(`Shard set to ${parsed}`, findAssetId("CheckmarkLargeIcon"));
        rerender();
    }

    async function handleConfigureCustomIntents() {
        if (!activeBot) return;
        const val = await prompt({
            title: "Custom Intents Bitmask",
            message: `Leave empty for automatic detection from Application Flags (current: ${activeBot.intents ?? 0}). MessageContent=${GatewayIntentBits.MessageContent}.`,
            defaultValue: activeBot.customIntents != null ? String(activeBot.customIntents) : "",
            confirmText: "Save",
        });
        if (val == null) return;
        const trimmed = val.trim();
        if (!trimmed) {
            activeBot.customIntents = null;
            showToast("Reverted to automatic Intents", findAssetId("CheckmarkLargeIcon"));
        } else {
            const num = parseInt(trimmed, 10);
            if (!Number.isFinite(num) || num < 0) {
                Alert.alert("Invalid Bitmask", "Enter a non-negative integer bitmask or leave empty for automatic.");
                return;
            }
            activeBot.customIntents = num;
            activeBot.intents = num;
            showToast(`Custom Intents set to ${num}`, findAssetId("CheckmarkLargeIcon"));
        }
        rerender();
    }

    async function handleRefreshEmojis() {
        setLoadingEmojis(true);
        try {
            const list = await fetchApplicationEmojis(true);
            showToast(`Loaded ${list.length} Application Emoji(s)`, findAssetId("CheckmarkLargeIcon"));
        } finally {
            setLoadingEmojis(false);
            rerender();
        }
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 42 }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                {/* 1. Active Session Status */}
                <TableRowGroup title="Current Session">
                    <TableRow
                        label={botActive ? `Bot Mode Active · ${activeBot?.username ?? currentUser?.username ?? "Bot"}` : "Standard User Mode"}
                        subLabel={botActive
                            ? `${intentSummary(activeBot)}\nShard ${(activeBot?.shardId ?? 0)} / ${activeBot?.allShards ?? 1} · Intents: ${activeBot?.customIntents ?? activeBot?.intents ?? "auto"}`
                            : `Logged in as ${currentUser?.username ?? "User"} (Bot hooks idle)`}
                        icon={<Icon name={botActive ? "RobotIcon" : "UserIcon"} />}
                        trailing={<TableRowTrailingText text={botActive ? "BOT" : "USER"} />}
                    />
                    {botActive && activeBot && (
                        <>
                            <TableRow
                                label="Configure Shard ID"
                                subLabel={`Current shard: ${activeBot.shardId ?? 0} of ${activeBot.allShards ?? 1}`}
                                icon={<Icon name="SettingsIcon" />}
                                arrow
                                onPress={handleConfigureShard}
                            />
                            <TableRow
                                label="Custom Gateway Intents"
                                subLabel={activeBot.customIntents != null ? `Custom override: ${activeBot.customIntents}` : "Automatic from Developer Portal flags"}
                                icon={<Icon name="WrenchIcon" />}
                                arrow
                                onPress={handleConfigureCustomIntents}
                            />
                            <TableRow
                                label="Log Out of Bot Session"
                                subLabel="Cleanly disconnects the bot and returns to Discord login."
                                icon={<Icon name="DoorExitIcon" />}
                                onPress={async () => {
                                    if (await confirm({ title: "Log Out of Bot?", message: "Your saved Bot & User accounts remain in the Account Switcher below.", confirmText: "Log Out", destructive: true })) {
                                        await logoutBotSession();
                                        rerender();
                                    }
                                }}
                            />
                        </>
                    )}
                    {!botActive && botStore.enabled && (
                        <TableRow
                            label="Reset Stuck Bot Mode Flag"
                            icon={<Icon name="RetryIcon" />}
                            onPress={() => void deactivateBotSession()}
                        />
                    )}
                </TableRowGroup>

                {/* 2. Login with Bot Token */}
                <TableRowGroup title="Login with Bot Token">
                    <TableRow
                        label={
                            <TextInput
                                value={tokenInput}
                                defaultValue={tokenInput}
                                size="md"
                                secureTextEntry
                                placeholder="Paste Bot Token from Developer Portal…"
                                label="Bot Token"
                                onChange={(v: string) => setTokenInput(v)}
                            />
                        }
                    />
                    <TableRow
                        label="Paste Token from Clipboard"
                        icon={<Icon name="CopyIcon" />}
                        onPress={handlePasteToken}
                    />
                    <TableRow
                        label={busy ? "Validating & Connecting Bot…" : "Validate & Login as Bot"}
                        subLabel="Automatically saves your current User account so you can switch back in 1 tap."
                        icon={<Icon name="CheckmarkLargeIcon" />}
                        onPress={handleBotLogin}
                    />
                </TableRowGroup>

                {/* 3. Unified Account Switcher */}
                <TableRowGroup title={`Account Switcher (${orderedAccounts.length})`}>
                    <TableRow
                        label="Save Current Logged-in Account"
                        subLabel="Adds the active User or Bot session to the switcher list."
                        icon={<Icon name="PlusLargeIcon" />}
                        onPress={() => {
                            const snap = snapshotCurrentAccount();
                            if (snap) showToast(`Saved ${snap.username} (${snap.kind.toUpperCase()})`, findAssetId("CheckmarkLargeIcon"));
                            else showToast("No active session found to save");
                            rerender();
                        }}
                    />
                    {orderedAccounts.map(acc => {
                        const isCurrent = currentUser?.id === acc.id;
                        const uri = avatarUri(acc);
                        return (
                            <TableRow
                                key={acc.id}
                                label={`${acc.globalName || acc.username} [${acc.kind.toUpperCase()}]`}
                                subLabel={`@${acc.username} · ${acc.id}${isCurrent ? " · Active" : " · Tap to switch, hold to remove"}`}
                                icon={uri
                                    ? <Image source={{ uri }} style={{ width: 32, height: 32, borderRadius: 16 }} />
                                    : <Icon name={acc.kind === "bot" ? "RobotIcon" : "UserIcon"} />}
                                trailing={<TableRowTrailingText text={isCurrent ? "Active" : "Switch"} />}
                                onPress={async () => {
                                    if (isCurrent || busy) return;
                                    setBusy(true);
                                    try {
                                        const res = await switchToSavedAccount(acc.id);
                                        if (!res.ok) Alert.alert("Switch Failed", res.error);
                                    } finally {
                                        setBusy(false);
                                        rerender();
                                    }
                                }}
                                onLongPress={async () => {
                                    if (await confirm({
                                        title: `Remove ${acc.username}?`,
                                        message: "Removes this saved token from Distra's Account Switcher.",
                                        confirmText: "Remove",
                                        destructive: true,
                                    })) {
                                        removeSavedAccount(acc.id);
                                        showToast(`Removed ${acc.username}`);
                                        rerender();
                                    }
                                }}
                            />
                        );
                    })}
                </TableRowGroup>

                {/* 4. Bot Direct Messages */}
                {botActive && (
                    <TableRowGroup title={`Bot Direct Messages (${cachedDMs.length})`}>
                        <TableRow
                            label={
                                <TextInput
                                    value={dmUserId}
                                    defaultValue={dmUserId}
                                    size="md"
                                    placeholder="Target Discord User ID (e.g. 1056491867375673424)"
                                    label="Open DM by User ID"
                                    onChange={(v: string) => setDmUserId(v)}
                                />
                            }
                        />
                        <TableRow
                            label="Open Direct Message"
                            subLabel="Also available via /dm <user_id> or '...' on any User Profile."
                            icon={<Icon name="ChatIcon" />}
                            arrow
                            onPress={handleOpenDM}
                        />
                        {cachedDMs.map(dm => {
                            const r = dm.recipients?.[0];
                            const label = r ? (r.global_name || r.username) : `Channel ${dm.id}`;
                            return (
                                <TableRow
                                    key={dm.id}
                                    label={label}
                                    subLabel={r ? `@${r.username} · ${r.id} (hold to forget)` : dm.id}
                                    icon={<Icon name="UserIcon" />}
                                    arrow
                                    onPress={() => handleSelectCachedDM(dm.id)}
                                    onLongPress={() => {
                                        if (activeBotId) {
                                            removeCachedDMChannel(activeBotId, dm.id);
                                            showToast("Removed cached DM");
                                            rerender();
                                        }
                                    }}
                                />
                            );
                        })}
                    </TableRowGroup>
                )}

                {/* 5. Bot Tools: Embed Builder & Application Emojis */}
                {botActive && (
                    <TableRowGroup title="Bot Tools">
                        <TableRow
                            label="Open Embed & JSON Message Builder"
                            subLabel={currentChannelId
                                ? `Send rich embeds or Discohook JSON to channel ${currentChannelId}`
                                : "Open a channel first, or use the Chat Bar button / /embed command"}
                            icon={<Icon name="PencilIcon" />}
                            arrow
                            onPress={() => {
                                if (!currentChannelId) {
                                    Alert.alert("No Channel Selected", "Navigate to a text channel or DM first, or tap the Embed icon in the chat bar.");
                                    return;
                                }
                                openEmbedSheet({ channelId: currentChannelId });
                            }}
                        />
                        <TableRow
                            label={loadingEmojis ? "Refreshing Application Emojis…" : `Application Emojis (${appEmojis.length})`}
                            subLabel="Tap to refresh from Discord Developer Portal. Tap an emoji below to copy its <:name:id> tag."
                            icon={<Icon name="ReactionIcon" />}
                            onPress={handleRefreshEmojis}
                        />
                        {appEmojis.map(emoji => {
                            const tag = `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`;
                            const cdn = `https://cdn.discordapp.com/emojis/${emoji.id}.${emoji.animated ? "gif" : "png"}?size=64`;
                            return (
                                <TableRow
                                    key={emoji.id}
                                    label={`:${emoji.name}:`}
                                    subLabel={tag}
                                    icon={<Image source={{ uri: cdn }} style={{ width: 28, height: 28 }} />}
                                    trailing={<Icon name="CopyIcon" />}
                                    onPress={() => {
                                        clipboard.setString(tag);
                                        showToast(`Copied ${tag}`, findAssetId("CopyIcon"));
                                    }}
                                />
                            );
                        })}
                    </TableRowGroup>
                )}

                {/* 6. Preferences */}
                <TableRowGroup title="Bot Client Preferences">
                    <TableSwitchRow
                        label="Show 'Bot Token' Button on Login Screen"
                        subLabel="Displays a quick Bot Token login button whenever Discord is logged out."
                        icon={<Icon name="DoorEnterIcon" />}
                        value={botStore.preferences.showLoginScreenButton}
                        onValueChange={(v: boolean) => void (botStore.preferences.showLoginScreenButton = v)}
                    />
                    <TableSwitchRow
                        label="Show Embed Builder in Chat Bar"
                        subLabel="Adds a 1-tap Embed & JSON Message Builder icon to the chat input bar while in Bot Mode."
                        icon={<Icon name="PencilIcon" />}
                        value={botStore.preferences.showChatBarEmbedButton}
                        onValueChange={(v: boolean) => void (botStore.preferences.showChatBarEmbedButton = v)}
                    />
                    <TableSwitchRow
                        label="Persist Bot Direct Messages"
                        subLabel="Remembers opened and incoming DM channels across app restarts (Discord's Bot READY payload omits DMs)."
                        icon={<Icon name="ChatIcon" />}
                        value={botStore.preferences.saveDirectMessages}
                        onValueChange={(v: boolean) => void (botStore.preferences.saveDirectMessages = v)}
                    />
                    <TableSwitchRow
                        label="Unlock Nitro Perks for Bots"
                        subLabel="Enables client-side emoji picker, 20MB upload UI, and profile themes while logged into a Bot."
                        icon={<Icon name="StarIcon" />}
                        value={botStore.preferences.spoofNitroForBot}
                        onValueChange={(v: boolean) => void (botStore.preferences.spoofNitroForBot = v)}
                    />
                    <TableSwitchRow
                        label="Allow Login Without Message Content Intent"
                        subLabel="Lets bots log in even if Message Content Intent is turned off in Discord Developer Portal."
                        icon={<Icon name="ShieldIcon" />}
                        value={botStore.preferences.allowWithoutMessageContent}
                        onValueChange={(v: boolean) => void (botStore.preferences.allowWithoutMessageContent = v)}
                    />
                </TableRowGroup>

                <View style={{ paddingHorizontal: 8 }}>
                    <Text variant="text-xs/medium" color="text-muted" style={{ textAlign: "center" }}>
                        Bot hooks activate exclusively during Bot sessions. Switching back to a standard User account runs Discord unmodified.
                    </Text>
                </View>
            </Stack>
        </ScrollView>
    );
}
