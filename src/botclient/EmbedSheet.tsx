// Native iOS Rich Embed & Discohook JSON Message Builder (send new messages or edit existing Bot messages).

import { useState } from "react";
import {
    ActivityIndicator,
    Alert,
    Pressable,
    ScrollView,
    Switch,
    Text as RNText,
    TextInput as RNTextInput,
    View,
} from "react-native";

import { findAssetId } from "@/lib/assets";
import { findByProps } from "@/metro";
import { clipboard } from "@/metro/common";
import { ActionSheet } from "@/ui/components";
import { showToast } from "@/ui/toasts";

import { botFetchJson } from "./api";
import { getSavedBotAccount } from "./state";

export interface EmbedFieldDraft {
    name: string;
    value: string;
    inline: boolean;
}

export interface EmbedSheetProps {
    channelId: string;
    /** Present when editing an existing message sent by the active Bot. */
    messageId?: string;
    initialMessage?: {
        content?: string;
        embeds?: any[];
    };
}

const COLOR_SWATCHES = ["#5865F2", "#57F287", "#FEE75C", "#EB459E", "#ED4245", "#00B0F4", "#FFFFFF"];

const sheets = () => findByProps("openLazy", "hideActionSheet");

function intToHexColor(color?: number | null): string {
    if (typeof color !== "number" || !Number.isFinite(color)) return "#5865F2";
    return `#${(color & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}

function parseHexColor(hex: string): number | undefined {
    const clean = hex.trim().replace(/^#/, "");
    if (!clean) return undefined;
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return undefined;
    return parseInt(clean, 16);
}

function FieldInput({
    label,
    value,
    onChange,
    placeholder,
    multiline = false,
}: {
    label: string;
    value: string;
    onChange: (v: string) => void;
    placeholder?: string;
    multiline?: boolean;
}) {
    return (
        <View style={{ marginBottom: 10 }}>
            <RNText style={{ color: "#b5bac1", fontSize: 12, fontWeight: "700", marginBottom: 4 }}>{label}</RNText>
            <RNTextInput
                value={value}
                onChangeText={onChange}
                placeholder={placeholder}
                placeholderTextColor="#6d6f78"
                multiline={multiline}
                style={{
                    backgroundColor: "#111214",
                    color: "#ffffff",
                    borderRadius: 9,
                    paddingHorizontal: 11,
                    paddingVertical: multiline ? 10 : 8,
                    minHeight: multiline ? 72 : undefined,
                    textAlignVertical: multiline ? "top" : "center",
                    fontSize: 13,
                    borderWidth: 1,
                    borderColor: "#2b2d31",
                }}
            />
        </View>
    );
}

function EmbedSheet({ channelId, messageId, initialMessage }: EmbedSheetProps) {
    const firstEmbed = initialMessage?.embeds?.[0] ?? {};

    const [mode, setMode] = useState<"visual" | "json">("visual");
    const [content, setContent] = useState(initialMessage?.content ?? "");
    const [title, setTitle] = useState(firstEmbed.title ?? "");
    const [url, setUrl] = useState(firstEmbed.url ?? "");
    const [description, setDescription] = useState(firstEmbed.description ?? "");
    const [colorHex, setColorHex] = useState(intToHexColor(firstEmbed.color));
    const [authorName, setAuthorName] = useState(firstEmbed.author?.name ?? "");
    const [authorIcon, setAuthorIcon] = useState(firstEmbed.author?.icon_url ?? "");
    const [thumbnailUrl, setThumbnailUrl] = useState(firstEmbed.thumbnail?.url ?? "");
    const [imageUrl, setImageUrl] = useState(firstEmbed.image?.url ?? "");
    const [footerText, setFooterText] = useState(firstEmbed.footer?.text ?? "");
    const [includeTimestamp, setIncludeTimestamp] = useState(Boolean(firstEmbed.timestamp));
    const [fields, setFields] = useState<EmbedFieldDraft[]>(
        Array.isArray(firstEmbed.fields)
            ? firstEmbed.fields.map((f: any) => ({
                name: String(f.name ?? ""),
                value: String(f.value ?? ""),
                inline: Boolean(f.inline),
            }))
            : [],
    );

    const buildPayloadFromVisual = () => {
        const embed: Record<string, any> = {};
        if (title.trim()) embed.title = title.trim();
        if (url.trim()) embed.url = url.trim();
        if (description.trim()) embed.description = description.trim();
        const parsedColor = parseHexColor(colorHex);
        if (parsedColor !== undefined) embed.color = parsedColor;
        if (authorName.trim()) {
            embed.author = {
                name: authorName.trim(),
                ...(authorIcon.trim() ? { icon_url: authorIcon.trim() } : {}),
            };
        }
        if (thumbnailUrl.trim()) embed.thumbnail = { url: thumbnailUrl.trim() };
        if (imageUrl.trim()) embed.image = { url: imageUrl.trim() };
        if (footerText.trim()) embed.footer = { text: footerText.trim() };
        if (includeTimestamp) embed.timestamp = new Date().toISOString();

        const validFields = fields
            .filter(f => f.name.trim() && f.value.trim())
            .map(f => ({ name: f.name.trim(), value: f.value.trim(), inline: f.inline }));
        if (validFields.length) embed.fields = validFields;

        const hasEmbed = Object.keys(embed).length > 0;
        return {
            content: content.trim() || (messageId ? "" : undefined),
            embeds: hasEmbed ? [embed] : [],
        };
    };

    const [jsonText, setJsonText] = useState(() =>
        JSON.stringify(
            initialMessage
                ? { content: initialMessage.content ?? "", embeds: initialMessage.embeds ?? [] }
                : { content: "", embeds: [{ title: "Hello from Discoc BotClient", description: "Sent from iOS!", color: 5793266 }] },
            null,
            2,
        ),
    );
    const [sending, setSending] = useState(false);

    function switchMode(next: "visual" | "json") {
        if (next === "json" && mode === "visual") {
            setJsonText(JSON.stringify(buildPayloadFromVisual(), null, 2));
        } else if (next === "visual" && mode === "json") {
            try {
                const parsed = JSON.parse(jsonText);
                if (typeof parsed.content === "string") setContent(parsed.content);
                const e = parsed.embeds?.[0];
                if (e && typeof e === "object") {
                    setTitle(e.title ?? "");
                    setUrl(e.url ?? "");
                    setDescription(e.description ?? "");
                    if (typeof e.color === "number") setColorHex(intToHexColor(e.color));
                    setAuthorName(e.author?.name ?? "");
                    setAuthorIcon(e.author?.icon_url ?? "");
                    setThumbnailUrl(e.thumbnail?.url ?? "");
                    setImageUrl(e.image?.url ?? "");
                    setFooterText(e.footer?.text ?? "");
                    setIncludeTimestamp(Boolean(e.timestamp));
                    if (Array.isArray(e.fields)) {
                        setFields(e.fields.map((f: any) => ({ name: String(f.name ?? ""), value: String(f.value ?? ""), inline: Boolean(f.inline) })));
                    }
                }
            } catch { }
        }
        setMode(next);
    }

    async function handleSubmit() {
        if (sending) return;
        const bot = getSavedBotAccount();
        if (!bot?.token) {
            Alert.alert("Bot Mode Inactive", "Log into a Bot account first to send rich embeds.");
            return;
        }

        let payload: Record<string, any>;
        if (mode === "json") {
            try {
                const parsed = JSON.parse(jsonText);
                // Support Discohook `{ backups: [{ messages: [{ data: ... }] }] }` or `{ messages: [{ data }] }` or direct message payload
                payload = parsed?.messages?.[0]?.data ?? parsed?.backups?.[0]?.messages?.[0]?.data ?? parsed;
            } catch (e: any) {
                Alert.alert("Invalid JSON", e?.message ?? "Could not parse JSON payload.");
                return;
            }
        } else {
            payload = buildPayloadFromVisual();
        }

        if (!payload.content && (!Array.isArray(payload.embeds) || payload.embeds.length === 0) && !payload.components) {
            Alert.alert("Empty Message", "Add message text or at least one embed field before sending.");
            return;
        }

        setSending(true);
        try {
            const endpoint = messageId
                ? `/channels/${channelId}/messages/${messageId}`
                : `/channels/${channelId}/messages`;
            const method = messageId ? "PATCH" : "POST";
            const res = await botFetchJson<any>(endpoint, bot.token, { method, body: payload });
            if (!res.ok) {
                const detail = res.data?.errors
                    ? `${res.data.message}\n${JSON.stringify(res.data.errors, null, 2)}`
                    : (res.data?.message ?? `HTTP ${res.status}`);
                Alert.alert("Discord API Error", detail);
                return;
            }
            sheets()?.hideActionSheet?.();
            showToast(messageId ? "Bot message updated!" : "Embed sent!", findAssetId("CheckmarkLargeIcon"));
        } finally {
            setSending(false);
        }
    }

    return (
        <ActionSheet>
            <ScrollView style={{ maxHeight: 580 }} keyboardShouldPersistTaps="handled">
                <View style={{ paddingHorizontal: 14, paddingBottom: 24 }}>
                    <RNText style={{ color: "#ffffff", fontSize: 18, fontWeight: "700", marginBottom: 12, textAlign: "center" }}>
                        {messageId ? "Edit Bot Message & Embed" : "Bot Embed & JSON Builder"}
                    </RNText>

                    {/* Mode Switcher */}
                    <View style={{ flexDirection: "row", backgroundColor: "#111214", borderRadius: 10, padding: 3, marginBottom: 14 }}>
                        {(["visual", "json"] as const).map(tab => (
                            <Pressable
                                key={tab}
                                onPress={() => switchMode(tab)}
                                style={{
                                    flex: 1,
                                    paddingVertical: 8,
                                    borderRadius: 8,
                                    alignItems: "center",
                                    backgroundColor: mode === tab ? "#5865f2" : "transparent",
                                }}
                            >
                                <RNText style={{ color: "#ffffff", fontSize: 13, fontWeight: "700" }}>
                                    {tab === "visual" ? "Visual Builder" : "Discohook / Raw JSON"}
                                </RNText>
                            </Pressable>
                        ))}
                    </View>

                    {mode === "visual" ? (
                        <>
                            <FieldInput label="MESSAGE CONTENT (OPTIONAL)" value={content} onChange={setContent} placeholder="Plain text above the embed…" multiline />
                            <FieldInput label="EMBED TITLE" value={title} onChange={setTitle} placeholder="Announcement / Title" />
                            <FieldInput label="EMBED DESCRIPTION" value={description} onChange={setDescription} placeholder="Supports **Markdown**, links, and `<:emoji:id>`…" multiline />

                            {/* Color Picker Row */}
                            <View style={{ marginBottom: 12 }}>
                                <RNText style={{ color: "#b5bac1", fontSize: 12, fontWeight: "700", marginBottom: 6 }}>EMBED ACCENT COLOR</RNText>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                    <RNTextInput
                                        value={colorHex}
                                        onChangeText={setColorHex}
                                        placeholder="#5865F2"
                                        placeholderTextColor="#6d6f78"
                                        autoCapitalize="characters"
                                        style={{
                                            width: 96,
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
                                    {COLOR_SWATCHES.map(swatch => (
                                        <Pressable
                                            key={swatch}
                                            onPress={() => setColorHex(swatch)}
                                            style={{
                                                width: 26,
                                                height: 26,
                                                borderRadius: 13,
                                                backgroundColor: swatch,
                                                borderWidth: colorHex.toUpperCase() === swatch ? 2.5 : 1,
                                                borderColor: colorHex.toUpperCase() === swatch ? "#ffffff" : "#2b2d31",
                                            }}
                                        />
                                    ))}
                                </View>
                            </View>

                            <FieldInput label="TITLE LINK URL (OPTIONAL)" value={url} onChange={setUrl} placeholder="https://…" />
                            <FieldInput label="AUTHOR NAME" value={authorName} onChange={setAuthorName} placeholder="Author header" />
                            <FieldInput label="AUTHOR ICON URL" value={authorIcon} onChange={setAuthorIcon} placeholder="https://…/avatar.png" />
                            <FieldInput label="THUMBNAIL URL" value={thumbnailUrl} onChange={setThumbnailUrl} placeholder="https://…/thumb.png" />
                            <FieldInput label="LARGE IMAGE URL" value={imageUrl} onChange={setImageUrl} placeholder="https://…/banner.png" />
                            <FieldInput label="FOOTER TEXT" value={footerText} onChange={setFooterText} placeholder="Footer note" />

                            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginVertical: 8 }}>
                                <RNText style={{ color: "#dbdee1", fontSize: 14, fontWeight: "600" }}>Include Current Timestamp</RNText>
                                <Switch value={includeTimestamp} onValueChange={setIncludeTimestamp} />
                            </View>

                            {/* Embed Fields */}
                            <View style={{ marginTop: 8, marginBottom: 14 }}>
                                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                                    <RNText style={{ color: "#b5bac1", fontSize: 12, fontWeight: "700" }}>
                                        FIELDS ({fields.length}/25)
                                    </RNText>
                                    <Pressable
                                        onPress={() => fields.length < 25 && setFields([...fields, { name: "", value: "", inline: false }])}
                                        style={{ backgroundColor: "#2b2d31", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6 }}
                                    >
                                        <RNText style={{ color: "#ffffff", fontSize: 12, fontWeight: "600" }}>+ Add Field</RNText>
                                    </Pressable>
                                </View>
                                {fields.map((field, idx) => (
                                    <View key={idx} style={{ backgroundColor: "#2b2d31", borderRadius: 10, padding: 10, marginBottom: 8 }}>
                                        <FieldInput
                                            label={`FIELD #${idx + 1} NAME`}
                                            value={field.name}
                                            onChange={v => {
                                                const copy = fields.slice();
                                                copy[idx] = { ...copy[idx], name: v };
                                                setFields(copy);
                                            }}
                                            placeholder="Field title"
                                        />
                                        <FieldInput
                                            label="VALUE"
                                            value={field.value}
                                            onChange={v => {
                                                const copy = fields.slice();
                                                copy[idx] = { ...copy[idx], value: v };
                                                setFields(copy);
                                            }}
                                            placeholder="Field content"
                                            multiline
                                        />
                                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                                                <RNText style={{ color: "#dbdee1", fontSize: 13 }}>Inline</RNText>
                                                <Switch
                                                    value={field.inline}
                                                    onValueChange={v => {
                                                        const copy = fields.slice();
                                                        copy[idx] = { ...copy[idx], inline: v };
                                                        setFields(copy);
                                                    }}
                                                />
                                            </View>
                                            <Pressable
                                                onPress={() => setFields(fields.filter((_, i) => i !== idx))}
                                                style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: "rgba(237,66,69,0.2)" }}
                                            >
                                                <RNText style={{ color: "#ff7b7e", fontSize: 12, fontWeight: "600" }}>Remove</RNText>
                                            </Pressable>
                                        </View>
                                    </View>
                                ))}
                            </View>
                        </>
                    ) : (
                        <View style={{ marginBottom: 14 }}>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 8 }}>
                                <RNText style={{ color: "#b5bac1", fontSize: 12, fontWeight: "700" }}>
                                    MESSAGE / DISCOHOOK JSON PAYLOAD
                                </RNText>
                                <View style={{ flexDirection: "row", gap: 8 }}>
                                    <Pressable
                                        onPress={async () => {
                                            const clip = await clipboard.getString();
                                            if (clip) setJsonText(clip);
                                        }}
                                        style={{ backgroundColor: "#2b2d31", paddingHorizontal: 9, paddingVertical: 4, borderRadius: 6 }}
                                    >
                                        <RNText style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>Paste</RNText>
                                    </Pressable>
                                    <Pressable
                                        onPress={() => {
                                            clipboard.setString(jsonText);
                                            showToast("Copied JSON", findAssetId("CopyIcon"));
                                        }}
                                        style={{ backgroundColor: "#2b2d31", paddingHorizontal: 9, paddingVertical: 4, borderRadius: 6 }}
                                    >
                                        <RNText style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>Copy</RNText>
                                    </Pressable>
                                </View>
                            </View>
                            <RNTextInput
                                value={jsonText}
                                onChangeText={setJsonText}
                                multiline
                                autoCapitalize="none"
                                autoCorrect={false}
                                style={{
                                    backgroundColor: "#111214",
                                    color: "#dbdee1",
                                    fontFamily: "Menlo",
                                    fontSize: 12,
                                    borderRadius: 10,
                                    padding: 12,
                                    minHeight: 240,
                                    textAlignVertical: "top",
                                    borderWidth: 1,
                                    borderColor: "#2b2d31",
                                }}
                            />
                        </View>
                    )}

                    <Pressable
                        onPress={handleSubmit}
                        disabled={sending}
                        style={{
                            backgroundColor: "#5865f2",
                            borderRadius: 10,
                            paddingVertical: 13,
                            alignItems: "center",
                            justifyContent: "center",
                            flexDirection: "row",
                            gap: 8,
                            opacity: sending ? 0.65 : 1,
                        }}
                    >
                        {sending && <ActivityIndicator color="#ffffff" size="small" />}
                        <RNText style={{ color: "#ffffff", fontSize: 15, fontWeight: "700" }}>
                            {sending ? "Sending…" : messageId ? "Save Message Changes" : "Send Bot Message"}
                        </RNText>
                    </Pressable>
                </View>
            </ScrollView>
        </ActionSheet>
    );
}

export function openEmbedSheet(props: EmbedSheetProps) {
    sheets()?.openLazy?.(Promise.resolve({ default: EmbedSheet }), "DistraBotEmbedSheet", props);
}
