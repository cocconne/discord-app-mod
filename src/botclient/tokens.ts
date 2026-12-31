// Pure JS token & base64 helpers (safe in Hermes before any React Native polyfills run).

import {
    ALL_GATEWAY_INTENTS,
    ApplicationFlags,
    GatewayIntentBits,
    UNPRIVILEGED_GATEWAY_INTENTS,
} from "./types";

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function decodeBase64Ascii(input: string): string | null {
    const clean = input.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    if (!clean.length) return null;
    let buffer = 0;
    let bits = 0;
    let out = "";
    for (let i = 0; i < clean.length; i++) {
        const val = B64_CHARS.indexOf(clean.charAt(i));
        if (val === -1) return null;
        buffer = (buffer << 6) | val;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out += String.fromCharCode((buffer >> bits) & 0xff);
        }
    }
    return out;
}

export function encodeBase64Ascii(input: string): string {
    let out = "";
    let i = 0;
    while (i < input.length) {
        const a = input.charCodeAt(i++) & 0xff;
        const hasB = i < input.length;
        const b = hasB ? input.charCodeAt(i++) & 0xff : 0;
        const hasC = i < input.length;
        const c = hasC ? input.charCodeAt(i++) & 0xff : 0;
        const triple = (a << 16) | (b << 8) | c;
        out += B64_CHARS.charAt((triple >> 18) & 0x3f);
        out += B64_CHARS.charAt((triple >> 12) & 0x3f);
        out += hasB ? B64_CHARS.charAt((triple >> 6) & 0x3f) : "=";
        out += hasC ? B64_CHARS.charAt(triple & 0x3f) : "=";
    }
    return out;
}

/** Strips quotes, whitespace, and any leading `Bot ` prefix from a token string. */
export function normalizeBotToken(raw: string): string {
    if (typeof raw !== "string") return "";
    return raw
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .trim()
        .replace(/^Bot\s+/i, "")
        .trim();
}

/** Extracts the numeric Discord Snowflake ID from the first segment of a User or Bot token. */
export function extractIdFromToken(tokenOrHeader: string | null | undefined): string | null {
    if (typeof tokenOrHeader !== "string" || !tokenOrHeader) return null;
    const trimmed = tokenOrHeader.trim();
    if (/^Bearer\s+/i.test(trimmed)) return null;
    const raw = normalizeBotToken(trimmed);
    const dotIndex = raw.indexOf(".");
    if (dotIndex <= 0) return null;
    const decoded = decodeBase64Ascii(raw.slice(0, dotIndex));
    if (!decoded || !/^[1-9]\d{14,20}$/.test(decoded)) return null;
    return decoded;
}

/** Basic structural check for a 3-part Discord token (`<base64id>.<timestamp>.<hmac>`). */
export function isPlausibleDiscordToken(token: string): boolean {
    const clean = normalizeBotToken(token);
    const parts = clean.split(".");
    if (parts.length !== 3) return false;
    if (!parts[1] || parts[1].length < 4 || !parts[2] || parts[2].length < 16) return false;
    return extractIdFromToken(clean) !== null;
}

/** Validates a numeric Discord Snowflake ID (17-20 digits, <= uint64 max). */
export function parseSnowflakeId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim().replace(/^<@!?(\d+)>$/, "$1");
    if (!/^[1-9]\d{16,19}$/.test(id)) return null;
    try {
        if (BigInt(id) > BigInt("18446744073709551615")) return null;
    } catch {
        return null;
    }
    return id;
}

/** Computes valid Gateway Intents from Discord's `/applications/@me` `flags` bitfield. */
export function computeIntentsFromApplicationFlags(flags = 0): {
    intents: number;
    missingPresences: boolean;
    missingGuildMembers: boolean;
    missingMessageContent: boolean;
} {
    let intents = UNPRIVILEGED_GATEWAY_INTENTS;
    const hasPresences = Boolean(flags & (ApplicationFlags.GatewayPresence | ApplicationFlags.GatewayPresenceLimited));
    const hasMembers = Boolean(flags & (ApplicationFlags.GatewayGuildMembers | ApplicationFlags.GatewayGuildMembersLimited));
    const hasMessageContent = Boolean(flags & (ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited));

    if (hasPresences) intents |= GatewayIntentBits.GuildPresences;
    if (hasMembers) intents |= GatewayIntentBits.GuildMembers;
    if (hasMessageContent) intents |= GatewayIntentBits.MessageContent;

    return {
        intents: intents & ALL_GATEWAY_INTENTS,
        missingPresences: !hasPresences,
        missingGuildMembers: !hasMembers,
        missingMessageContent: !hasMessageContent,
    };
}
