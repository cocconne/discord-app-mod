// Floating "Bot Token" login pill & modal shown ONLY when Discord is logged out
// (on the Welcome / Email+Password Login screen), leaving Discord's stock login flow untouched.

import { createElement, useEffect, useReducer, useState } from "react";
import {
    ActivityIndicator,
    Modal,
    Pressable,
    ScrollView,
    Text as RNText,
    TextInput as RNTextInput,
    View,
} from "react-native";

import { useProxy } from "@/core/storage";
import { Logger } from "@/lib/logger";
import { corePatcher } from "@/lib/patcher";
import { findByProps, findByStoreName } from "@/metro";
import { clipboard, ReactNative } from "@/metro/common";

import { loginWithBotToken, switchToSavedAccount } from "./auth";
import { botStore, subscribeBotState } from "./state";

const logger = new Logger("BotLoginUI");

function isCurrentlyAuthenticated(): boolean {
    try {
        const UserStore = findByStoreName("UserStore");
        if (UserStore?.getCurrentUser?.() != null) return true;
        const AuthStore = findByStoreName("AuthenticationStore");
        if (typeof AuthStore?.isAuthenticated === "function" && AuthStore.isAuthenticated()) return true;
        const TokenManager = findByProps("getToken");
        const tok = TokenManager?.getToken?.();
        if (typeof tok === "string" && tok.length > 0 && UserStore?.getCurrentUser?.() != null) return true;
    } catch { }
    return false;
}

export function BotLoginModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
    useProxy(botStore);
    const [token, setToken] = useState("");
    const [shardText, setShardText] = useState("0");
    const [busy, setBusy] = useState(false);
    const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);

    const savedAccounts = (botStore.accountOrder ?? [])
        .map(id => botStore.accounts?.[id])
        .filter(Boolean);

    async function handlePaste() {
        try {
            const clip = await clipboard.getString();
            if (clip) setToken(clip.trim());
        } catch { }
    }

    async function handleLogin() {
        if (busy) return;
        setBusy(true);
        setStatusMsg(null);
        try {
            const shardId = Math.max(0, parseInt(shardText || "0", 10) || 0);
            const res = await loginWithBotToken(token, { shardId });
            if (!res.ok) {
                setStatusMsg({ text: res.error ?? "Login failed.", error: true });
            } else {
                setToken("");
                setStatusMsg({ text: res.warning ?? `Connected as ${res.account?.username}!`, error: false });
                setTimeout(onClose, 350);
            }
        } finally {
            setBusy(false);
        }
    }

    async function handleQuickSwitch(id: string) {
        if (busy) return;
        setBusy(true);
        setStatusMsg(null);
        try {
            const res = await switchToSavedAccount(id);
            if (!res.ok) {
                setStatusMsg({ text: res.error ?? "Switch failed.", error: true });
            } else {
                setTimeout(onClose, 250);
            }
        } finally {
            setBusy(false);
        }
    }

    return (
        <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
            <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.65)", justifyContent: "flex-end" }}>
                <View style={{
                    backgroundColor: "#1e1f22",
                    borderTopLeftRadius: 20,
                    borderTopRightRadius: 20,
                    paddingHorizontal: 18,
                    paddingTop: 18,
                    paddingBottom: 34,
                    maxHeight: "86%",
                }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
                        <RNText style={{ color: "#ffffff", fontSize: 19, fontWeight: "700" }}>
                            Login with Bot Token
                        </RNText>
                        <Pressable onPress={onClose} hitSlop={10} style={{ paddingVertical: 4, paddingHorizontal: 10, borderRadius: 8, backgroundColor: "#2b2d31" }}>
                            <RNText style={{ color: "#dbdee1", fontSize: 14, fontWeight: "600" }}>Close</RNText>
                        </Pressable>
                    </View>

                    <ScrollView keyboardShouldPersistTaps="handled">
                        <RNText style={{ color: "#b5bac1", fontSize: 13, marginBottom: 10, lineHeight: 18 }}>
                            Paste a Discord Bot Token from Discord Developer Portal. Distra automatically handles Bot REST headers, Gateway Intents, Sharding, and user-only API compatibility.
                        </RNText>

                        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
                            <RNTextInput
                                value={token}
                                onChangeText={setToken}
                                placeholder="Paste Bot Token (MT...)"
                                placeholderTextColor="#6d6f78"
                                secureTextEntry
                                autoCapitalize="none"
                                autoCorrect={false}
                                style={{
                                    flex: 1,
                                    backgroundColor: "#111214",
                                    color: "#ffffff",
                                    borderRadius: 10,
                                    paddingHorizontal: 12,
                                    paddingVertical: 11,
                                    fontSize: 14,
                                    borderWidth: 1,
                                    borderColor: "#2b2d31",
                                }}
                            />
                            <Pressable
                                onPress={handlePaste}
                                style={{
                                    backgroundColor: "#2b2d31",
                                    borderRadius: 10,
                                    paddingHorizontal: 14,
                                    justifyContent: "center",
                                    alignItems: "center",
                                }}
                            >
                                <RNText style={{ color: "#ffffff", fontWeight: "600", fontSize: 13 }}>Paste</RNText>
                            </Pressable>
                        </View>

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 14 }}>
                            <RNText style={{ color: "#b5bac1", fontSize: 13 }}>Shard ID:</RNText>
                            <RNTextInput
                                value={shardText}
                                onChangeText={setShardText}
                                keyboardType="number-pad"
                                placeholder="0"
                                placeholderTextColor="#6d6f78"
                                style={{
                                    width: 72,
                                    backgroundColor: "#111214",
                                    color: "#ffffff",
                                    borderRadius: 8,
                                    paddingHorizontal: 10,
                                    paddingVertical: 7,
                                    fontSize: 13,
                                    borderWidth: 1,
                                    borderColor: "#2b2d31",
                                }}
                            />
                            <RNText style={{ color: "#80848e", fontSize: 12, flex: 1 }}>
                                Auto-detects total shards & privileged intents
                            </RNText>
                        </View>

                        {statusMsg && (
                            <View style={{
                                backgroundColor: statusMsg.error ? "rgba(237,66,69,0.16)" : "rgba(35,165,90,0.16)",
                                borderRadius: 10,
                                padding: 11,
                                marginBottom: 12,
                                borderWidth: 1,
                                borderColor: statusMsg.error ? "#ed4245" : "#23a55a",
                            }}>
                                <RNText style={{ color: statusMsg.error ? "#ff7b7e" : "#57f287", fontSize: 13, lineHeight: 18 }}>
                                    {statusMsg.text}
                                </RNText>
                            </View>
                        )}

                        <Pressable
                            onPress={handleLogin}
                            disabled={busy}
                            style={{
                                backgroundColor: "#5865f2",
                                borderRadius: 10,
                                paddingVertical: 13,
                                alignItems: "center",
                                justifyContent: "center",
                                flexDirection: "row",
                                gap: 8,
                                opacity: busy ? 0.65 : 1,
                            }}
                        >
                            {busy && <ActivityIndicator color="#ffffff" size="small" />}
                            <RNText style={{ color: "#ffffff", fontSize: 15, fontWeight: "700" }}>
                                {busy ? "Validating Bot Token..." : "Login as Bot"}
                            </RNText>
                        </Pressable>

                        {savedAccounts.length > 0 && (
                            <View style={{ marginTop: 20 }}>
                                <RNText style={{ color: "#949ba4", fontSize: 12, fontWeight: "700", marginBottom: 8, textTransform: "uppercase" }}>
                                    Saved Accounts ({savedAccounts.length})
                                </RNText>
                                {savedAccounts.map(acc => (
                                    <Pressable
                                        key={acc.id}
                                        onPress={() => handleQuickSwitch(acc.id)}
                                        disabled={busy}
                                        style={{
                                            flexDirection: "row",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            backgroundColor: "#2b2d31",
                                            paddingVertical: 11,
                                            paddingHorizontal: 13,
                                            borderRadius: 10,
                                            marginBottom: 8,
                                        }}
                                    >
                                        <View style={{ flex: 1 }}>
                                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                                <RNText style={{ color: "#ffffff", fontSize: 15, fontWeight: "600" }}>
                                                    {acc.globalName || acc.username}
                                                </RNText>
                                                <View style={{
                                                    backgroundColor: acc.kind === "bot" ? "#5865f2" : "#3f4147",
                                                    paddingHorizontal: 6,
                                                    paddingVertical: 2,
                                                    borderRadius: 4,
                                                }}>
                                                    <RNText style={{ color: "#ffffff", fontSize: 10, fontWeight: "800" }}>
                                                        {acc.kind === "bot" ? "BOT" : "USER"}
                                                    </RNText>
                                                </View>
                                            </View>
                                            <RNText style={{ color: "#949ba4", fontSize: 12, marginTop: 2 }}>
                                                @{acc.username} · {acc.id}
                                            </RNText>
                                        </View>
                                        <RNText style={{ color: "#5865f2", fontSize: 13, fontWeight: "700" }}>Login →</RNText>
                                    </Pressable>
                                ))}
                            </View>
                        )}
                    </ScrollView>
                </View>
            </View>
        </Modal>
    );
}

function LoggedOutBotPill() {
    const [, rerender] = useReducer((x: number) => x + 1, 0);
    const [open, setOpen] = useState(false);

    useEffect(() => {
        const unsubBot = subscribeBotState(rerender);
        const UserStore = findByStoreName("UserStore");
        const AuthStore = findByStoreName("AuthenticationStore");
        UserStore?.addChangeListener?.(rerender);
        AuthStore?.addChangeListener?.(rerender);
        const timer = setInterval(rerender, 1500);
        return () => {
            unsubBot();
            UserStore?.removeChangeListener?.(rerender);
            AuthStore?.removeChangeListener?.(rerender);
            clearInterval(timer);
        };
    }, []);

    const showButton = botStore.preferences?.showLoginScreenButton !== false;
    const authenticated = isCurrentlyAuthenticated();
    if (!showButton || authenticated) {
        return open ? <BotLoginModal visible={open} onClose={() => setOpen(false)} /> : null;
    }

    return (
        <>
            <View pointerEvents="box-none" style={{ position: "absolute", top: 54, right: 16, zIndex: 9999 }}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Login with Bot Token"
                    onPress={() => setOpen(true)}
                    style={{
                        backgroundColor: "#5865f2",
                        paddingHorizontal: 14,
                        paddingVertical: 8,
                        borderRadius: 20,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        shadowColor: "#000",
                        shadowOpacity: 0.35,
                        shadowRadius: 6,
                        shadowOffset: { width: 0, height: 2 },
                        elevation: 6,
                    }}
                >
                    <RNText style={{ color: "#ffffff", fontSize: 13, fontWeight: "700" }}>
                        Bot Token
                    </RNText>
                </Pressable>
            </View>
            {open && <BotLoginModal visible={open} onClose={() => setOpen(false)} />}
        </>
    );
}

function wrapRootProvider(provider: () => React.ComponentType<any>) {
    if ((provider as any).__distraBotWrapped) return provider;
    const wrapped = () => {
        const OriginalRoot = provider();
        if (!OriginalRoot || (OriginalRoot as any).__distraBotComponent) return OriginalRoot;
        const WrappedRoot = (props: any) => (
            <View style={{ flex: 1 }}>
                {createElement(OriginalRoot, props)}
                <LoggedOutBotPill />
            </View>
        );
        (WrappedRoot as any).__distraBotComponent = true;
        return WrappedRoot;
    };
    (wrapped as any).__distraBotWrapped = true;
    return wrapped;
}

export function installLoginScreenOverlay() {
    try {
        const AppRegistry: any = ReactNative?.AppRegistry;
        if (!AppRegistry) return;

        // Wrap any already-registered root apps (Discord registers "Discord" / "main" during module 0)
        if (typeof AppRegistry.getAppKeys === "function" && typeof AppRegistry.getRunnable === "function") {
            for (const key of AppRegistry.getAppKeys()) {
                const runnable = AppRegistry.getRunnable(key);
                if (runnable && typeof runnable.componentProvider === "function") {
                    runnable.componentProvider = wrapRootProvider(runnable.componentProvider);
                } else if (typeof AppRegistry.registerComponent === "function" && typeof runnable?.run === "function") {
                    // Bridgeless React Native stores componentProvider inside registerComponent closure;
                    // wrapping registerComponent below handles future registrations.
                }
            }
        }

        if (typeof AppRegistry.registerComponent === "function") {
            corePatcher.before("registerComponent", AppRegistry, (args: any[]) => {
                if (typeof args[1] === "function") {
                    args[1] = wrapRootProvider(args[1]);
                }
            });
        }
        logger.info("Installed Bot Token login overlay");
    } catch (e) {
        logger.warn("Could not install Bot Token login overlay", e);
    }
}
