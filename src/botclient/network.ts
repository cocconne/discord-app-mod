// Early XMLHttpRequest & fetch interceptor for Bot Mode.
//
// Installed in `src/entry.ts` BEFORE Discord's bundle runs so superagent / RestAPI
// captures our patched XHR/fetch. Strictly no-ops whenever a request is NOT a Bot
// request, so normal User accounts and third-party plugins are 100% unaffected.

import {
    BOT_USER_AGENT,
    botRuntime,
    getActiveBotId,
    getActiveBotToken,
    isBotAuthorization,
    isBotModeActive,
} from "./early";
import { encodeBase64Ascii, extractIdFromToken, normalizeBotToken } from "./tokens";

export const BYPASS_FETCH_SYMBOL = Symbol.for("distra.botclient.rawFetch");

interface MockResponse {
    status: number;
    body: unknown;
}

interface ParsedQuery {
    get(key: string): string | null;
}

function parseQueryString(query: string): ParsedQuery {
    const map = new Map<string, string>();
    if (query) {
        for (const pair of query.split("&")) {
            if (!pair) continue;
            const eq = pair.indexOf("=");
            const rawK = eq >= 0 ? pair.slice(0, eq) : pair;
            const rawV = eq >= 0 ? pair.slice(eq + 1) : "";
            try {
                const k = decodeURIComponent(rawK.replace(/\+/g, " "));
                const v = decodeURIComponent(rawV.replace(/\+/g, " "));
                if (!map.has(k)) map.set(k, v);
            } catch { }
        }
    }
    return { get: (k: string) => map.get(k) ?? null };
}

interface ParsedDiscordRoute {
    apiPath: string;
    searchParams: ParsedQuery;
    fullUrl: string;
}

function parseDiscordApiUrl(rawUrl: string): ParsedDiscordRoute | null {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
        let host = "discord.com";
        let pathAndQuery = rawUrl;
        if (/^https?:\/\//i.test(rawUrl)) {
            const match = rawUrl.match(/^https?:\/\/([^/?#]+)([^#]*)/i);
            if (!match) return null;
            host = match[1].toLowerCase();
            pathAndQuery = match[2] || "/";
        }
        const isDiscordHost =
            host === "discord.com" ||
            host === "canary.discord.com" ||
            host === "ptb.discord.com" ||
            host === "discordapp.com";
        if (!isDiscordHost) return null;

        const qIdx = pathAndQuery.indexOf("?");
        const pathname = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
        const query = qIdx >= 0 ? pathAndQuery.slice(qIdx + 1) : "";

        const apiMatch = pathname.match(/^\/api(?:\/v\d+)?(\/.*)$/i);
        if (!apiMatch) return null;

        return {
            apiPath: decodeURIComponent(apiMatch[1]),
            searchParams: parseQueryString(query),
            fullUrl: rawUrl,
        };
    } catch {
        return null;
    }
}

/** Never intercept user credential authentication flows so normal email/password login always works. */
function isUserCredentialAuthRoute(apiPath: string): boolean {
    return (
        apiPath.startsWith("/auth/login") ||
        apiPath.startsWith("/auth/mfa") ||
        apiPath.startsWith("/auth/register") ||
        apiPath.startsWith("/auth/forgot") ||
        apiPath.startsWith("/auth/verify") ||
        apiPath.startsWith("/auth/handoff") ||
        apiPath.startsWith("/auth/remote-auth")
    );
}

function resolveBotTokenForRequest(explicitAuthHeader?: string | null): string | null {
    if (explicitAuthHeader) {
        if (isBotAuthorization(explicitAuthHeader)) {
            return normalizeBotToken(explicitAuthHeader);
        }
        return null;
    }
    if (isBotModeActive()) {
        const tok = getActiveBotToken();
        if (tok) return normalizeBotToken(tok);
    }
    return null;
}

function readProtoEarlyOrSaved(botId: string, slot: "1" | "2"): string {
    const map = slot === "1" ? botRuntime.settingsProto1 : botRuntime.settingsProto2;
    return map.get(botId) ?? "";
}

function writeProtoEarlyAndPersist(botId: string, slot: "1" | "2", value: string) {
    const map = slot === "1" ? botRuntime.settingsProto1 : botRuntime.settingsProto2;
    map.set(botId, value);
    try {
        require("./state").setSettingsProto(botId, slot, value);
    } catch { }
}

function isAsyncCompositeRoute(method: string, apiPath: string): boolean {
    const upper = method.toUpperCase();
    if (upper === "POST" && /^\/channels\/\d+\/post-data$/.test(apiPath)) return true;
    if (upper !== "GET") return false;
    return (
        /^\/users\/[^/]+\/profile$/.test(apiPath) ||
        /^\/channels\/\d+\/threads\/search$/.test(apiPath) ||
        /^\/(?:channels|guilds)\/\d+\/messages\/search$/.test(apiPath) ||
        apiPath === "/users/@me/emojis"
    );
}

/** Synchronous mock resolver for user-only endpoints so normal XHRs (like file uploads) never defer `origSend`. */
function resolveSyncBotMockRoute(
    method: string,
    route: ParsedDiscordRoute,
    botToken: string,
    requestBody?: string | null,
): MockResponse | null {
    const path = route.apiPath;
    const upper = method.toUpperCase();
    const botId = extractIdFromToken(botToken) ?? getActiveBotId() ?? "0";

    // 1. Logout: bots get 20001 on POST /auth/logout, which traps the user inside the session!
    if (path === "/auth/logout") {
        return { status: 204, body: "" };
    }

    // 2. Active sessions list
    if (path === "/auth/sessions") {
        return {
            status: 200,
            body: {
                user_sessions: [
                    {
                        id_hash: encodeBase64Ascii("Discoc-iOS/BotClient"),
                        approx_last_used_time: new Date().toISOString(),
                        client_info: { os: "iOS", platform: "Discoc BotClient", location: "Discoc iOS" },
                    },
                ],
            },
        };
    }

    // 3. Settings Protobuf (/users/@me/settings-proto/1 and /2)
    const protoMatch = path.match(/^\/users\/@me\/settings-proto\/([12])$/);
    if (protoMatch) {
        const slot = protoMatch[1] as "1" | "2";
        if (upper === "GET") {
            return { status: 200, body: { settings: readProtoEarlyOrSaved(botId, slot) } };
        }
        if (upper === "PATCH" || upper === "PUT" || upper === "POST") {
            let incoming = readProtoEarlyOrSaved(botId, slot);
            if (requestBody) {
                try {
                    const parsed = JSON.parse(requestBody);
                    if (typeof parsed?.settings === "string") {
                        incoming = parsed.settings;
                        writeProtoEarlyAndPersist(botId, slot, incoming);
                    }
                } catch { }
            }
            return { status: 200, body: { settings: incoming } };
        }
    }

    // 3b. Capture Read States (/channels/:id/messages/:mid/ack and /read-states/ack-bulk) so read channels persist across reloads!
    const singleAckMatch = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/ack$/);
    if (singleAckMatch && upper === "POST") {
        try {
            require("./state").saveBotReadState(botId, singleAckMatch[1], singleAckMatch[2]);
        } catch { }
        return { status: 200, body: { token: null } };
    }
    if (path === "/read-states/ack-bulk" && upper === "POST") {
        if (requestBody) {
            try {
                const parsed = JSON.parse(requestBody);
                const list = Array.isArray(parsed?.read_states) ? parsed.read_states : [];
                const { saveBotReadState } = require("./state");
                for (const item of list) {
                    if (item?.channel_id && item?.message_id) {
                        saveBotReadState(botId, String(item.channel_id), String(item.message_id));
                    }
                }
            } catch { }
        }
        return { status: 204, body: "" };
    }

    // 4. Static user-only endpoints that return 20001 for bots
    if (
        path === "/users/@me/relationships" ||
        path === "/users/@me/connections" ||
        path === "/users/@me/entitlements" ||
        path === "/users/@me/entitlements/gifts" ||
        path === "/users/@me/avatars" ||
        path === "/users/@me/collectibles-purchases" ||
        path === "/users/@me/mentions" ||
        path === "/users/@me/billing/payment-sources" ||
        path === "/users/@me/billing/payments" ||
        path === "/users/@me/billing/subscriptions" ||
        path === "/users/@me/guilds/premium/subscriptions" ||
        path === "/users/@me/guilds/premium/subscription-slots" ||
        path.startsWith("/outbound-promotions") ||
        path.endsWith("/entitlements")
    ) {
        return { status: 200, body: [] };
    }

    if (path === "/users/@me/affinities/users") {
        return { status: 200, body: { user_affinities: [], inverse_user_affinities: [] } };
    }
    if (path === "/users/@me/affinities/guilds") {
        return { status: 200, body: { guild_affinities: [] } };
    }
    if (path.startsWith("/quests")) {
        return { status: 200, body: { quests: [], excluded_quests: [] } };
    }
    if (path === "/users/@me/billing/country-code" || path === "/auth/location-metadata") {
        return { status: 200, body: { country_code: "US" } };
    }
    if (path === "/users/@me/mfa/webauthn/credentials") {
        return { status: 200, body: [] };
    }
    if (path === "/users/@me/saved-messages") {
        return { status: 200, body: { results: [] } };
    }
    if (path === "/users/@me/notification-center/items") {
        return { status: 200, body: { items: [], cursor: null, has_more: false } };
    }

    const emptyObjectFragments = [
        "/science",
        "/read-states/ack-bulk",
        "/ack",
        "/users/@me/devices",
        "/users/@me/notes",
        "/users/@me/settings",
        "/users/@me/consent",
        "/users/@me/harvest",
        "/users/@me/survey",
        "/users/@me/email-settings",
        "/users/@me/custom-themes",
        "/users/@me/library",
        "/users/@me/virtual-currency",
        "/users/@me/referrals",
        "/users/@me/program-rewards",
        "/users/@me/meaningfully-online",
        "/users/@me/Disable",
        "/users/@me/disable",
        "/users/@me/delete",
        "/users/@me/phone",
        "/users/@me/mfa",
        "/explicit-media",
        "/member-verification",
        "/interaction-data",
        "/cdn-cgi/challenge-platform",
        "/auth/conditional/",
        "/safety-hub/",
        "/family-center/",
        "/content-inventory/",
        "/collectibles-",
        "/premium-marketing",
        "/hypesquad",
        "/messages-log/",
    ];
    for (const frag of emptyObjectFragments) {
        if (path.includes(frag)) {
            return { status: 200, body: {} };
        }
    }

    return null;
}

/**
 * Resolves async composite user-only endpoints (`/profile`, `/threads/search`, `/messages/search`, `/users/@me/emojis`).
 */
async function resolveBotMockOrCompositeRoute(
    method: string,
    route: ParsedDiscordRoute,
    botToken: string,
    requestBody?: string | null,
): Promise<MockResponse | null> {
    const syncMock = resolveSyncBotMockRoute(method, route, botToken, requestBody);
    if (syncMock) return syncMock;

    const path = route.apiPath;
    const upper = method.toUpperCase();
    const botId = extractIdFromToken(botToken) ?? getActiveBotId() ?? "0";

    const profileMatch = path.match(/^\/users\/([^/]+)\/profile$/);
    if (profileMatch && upper === "GET") {
        const { synthesizeUserProfile } = require("./api");
        const profile = await synthesizeUserProfile(
            profileMatch[1],
            route.searchParams.get("guild_id"),
            botToken,
        );
        return { status: 200, body: profile };
    }

    const postDataMatch = path.match(/^\/channels\/(\d+)\/post-data$/);
    if (postDataMatch && upper === "POST") {
        let ids: string[] = [];
        if (requestBody) {
            try {
                const parsed = JSON.parse(requestBody);
                if (Array.isArray(parsed?.thread_ids)) ids = parsed.thread_ids.map(String);
            } catch { }
        }
        const { fetchForumPostData } = require("./api");
        const threads = await fetchForumPostData(ids, botToken);
        return { status: 200, body: { threads } };
    }

    const threadSearchMatch = path.match(/^\/channels\/(\d+)\/threads\/search$/);
    if (threadSearchMatch && upper === "GET") {
        const { synthesizeThreadsSearch } = require("./api");
        const data = await synthesizeThreadsSearch(threadSearchMatch[1], route.searchParams, botToken);
        return { status: 200, body: data };
    }

    const chanSearchMatch = path.match(/^\/channels\/(\d+)\/messages\/search$/);
    if (chanSearchMatch && upper === "GET") {
        const { synthesizeMessagesSearch } = require("./api");
        const data = await synthesizeMessagesSearch(chanSearchMatch[1], route.searchParams, botToken);
        return { status: 200, body: data };
    }
    const guildSearchMatch = path.match(/^\/guilds\/(\d+)\/messages\/search$/);
    if (guildSearchMatch && upper === "GET") {
        const { synthesizeMessagesSearch } = require("./api");
        const data = await synthesizeMessagesSearch(null, route.searchParams, botToken);
        return { status: 200, body: data };
    }

    if (path === "/users/@me/emojis" && upper === "GET") {
        const appId = botRuntime.appIdsByBotId.get(botId) || botId;
        const rawFetch = (globalThis as any)[BYPASS_FETCH_SYMBOL] ?? globalThis.fetch;
        try {
            const r = await rawFetch(`https://discord.com/api/v10/applications/${appId}/emojis`, {
                headers: { Authorization: `Bot ${botToken}`, "User-Agent": BOT_USER_AGENT },
            });
            const j = await r.json();
            return { status: 200, body: Array.isArray(j?.items) ? j.items : [] };
        } catch {
            return { status: 200, body: [] };
        }
    }

    return null;
}

function extractHeadersMap(headersInit: any): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    if (!headersInit) return out;
    if (typeof headersInit.forEach === "function") {
        headersInit.forEach((value: string, key: string) => {
            out[String(key).toLowerCase()] = String(value);
        });
    } else if (Array.isArray(headersInit)) {
        for (const entry of headersInit) {
            if (Array.isArray(entry) && entry.length >= 2) {
                out[String(entry[0]).toLowerCase()] = String(entry[1]);
            }
        }
    } else if (typeof headersInit === "object") {
        for (const [k, v] of Object.entries(headersInit)) {
            if (v != null) out[k.toLowerCase()] = String(v);
        }
    }
    return out;
}

function buildMockFetchResponse(status: number, payload: string | null): Response {
    if (typeof Response === "function") {
        return new Response(payload, {
            status,
            headers: { "content-type": "application/json" },
        });
    }
    const bodyText = payload ?? "";
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 204 ? "No Content" : "OK",
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
        text: async () => bodyText,
        json: async () => (bodyText ? JSON.parse(bodyText) : null),
    } as unknown as Response;
}

const STRIPPED_HEADERS = new Set(["cookie", "origin", "referer"]);

let installed = false;

export function installEarlyBotNetworkHooks() {
    if (installed) return;
    installed = true;

    // 1. Patch global fetch (preserving unpatched fetch for botFetchJson)
    if (typeof globalThis.fetch === "function" && !(globalThis as any)[BYPASS_FETCH_SYMBOL]) {
        const origFetch = globalThis.fetch.bind(globalThis);
        (globalThis as any)[BYPASS_FETCH_SYMBOL] = origFetch;

        globalThis.fetch = async function patchedBotFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
            const rawUrl = typeof input === "string"
                ? input
                : (input && typeof (input as any).url === "string" ? (input as any).url : String(input));
            const route = rawUrl ? parseDiscordApiUrl(rawUrl) : null;
            if (!route || isUserCredentialAuthRoute(route.apiPath)) {
                return origFetch(input, init);
            }

            const headerMap = extractHeadersMap(init?.headers ?? (input as any)?.headers);
            const auth = headerMap.authorization;
            const botToken = resolveBotTokenForRequest(auth);
            if (!botToken) {
                return origFetch(input, init);
            }

            const method = init?.method ?? (input as any)?.method ?? "GET";
            const bodyStr = typeof init?.body === "string" ? init.body : null;
            const mocked = await resolveBotMockOrCompositeRoute(method, route, botToken, bodyStr);
            if (mocked) {
                const payload = mocked.status === 204
                    ? null
                    : typeof mocked.body === "string"
                        ? mocked.body
                        : JSON.stringify(mocked.body);
                return buildMockFetchResponse(mocked.status, payload);
            }

            const cleanHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(headerMap)) {
                if (!STRIPPED_HEADERS.has(k) && k !== "authorization" && k !== "user-agent") {
                    cleanHeaders[k] = v;
                }
            }
            cleanHeaders.Authorization = `Bot ${botToken}`;
            cleanHeaders["User-Agent"] = BOT_USER_AGENT;

            return origFetch(input, { ...init, headers: cleanHeaders });
        };
    }

    // 2. Patch XMLHttpRequest (used by Discord's superagent / RestAPI in React Native)
    const XHR = (globalThis as any).XMLHttpRequest;
    if (typeof XHR === "function" && XHR.prototype && !XHR.prototype.__distraBotPatched) {
        const origOpen = XHR.prototype.open;
        const origSetHeader = XHR.prototype.setRequestHeader;
        const origSend = XHR.prototype.send;

        Object.defineProperty(XHR.prototype, "__distraBotPatched", { value: true });

        XHR.prototype.open = function (method: string, url: string, ...rest: any[]) {
            this.__distraBotMeta = {
                method: String(method || "GET").toUpperCase(),
                url: String(url || ""),
                headers: Object.create(null) as Record<string, string>,
            };
            return origOpen.call(this, method, url, ...rest);
        };

        XHR.prototype.setRequestHeader = function (name: string, value: string) {
            const meta = this.__distraBotMeta;
            if (meta && typeof name === "string") {
                const lower = name.toLowerCase();
                meta.headers[lower] = String(value);

                const route = parseDiscordApiUrl(meta.url);
                if (route && !isUserCredentialAuthRoute(route.apiPath)) {
                    if (lower === "authorization") {
                        const botToken = resolveBotTokenForRequest(value);
                        if (botToken) {
                            meta.botToken = botToken;
                            return origSetHeader.call(this, "Authorization", `Bot ${botToken}`);
                        }
                    }
                    if (meta.botToken && STRIPPED_HEADERS.has(lower)) {
                        return;
                    }
                }
            }
            return origSetHeader.call(this, name, value);
        };

        XHR.prototype.send = function (body?: any) {
            const meta = this.__distraBotMeta;
            const route = meta ? parseDiscordApiUrl(meta.url) : null;
            if (!meta || !route || isUserCredentialAuthRoute(route.apiPath)) {
                return origSend.call(this, body);
            }

            const botToken = meta.botToken ?? resolveBotTokenForRequest(meta.headers?.authorization);
            if (!botToken) {
                return origSend.call(this, body);
            }

            // Ensure Bot headers are applied on the outgoing XHR
            try {
                if (!meta.headers.authorization) {
                    origSetHeader.call(this, "Authorization", `Bot ${botToken}`);
                }
                origSetHeader.call(this, "User-Agent", BOT_USER_AGENT);
            } catch { }

            const bodyText = typeof body === "string" ? body : null;

            // 1. Synchronous mock check (zero Promise delay for normal endpoints & file uploads!)
            const syncMock = resolveSyncBotMockRoute(meta.method, route, botToken, bodyText);
            if (syncMock) {
                deliverMockXhrResponse(this, syncMock);
                return;
            }

            // 2. Async composite routes (/profile, /threads/search, /messages/search, /users/@me/emojis)
            if (isAsyncCompositeRoute(meta.method, route.apiPath)) {
                resolveBotMockOrCompositeRoute(meta.method, route, botToken, bodyText)
                    .then(mocked => {
                        if (!mocked) {
                            origSend.call(this, body);
                            return;
                        }
                        deliverMockXhrResponse(this, mocked);
                    })
                    .catch(() => {
                        origSend.call(this, body);
                    });
                return;
            }

            // 3. Normal Discord Bot API request (including /attachments & /messages): run synchronously!
            if (route.apiPath.includes("/attachments") || route.apiPath.includes("/messages")) {
                try {
                    this.addEventListener?.("load", () => {
                        if (this.status >= 400) {
                            try {
                                require("@/lib/logger").logger.warn(
                                    `[BotNet] ${meta.method} ${route.apiPath} -> HTTP ${this.status}: ${String(this.responseText ?? "").slice(0, 240)}`,
                                );
                            } catch { }
                        }
                    });
                } catch { }
            }
            return origSend.call(this, body);
        };
    }
}

function parseRestApiUrl(rawUrl: string, queryObj?: Record<string, unknown>): ParsedDiscordRoute | null {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    const direct = parseDiscordApiUrl(rawUrl);
    if (direct) {
        if (queryObj && typeof queryObj === "object") {
            return {
                ...direct,
                searchParams: mergeQuery(direct.searchParams, queryObj),
            };
        }
        return direct;
    }
    if (!rawUrl.startsWith("/")) return null;
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const queryStr = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : "";
    const apiPath = pathname.replace(/^\/api(?:\/v\d+)?/i, "") || "/";
    try {
        const baseParams = parseQueryString(queryStr);
        return {
            apiPath: decodeURIComponent(apiPath),
            searchParams: queryObj && typeof queryObj === "object" ? mergeQuery(baseParams, queryObj) : baseParams,
            fullUrl: rawUrl,
        };
    } catch {
        return null;
    }
}

function mergeQuery(base: ParsedQuery, extra: Record<string, unknown>): ParsedQuery {
    return {
        get(key: string): string | null {
            if (Object.prototype.hasOwnProperty.call(extra, key) && extra[key] != null) {
                return String(extra[key]);
            }
            return base.get(key);
        },
    };
}

/**
 * Patches Discord's Metro `RestAPI` (`HTTP.get/post/patch/put/del`) module directly.
 * On Discord 359.1 iOS, `RestAPI` calls native NSURLSession networking directly, bypassing
 * `globalThis.XMLHttpRequest` and `fetch`. Intercepting `RestAPI` guarantees Forum channels
 * (`/threads/search`, `/post-data`), profiles, settings-proto, and `/ack` read states all work.
 */
export function installDiscordRestApiPatches() {
    const { corePatcher } = require("@/lib/patcher");
    const { byProps, waitFor } = require("@/metro");
    const { Logger } = require("@/lib/logger");
    const log = new Logger("BotRestAPI");

    const patchedMods = new WeakSet<object>();
    const patchHttpModule = (http: any, label: string) => {
        if (!http || typeof http !== "object" || patchedMods.has(http)) return;
        const methods: Array<[string, string]> = [
            ["get", "GET"],
            ["post", "POST"],
            ["patch", "PATCH"],
            ["put", "PUT"],
            ["del", "DELETE"],
        ];
        const available = methods.filter(([fnName]) => typeof http[fnName] === "function");
        if (available.length < 3) return;
        patchedMods.add(http);

        for (const [fnName, httpMethod] of available) {
            corePatcher.instead(fnName, http, function (this: any, args: any[], orig: (...a: any[]) => any) {
                if (!isBotModeActive()) return orig.apply(this, args);
                const reqArg = args[0];
                const rawUrl = typeof reqArg === "string" ? reqArg : reqArg?.url;
                const queryObj = typeof reqArg === "object" && reqArg ? reqArg.query : undefined;
                const route = parseRestApiUrl(rawUrl, queryObj);
                if (!route || isUserCredentialAuthRoute(route.apiPath)) {
                    return orig.apply(this, args);
                }

                const botToken = getActiveBotToken();
                if (!botToken) return orig.apply(this, args);

                const bodyVal = typeof reqArg === "object" && reqArg ? reqArg.body : undefined;
                const bodyText = bodyVal == null ? null : (typeof bodyVal === "string" ? bodyVal : JSON.stringify(bodyVal));
                const cb = typeof args[1] === "function" ? args[1] : null;

                const makeRestResponse = (mocked: MockResponse) => {
                    const resObj = {
                        ok: mocked.status >= 200 && mocked.status < 300,
                        status: mocked.status,
                        body: mocked.body,
                        text: mocked.status === 204
                            ? ""
                            : typeof mocked.body === "string"
                                ? mocked.body
                                : JSON.stringify(mocked.body),
                        headers: { "content-type": "application/json" },
                    };
                    if (cb) {
                        try { cb(resObj); } catch { }
                    }
                    return resObj;
                };

                const syncMock = resolveSyncBotMockRoute(httpMethod, route, botToken, bodyText);
                if (syncMock) {
                    return Promise.resolve(makeRestResponse(syncMock));
                }

                if (isAsyncCompositeRoute(httpMethod, route.apiPath)) {
                    log.info(`Intercepted ${httpMethod} ${route.apiPath}`);
                    return resolveBotMockOrCompositeRoute(httpMethod, route, botToken, bodyText).then(mocked => {
                        if (!mocked) return orig.apply(this, args);
                        if (route.apiPath.includes("threads/search") || route.apiPath.includes("post-data")) {
                            const b: any = mocked.body;
                            const count = Array.isArray(b?.threads)
                                ? b.threads.length
                                : b?.threads && typeof b.threads === "object"
                                    ? Object.keys(b.threads).length
                                    : 0;
                            log.info(`Resolved ${httpMethod} ${route.apiPath} (items=${count})`);
                        }
                        return makeRestResponse(mocked);
                    });
                }

                if (route.apiPath.includes("thread") || route.apiPath.includes("post-data") || route.apiPath.includes("forum")) {
                    log.info(`Pass-through ${httpMethod} ${route.apiPath}`);
                }

                return orig.apply(this, args);
            });
        }
        log.info(`Patched Discord RestAPI (${label}: ${available.map(([n]) => n).join(",")}) for Bot Mode`);
    };

    corePatcher.addCleanup(waitFor(byProps("getAPIBaseURL"), (mod: any) => {
        if (mod?.HTTP) patchHttpModule(mod.HTTP, "getAPIBaseURL.HTTP");
        patchHttpModule(mod, "getAPIBaseURL");
    }));
    corePatcher.addCleanup(waitFor(byProps("get", "post", "patch", "put", "del"), (mod: any) => {
        patchHttpModule(mod, "RestAPI");
    }));
}

function deliverMockXhrResponse(xhr: any, mocked: MockResponse) {
    const text = mocked.status === 204
        ? ""
        : typeof mocked.body === "string"
            ? mocked.body
            : JSON.stringify(mocked.body);

    const responseValue = xhr.responseType === "json"
        ? (text ? JSON.parse(text) : null)
        : text;

    const define = (prop: string, value: unknown) => {
        try {
            Object.defineProperty(xhr, prop, { value, configurable: true, writable: true });
        } catch {
            try { xhr[prop] = value; } catch { }
        }
    };

    define("status", mocked.status);
    define("statusText", mocked.status === 204 ? "No Content" : "OK");
    define("readyState", 4);
    define("responseText", text);
    define("response", responseValue);
    define("responseURL", xhr.__distraBotMeta?.url ?? "");

    try {
        const origGetAll = xhr.getAllResponseHeaders;
        xhr.getAllResponseHeaders = () => "content-type: application/json\r\n";
        xhr.getResponseHeader = (h: string) =>
            String(h).toLowerCase() === "content-type" ? "application/json" : origGetAll ? null : null;
    } catch { }

    const fire = (name: string) => {
        const evt = { type: name, target: xhr, currentTarget: xhr, lengthComputable: true, loaded: text.length, total: text.length };
        try { xhr[`on${name}`]?.(evt); } catch { }
        try { xhr.dispatchEvent?.(evt); } catch { }
    };

    setTimeout(() => {
        fire("readystatechange");
        fire("load");
        fire("loadend");
    }, 0);
}
