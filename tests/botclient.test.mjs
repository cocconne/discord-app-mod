// Comprehensive end-to-end tests for Distra's Bot Client integration:
// - Token decoding & Gateway Intents calculation
// - Conflict-free User vs Bot XHR & fetch header rewriting + 20001 endpoint synthesis
// - GatewaySocket runtime patching (IDENTIFY intents/shard, QoS heartbeat null, 4014 fallback, READY hydration)
// - Anti-bot auto-LOGOUT suppression & 1-tap User <-> Bot account switching
// - Slash commands & UI visibility strictly scoped to Bot Mode

import assert from "node:assert/strict";
import { test } from "node:test";

import { boot, createNative, until } from "./harness.mjs";

const ready = ctx => ctx.context.distra?.botClient != null;

// Valid 3-part tokens whose first base64 segment decodes to numeric Snowflake IDs:
// btoa("123456789012345678") = "MTIzNDU2Nzg5MDEyMzQ1Njc4" (Bot)
// btoa("800000000000000001") = "ODAwMDAwMDAwMDAwMDAwMDAx" (User in harness)
const BOT_ID = "123456789012345678";
const BOT_TOKEN = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GAbCdE", "1234567890abcdef1234567890abcdef"].join(".");
const USER_ID = "800000000000000001";
const USER_TOKEN = ["ODAwMDAwMDAwMDAwMDAwMDAx", "XUsErT", "abcdef1234567890abcdef1234567890"].join(".");

function readHeader(headers, key) {
    if (!headers) return "";
    if (typeof headers.get === "function") return headers.get(key) ?? "";
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) return String(v);
    }
    return "";
}

function createMockDiscordFetch(recordedRequests = []) {
    return async (url, init = {}) => {
        const cleanUrl = String(url);
        const auth = readHeader(init.headers, "authorization");
        const ua = readHeader(init.headers, "user-agent");
        recordedRequests.push({ url: cleanUrl, method: init.method ?? "GET", auth, ua, body: init.body });

        if (cleanUrl.endsWith("/users/@me")) {
            if (auth === `Bot ${BOT_TOKEN}`) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        id: BOT_ID,
                        username: "DistraTestBot",
                        global_name: "Distra Test Bot",
                        discriminator: "0000",
                        avatar: "a_botavatar",
                        bot: true,
                    }),
                };
            }
            return { ok: false, status: 401, text: async () => JSON.stringify({ message: "401: Unauthorized" }) };
        }

        if (cleanUrl.includes("/applications/@me")) {
            // ApplicationFlags: GatewayPresence (1<<12) | GatewayGuildMembers (1<<14) | GatewayMessageContent (1<<18)
            const flags = (1 << 12) | (1 << 14) | (1 << 18);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    id: BOT_ID,
                    name: "Distra Test Bot",
                    description: "A test bot running on Distra iOS",
                    flags,
                    bot_approximate_guild_count: 2400,
                }),
            };
        }

        if (cleanUrl.endsWith(`/users/999999999999999999`)) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    id: "999999999999999999",
                    username: "friend_user",
                    global_name: "Friend User",
                    discriminator: "0",
                    avatar: null,
                    bot: false,
                }),
            };
        }

        if (cleanUrl.endsWith("/users/@me/channels") && (init.method ?? "GET").toUpperCase() === "POST") {
            const parsed = JSON.parse(init.body);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    id: "777777777777777777",
                    type: 1,
                    last_message_id: null,
                    recipients: [{
                        id: parsed.recipient_id,
                        username: "dm_target",
                        global_name: "DM Target",
                        discriminator: "0",
                        avatar: null,
                    }],
                }),
            };
        }

        if (cleanUrl.endsWith(`/applications/${BOT_ID}/emojis`)) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    items: [
                        { id: "555555555555555555", name: "distra_love", animated: false, available: true },
                    ],
                }),
            };
        }

        if (cleanUrl.includes("/channels/700000000000000001/messages")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ id: "888888888888888888", content: "ok", authSeen: auth }),
            };
        }

        return { ok: false, status: 404, text: async () => "{}" };
    };
}

test("token helpers normalize Bot prefixes, decode Snowflakes, and validate IDs", async () => {
    const ctx = boot();
    await until(() => ready(ctx));
    const { botClient } = ctx.context.distra;

    assert.equal(botClient.normalizeBotToken(`  "Bot ${BOT_TOKEN}"  `), BOT_TOKEN);
    assert.equal(botClient.extractIdFromToken(`Bot ${BOT_TOKEN}`), BOT_ID);
    assert.equal(botClient.extractIdFromToken(`Bearer some.oauth.token`), null);
    assert.equal(botClient.parseSnowflakeId("<@!1056491867375673424>"), "1056491867375673424");
    assert.equal(botClient.parseSnowflakeId("not-an-id"), null);
});

test("validates Bot token, snapshots personal User account, rewrites Bot REST calls without touching User tokens, and switches back cleanly", async () => {
    const recorded = [];
    const native = createNative();
    let switchedToken = null;
    const ctx = boot({
        native,
        fetch: createMockDiscordFetch(recorded),
        extraModules(g) {
            g.__d((_g, _r, _i, _a, module) => {
                module.exports = {
                    getToken: () => switchedToken ?? USER_TOKEN,
                    setToken: tok => { switchedToken = tok; },
                };
            }, 200, []);
            g.__d((_g, _r, _i, _a, module) => {
                module.exports = {
                    login: () => {},
                    logout: async () => { switchedToken = null; },
                    switchAccountToken: async tok => { switchedToken = tok; },
                };
            }, 201, []);
        },
    });
    await until(() => ready(ctx));

    const { botClient } = ctx.context.distra;
    assert.equal(botClient.isBotModeActive(), false, "starts in normal User Mode");

    // 1. Login with Bot Token
    const loginRes = await botClient.loginWithBotToken(`Bot ${BOT_TOKEN}`);
    assert.equal(loginRes.ok, true, loginRes.error);
    assert.equal(botClient.isBotModeActive(), true);
    assert.equal(botClient.getActiveBotId(), BOT_ID);
    assert.equal(switchedToken, BOT_TOKEN);
    assert.equal(loginRes.account.allShards, 3, "2400 guilds / 1000 per shard => 3 shards");

    // Native Objective-C config received the updated bot state
    assert.equal(native.state.botConfig.enabled, true);
    assert.equal(native.state.botConfig.activeBotId, BOT_ID);
    assert.ok(native.state.botConfig.botIds.includes(BOT_ID));

    // Personal User account was automatically snapshotted before switching!
    assert.equal(botClient.store.accounts[USER_ID]?.kind, "user");
    assert.equal(botClient.store.accounts[BOT_ID]?.kind, "bot");

    // 2. Fetch interception: Bot token gets `Authorization: Bot ...` and `User-Agent: DiscordBot ...`
    recorded.length = 0;
    const botMsgRes = await ctx.context.fetch("https://discord.com/api/v10/channels/700000000000000001/messages", {
        method: "POST",
        headers: { Authorization: BOT_TOKEN, Cookie: "should_be_stripped=1" },
        body: JSON.stringify({ content: "Hello from Bot" }),
    });
    assert.equal(botMsgRes.status, 200);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].auth, `Bot ${BOT_TOKEN}`);
    assert.match(recorded[0].ua, /^DiscordBot /);

    // 3. Conflict-free guarantee: a request carrying the User token is NEVER prefixed with `Bot `!
    recorded.length = 0;
    await ctx.context.fetch("https://discord.com/api/v10/channels/700000000000000001/messages", {
        method: "POST",
        headers: { Authorization: USER_TOKEN },
        body: JSON.stringify({ content: "Hello from User" }),
    });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].auth, USER_TOKEN, "User token is untouched");

    // 4. User-only 20001 endpoints are synthesized/mocked locally in Bot Mode
    recorded.length = 0;
    const protoSave = await ctx.context.fetch("https://discord.com/api/v9/users/@me/settings-proto/1", {
        method: "PATCH",
        headers: { Authorization: BOT_TOKEN },
        body: JSON.stringify({ settings: "CgMSAQE=" }),
    });
    assert.equal(protoSave.status, 200);
    const protoRead = await (await ctx.context.fetch("https://discord.com/api/v9/users/@me/settings-proto/1", {
        headers: { Authorization: BOT_TOKEN },
    })).json();
    assert.equal(protoRead.settings, "CgMSAQE=", "settings-proto is persisted per bot");
    assert.equal(recorded.length, 0, "settings-proto never hits Discord's 20001 endpoint");

    const profileRes = await (await ctx.context.fetch("https://discord.com/api/v9/users/999999999999999999/profile", {
        headers: { Authorization: BOT_TOKEN },
    })).json();
    assert.equal(profileRes.user.username, "friend_user", "synthesizes /profile from /users/:id");
    assert.ok(Array.isArray(profileRes.connected_accounts));

    const logoutMock = await ctx.context.fetch("https://discord.com/api/v9/auth/logout", {
        method: "POST",
        headers: { Authorization: BOT_TOKEN },
    });
    assert.equal(logoutMock.status, 204, "POST /auth/logout returns 204 instead of Discord's 20001 error");

    // 5. Open & persist Bot Direct Message + Application Emojis
    const dmRes = await botClient.openBotDirectMessage("1056491867375673424", { navigate: false });
    assert.equal(dmRes.ok, true);
    assert.equal(botClient.getCachedDMChannels(BOT_ID).length, 1);

    const emojis = await botClient.fetchApplicationEmojis(true);
    assert.equal(emojis.length, 1);
    assert.equal(emojis[0].name, "distra_love");

    // 6. Slash commands are visible in Bot Mode, and hidden after switching back to User Mode!
    const CommandsModule = ctx.context.__r(8);
    const botCommandsVisible = CommandsModule.getBuiltInCommands(1).some(c => c.name === "purge" && c.sectionName === "Bot Client");
    assert.equal(botCommandsVisible, true, "/purge and /dm appear in Bot Mode");

    const switchBack = await botClient.switchToSavedAccount(USER_ID);
    assert.equal(switchBack.ok, true);
    assert.equal(botClient.isBotModeActive(), false);
    assert.equal(native.state.botConfig.enabled, false);
    assert.equal(switchedToken, USER_TOKEN);

    const botCommandsAfterSwitch = CommandsModule.getBuiltInCommands(1).some(c => c.sectionName === "Bot Client");
    assert.equal(botCommandsAfterSwitch, false, "Bot commands hide completely in User Mode");
});

test("GatewaySocket patch injects intents & shard, nullifies QoS heartbeat, hydrates READY, blocks anti-bot LOGOUT, and downgrades on 4014", async () => {
    const recorded = [];
    const sentFrames = [];
    const dispatched = [];
    const closedCodes = [];
    let liveSocket;
    const ctx = boot({
        fetch: createMockDiscordFetch(recorded),
        extraModules(g) {
            class FakeGatewaySocket {
                constructor() {
                    this.token = null;
                    this.seq = 42;
                    this.isFastConnect = true;
                }
                _consumeQOSPayload() {
                    return { ver: 1, active: true };
                }
                _doFastConnectIdentify() {
                    this._send(2, { token: this.token, capabilities: 16381 });
                }
                _doIdentify() {
                    this._send(2, { token: `Bot ${this.token}`, capabilities: 16381 });
                }
                _sendHeartbeat() {
                    const qos = this._consumeQOSPayload();
                    this._send(1, qos ?? this.seq);
                }
                _send(op, data) {
                    sentFrames.push({ op, data });
                }
                send(op, data) {
                    this._send(op, data);
                }
                _handleDispatch(data, eventName) {
                    dispatched.push({ eventName, data });
                    if (eventName === "READY") {
                        const FluxDispatcher = g.__r(18);
                        if (data.user.bot) {
                            FluxDispatcher.dispatch({ type: "LOGOUT" });
                        }
                        FluxDispatcher.dispatch({ type: "CONNECTION_OPEN", user: data.user });
                        FluxDispatcher.dispatch({ type: "LOGOUT" });
                    }
                }
                _handleClose(wasClean, code, reason) {
                    closedCodes.push(code);
                }
            }
            liveSocket = new FakeGatewaySocket();
            g.__d((_g, _r, _i, _a, module) => {
                module.exports = {
                    getName: () => "GatewayConnectionStore",
                    getSocket: () => liveSocket,
                    login: () => {},
                    loginToken: async tok => {
                        liveSocket.token = tok;
                        liveSocket._doFastConnectIdentify();
                    },
                };
            }, 210, []);
        },
    });
    await until(() => ready(ctx));
    ctx.context.__r(210);

    const { botClient } = ctx.context.distra;
    const res = await botClient.loginWithBotToken(BOT_TOKEN, { shardId: 1 });
    assert.equal(res.ok, true, res.error);

    // 1. FastConnect redirected to _doIdentify -> Opcode 2 sent with raw token, intents, and shard [1, 3]
    assert.equal(liveSocket.isFastConnect, false);
    const identifyFrame = sentFrames.find(f => f.op === 2);
    assert.ok(identifyFrame, "IDENTIFY frame was sent");
    assert.equal(identifyFrame.data.token, BOT_TOKEN, "Bot prefix stripped for Gateway IDENTIFY");
    assert.ok(typeof identifyFrame.data.intents === "number" && identifyFrame.data.intents > 0);
    assert.deepEqual([...identifyFrame.data.shard], [1, 3]);

    // 2. QoS Heartbeat nullified so Opcode 1 sends numeric seq instead of QoS object
    liveSocket._sendHeartbeat();
    const hbFrame = sentFrames.find(f => f.op === 1);
    assert.equal(hbFrame.data, 42);

    // 3. Unsupported user-only Opcode 14 (GUILD_SUBSCRIPTIONS) is dropped for Bot sockets
    const countBefore = sentFrames.length;
    liveSocket.send(14, { "900000000000000001": { typing: true } });
    assert.equal(sentFrames.length, countBefore, "Opcode 14 dropped");

    // 4. Persist a DM + Read State first, then fire minimal Bot READY -> verify hydration & anti-logout protection
    await botClient.openBotDirectMessage("1056491867375673424", { navigate: false });
    const FluxDispatcher = ctx.context.__r(18);
    FluxDispatcher.dispatch({ type: "CHANNEL_ACK", channelId: "700000000000000001", messageId: "1234567890000000001" });
    FluxDispatcher.events.length = 0;

    liveSocket._handleDispatch({
        v: 10,
        user: { id: BOT_ID, username: "DistraTestBot", discriminator: "0000", bot: true },
        guilds: [{ id: "900000000000000001", unavailable: true }],
        session_id: "sess_123",
    }, "READY");

    const readyPayload = dispatched.find(d => d.eventName === "READY").data;
    assert.equal(readyPayload.user.bot, false, "READY user.bot cleared so Hermes runs CONNECTION_OPEN startup");
    assert.ok(Array.isArray(readyPayload.relationships));
    assert.equal(readyPayload.read_state.entries.length, 1, "persisted read state hydrated into READY");
    assert.equal(readyPayload.read_state.entries[0].id, "700000000000000001");
    assert.equal(readyPayload.private_channels.length, 1, "cached DM channel hydrated into READY");
    assert.deepEqual([...readyPayload.private_channels[0].recipient_ids], ["1056491867375673424"], "DM recipient_ids hydrated");
    assert.equal(
        FluxDispatcher.events.some(e => e.type === "LOGOUT"),
        false,
        "automatic anti-bot LOGOUT dispatches during CONNECTION_OPEN were blocked",
    );

    // 5. Close code 4014 (Disallowed Privileged Intents) downgrades intents & converts to reconnect 4000
    liveSocket._handleClose(false, 4014, "Disallowed intent(s).");
    assert.equal(closedCodes[0], 4000, "first 4014 triggers clean reconnect instead of logout");
    sentFrames.length = 0;
    liveSocket._doIdentify();
    const downgradedIdentify = sentFrames.find(f => f.op === 2);
    assert.equal((downgradedIdentify.data.intents & (1 << 15)), 0, "MessageContent privileged intent stripped on 4014 fallback");
});
