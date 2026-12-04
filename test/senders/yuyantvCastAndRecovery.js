"use strict";

/**
 * Self-contained regression suite for YuyanTV passive capture, FLV tag framing,
 * in-place recovery, automatic mute-without-pause lifecycle, MediaSender
 * passiveLiveCapture opt-in (including 60s clamp bypass vs CCTV isHlsDvr
 * non-regression), and source compliance sentinels.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.resolve(__dirname, "../..");
const esbuildPath = require.resolve("esbuild", {
    paths: [path.join(repoRoot, "extension"), repoRoot]
});

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
    if (cond) {
        pass++;
        console.log("  ok  ", name);
    } else {
        fail++;
        failures.push({ name, detail });
        console.log("  FAIL", name, detail === undefined ? "" : detail);
    }
}

function makeFlvHeader() {
    return new Uint8Array([
        0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00,
        0x00
    ]);
}

function makeFlvTag(tagType, timestampMs, payload) {
    const dataSize = payload.byteLength;
    const totalLen = 11 + dataSize + 4;
    const out = new Uint8Array(totalLen);
    out[0] = tagType & 0x1f;
    out[1] = (dataSize >>> 16) & 0xff;
    out[2] = (dataSize >>> 8) & 0xff;
    out[3] = dataSize & 0xff;
    const ts = timestampMs >>> 0;
    out[4] = (ts >>> 16) & 0xff;
    out[5] = (ts >>> 8) & 0xff;
    out[6] = ts & 0xff;
    out[7] = (ts >>> 24) & 0xff;
    out[8] = 0;
    out[9] = 0;
    out[10] = 0;
    out.set(payload, 11);
    const prevSize = 11 + dataSize;
    out[11 + dataSize] = (prevSize >>> 24) & 0xff;
    out[11 + dataSize + 1] = (prevSize >>> 16) & 0xff;
    out[11 + dataSize + 2] = (prevSize >>> 8) & 0xff;
    out[11 + dataSize + 3] = prevSize & 0xff;
    return out;
}

function concatBytes(parts) {
    const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

function parseFlvStream(bytes) {
    const tags = [];
    const header = bytes.slice(0, 13);
    let offset = 13;
    while (offset + 11 <= bytes.byteLength) {
        const tagType = bytes[offset] & 0x1f;
        const dataSize =
            (bytes[offset + 1] << 16) |
            (bytes[offset + 2] << 8) |
            bytes[offset + 3];
        const ts =
            ((bytes[offset + 7] << 24) |
                (bytes[offset + 4] << 16) |
                (bytes[offset + 5] << 8) |
                bytes[offset + 6]) >>>
            0;
        const totalLen = 11 + dataSize + 4;
        if (offset + totalLen > bytes.byteLength) break;
        tags.push({
            tagType,
            dataSize,
            timestamp: ts,
            payload: bytes.slice(offset + 11, offset + 11 + dataSize)
        });
        offset += totalLen;
    }
    return { header, tags, remaining: bytes.byteLength - offset };
}

function buildSampleFlvTags() {
    const script = makeFlvTag(
        18,
        120,
        new Uint8Array([0x02, 0x00, 0x01, 0x61])
    );
    const videoSeq = makeFlvTag(
        9,
        150,
        new Uint8Array([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x64])
    );
    const audioSeq = makeFlvTag(
        8,
        160,
        new Uint8Array([0xaf, 0x00, 0x12, 0x10])
    );
    const interBeforeKf = makeFlvTag(
        9,
        5000,
        new Uint8Array([0x27, 0x01, 0x00, 0x00, 0x00, 0xaa])
    );
    const keyframe1 = makeFlvTag(
        9,
        10000,
        new Uint8Array([0x17, 0x01, 0x00, 0x00, 0x00, 0xbb])
    );
    const audio1 = makeFlvTag(8, 10040, new Uint8Array([0xaf, 0x01, 0xcc]));
    const keyframe2 = makeFlvTag(
        9,
        14000,
        new Uint8Array([0x17, 0x01, 0x00, 0x00, 0x00, 0xdd])
    );
    const inter2 = makeFlvTag(
        9,
        14080,
        new Uint8Array([0x27, 0x01, 0x00, 0x00, 0x00, 0xee])
    );
    const audio2 = makeFlvTag(8, 14120, new Uint8Array([0xaf, 0x01, 0xff]));
    return {
        script,
        videoSeq,
        audioSeq,
        interBeforeKf,
        keyframe1,
        audio1,
        keyframe2,
        inter2,
        audio2
    };
}

async function bundleModules(workDir) {
    const esbuild = require(esbuildPath);
    const entry = path.join(workDir, "entry.ts");
    const framerPath = path.join(repoRoot, "extension/src/lib/flvTagFramer.ts");
    const recoveryPath = path.join(
        repoRoot,
        "extension/src/lib/yuyantvRecovery.ts"
    );
    const capturePath = path.join(
        repoRoot,
        "extension/src/background/yuyantvPageCapture.ts"
    );
    const mediaPath = path.join(
        repoRoot,
        "extension/src/cast/senders/media.ts"
    );
    const yuyantvSenderPath = path.join(
        repoRoot,
        "extension/src/cast/senders/yuyantv.ts"
    );

    const castManagerPath = path.join(
        repoRoot,
        "extension/src/background/castManager.ts"
    );

    fs.writeFileSync(
        entry,
        `
        export * as framerMod from ${JSON.stringify(framerPath)};
        export * as recoveryMod from ${JSON.stringify(recoveryPath)};
        export * as captureMod from ${JSON.stringify(capturePath)};
        export { default as MediaSender } from ${JSON.stringify(mediaPath)};
        `
    );

    const outfile = path.join(workDir, "bundle.cjs");
    await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "cjs",
        platform: "node",
        outfile,
        logLevel: "error",
        define: {
            BRIDGE_NAME: '"fx_cast_bilibili_bridge"',
            BRIDGE_VERSION: '"1.0.0"',
            MIRRORING_APP_ID: '"TESTMIRROR"'
        }
    });

    const castManagerEntry = path.join(workDir, "castManagerEntry.ts");
    fs.writeFileSync(
        castManagerEntry,
        `
        export { default as castManager, CastInstanceDestroyedError } from ${JSON.stringify(
            castManagerPath
        )};
        export * as captureMod from ${JSON.stringify(capturePath)};
        `
    );
    const castManagerOutfile = path.join(workDir, "castManager.cjs");
    await esbuild.build({
        entryPoints: [castManagerEntry],
        bundle: true,
        format: "cjs",
        platform: "node",
        outfile: castManagerOutfile,
        logLevel: "error",
        define: {
            BRIDGE_NAME: '"fx_cast_bilibili_bridge"',
            BRIDGE_VERSION: '"1.0.0"',
            MIRRORING_APP_ID: '"TESTMIRROR"'
        }
    });

    const senderOutfile = path.join(workDir, "yuyantvSender.cjs");
    const mediaSpyPath = path.join(workDir, "mediaSpy.ts");
    fs.writeFileSync(
        mediaSpyPath,
        `
        import RealMediaSender from ${JSON.stringify(mediaPath)};
        export default class InstrumentedMediaSender extends RealMediaSender {
            constructor(opts: any) {
                super(opts);
                const list = (globalThis as any).__yuyantvTestSenders;
                if (Array.isArray(list)) list.push(this);
            }
        }
        `
    );
    await esbuild.build({
        entryPoints: [yuyantvSenderPath],
        bundle: true,
        format: "cjs",
        platform: "node",
        outfile: senderOutfile,
        logLevel: "error",
        plugins: [
            {
                name: "spy-media-sender",
                setup(build) {
                    build.onResolve({ filter: /^\.\/media$/ }, args => {
                        if (args.importer === yuyantvSenderPath) {
                            return { path: mediaSpyPath };
                        }
                        return null;
                    });
                }
            }
        ],
        define: {
            BRIDGE_NAME: '"fx_cast_bilibili_bridge"',
            BRIDGE_VERSION: '"1.0.0"',
            MIRRORING_APP_ID: '"TESTMIRROR"'
        }
    });

    return { outfile, senderOutfile, castManagerOutfile };
}

function createFakeBrowserEnv() {
    const webRequestListeners = [];
    const tabUpdatedListeners = [];
    const tabRemovedListeners = [];
    const runtimeMessageListeners = [];
    const sentTabMessages = [];
    const sentRuntimeMessages = [];
    const createdFilters = [];
    const executedScripts = [];
    const existingTabs = [];

    const stubBrowser = {
        i18n: {
            getMessage: key => key
        },
        storage: {
            onChanged: {
                addListener: () => {},
                removeListener: () => {}
            },
            sync: {
                get: async () => ({
                    options: {
                        localMediaServerPort: 9555,
                        bridgeApplicationName: "fx_cast_bilibili_bridge"
                    }
                })
            },
            local: {
                get: async () => ({}),
                set: async () => {}
            }
        },
        action: {
            setIcon: async () => {},
            setBadgeText: async () => {},
            setTitle: async () => {}
        },
        browserAction: {
            setIcon: async () => {},
            setBadgeText: async () => {},
            setTitle: async () => {}
        },
        runtime: {
            getManifest: () => ({ version: "1.0.0" }),
            sendNativeMessage: async () => "1.0.0",
            connectNative: () => ({
                onMessage: { addListener: () => {}, removeListener: () => {} },
                onDisconnect: {
                    addListener: () => {},
                    removeListener: () => {}
                },
                postMessage: () => {},
                disconnect: () => {}
            }),
            sendMessage: async msg => {
                sentRuntimeMessages.push(msg);
                return undefined;
            },
            onMessage: {
                addListener: fn => runtimeMessageListeners.push(fn),
                removeListener: fn => {
                    const idx = runtimeMessageListeners.indexOf(fn);
                    if (idx >= 0) runtimeMessageListeners.splice(idx, 1);
                }
            },
            onConnect: {
                addListener: () => {},
                removeListener: () => {}
            },
            connect: () => ({
                onMessage: { addListener: () => {} },
                onDisconnect: { addListener: () => {} },
                postMessage: () => {},
                disconnect: () => {}
            })
        },
        tabs: {
            query: async () => existingTabs.slice(),
            get: async tabId => existingTabs.find(t => t.id === tabId),
            sendMessage: async (tabId, msg) => {
                sentTabMessages.push({ tabId, msg });
                return undefined;
            },
            onUpdated: {
                addListener: fn => tabUpdatedListeners.push(fn)
            },
            onRemoved: {
                addListener: fn => tabRemovedListeners.push(fn)
            }
        },
        scripting: {
            executeScript: async opts => {
                executedScripts.push(opts);
                return [{ result: undefined }];
            }
        },
        webRequest: {
            onBeforeRequest: {
                addListener: fn => webRequestListeners.push(fn)
            },
            filterResponseData: requestId => {
                const written = [];
                const filter = {
                    requestId,
                    written,
                    closed: false,
                    disconnected: false,
                    ondata: null,
                    onstop: null,
                    onerror: null,
                    error: "",
                    write(data) {
                        written.push(new Uint8Array(data));
                    },
                    close() {
                        this.closed = true;
                    },
                    disconnect() {
                        this.disconnected = true;
                    }
                };
                createdFilters.push(filter);
                return filter;
            }
        }
    };

    return {
        stubBrowser,
        webRequestListeners,
        tabUpdatedListeners,
        tabRemovedListeners,
        runtimeMessageListeners,
        sentTabMessages,
        sentRuntimeMessages,
        createdFilters,
        executedScripts,
        existingTabs
    };
}

function testFlvTagFramer(framerMod) {
    console.log("\n[1] FlvTagFramer tests");
    const { FlvTagFramer } = framerMod;

    const badFramer = new FlvTagFramer();
    badFramer.push(
        new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0, 0, 0, 9, 0, 0, 0, 0])
    );
    check(
        "rejects invalid FLV header",
        badFramer.isCorrupted && !badFramer.hasHeader
    );

    const framer = new FlvTagFramer({ maxBufferTags: 6, maxBufferBytes: 1024 });
    const s = buildSampleFlvTags();

    const prefixStream = concatBytes([
        makeFlvHeader(),
        s.script,
        s.videoSeq,
        s.audioSeq,
        s.interBeforeKf
    ]);
    for (let i = 0; i < prefixStream.byteLength; i += 5) {
        framer.push(prefixStream.slice(i, i + 5));
    }
    check(
        "parses FLV header & cached script/video/audio seq headers across arbitrary chunks",
        framer.hasHeader &&
            framer.hasScriptTag &&
            framer.hasVideoSeqHeader &&
            framer.hasAudioSeqHeader
    );
    check(
        "returns null join snapshot when no video keyframe exists yet",
        framer.buildJoinSnapshot() === null
    );

    const gopStream = concatBytes([
        s.keyframe1,
        s.audio1,
        s.keyframe2,
        s.inter2,
        s.audio2
    ]);
    for (let i = 0; i < gopStream.byteLength; i += 7) {
        framer.push(gopStream.slice(i, i + 7));
    }

    const snap = framer.buildJoinSnapshot();
    check("assembles join snapshot once keyframe arrives", snap !== null);
    if (snap) {
        const parsed = parseFlvStream(snap.bytes);
        check(
            "snapshot starts with valid 13-byte FLV header and zero trailing bytes",
            parsed.header[0] === 0x46 &&
                parsed.header[1] === 0x4c &&
                parsed.header[2] === 0x56 &&
                parsed.remaining === 0
        );
        check(
            "snapshot orders [Script(0), VideoSeq(0), AudioSeq(0), latestKeyframe(0), inter(80), audio(120)]",
            parsed.tags.length === 6 &&
                parsed.tags[0].tagType === 18 &&
                parsed.tags[0].timestamp === 0 &&
                parsed.tags[1].tagType === 9 &&
                parsed.tags[1].payload[1] === 0 &&
                parsed.tags[1].timestamp === 0 &&
                parsed.tags[2].tagType === 8 &&
                parsed.tags[2].payload[1] === 0 &&
                parsed.tags[2].timestamp === 0 &&
                parsed.tags[3].tagType === 9 &&
                parsed.tags[3].payload[0] === 0x17 &&
                parsed.tags[3].payload[1] === 0x01 &&
                parsed.tags[3].timestamp === 0 &&
                parsed.tags[4].timestamp === 80 &&
                parsed.tags[5].timestamp === 120,
            parsed.tags.map(t => ({ type: t.tagType, ts: t.timestamp }))
        );
        check(
            "baseTimestamp matches latest keyframe timestamp (14000)",
            snap.baseTimestamp === 14000
        );

        const nextInter = makeFlvTag(
            9,
            14200,
            new Uint8Array([0x27, 0x01, 0x00, 0x00, 0x00, 0x99])
        );
        const added = framer.push(nextInter);
        const contBytes = framer.normalizeContinuationTags(
            added,
            snap.baseTimestamp
        );
        const contParsed = parseFlvStream(
            concatBytes([makeFlvHeader(), contBytes])
        );
        check(
            "continuation tags are normalized relative to snapshot baseTimestamp",
            contParsed.tags.length === 1 && contParsed.tags[0].timestamp === 200
        );
    }

    const bounded = new FlvTagFramer({
        maxBufferTags: 3,
        maxBufferBytes: 1024
    });
    bounded.push(makeFlvHeader());
    for (let i = 0; i < 6; i++) {
        bounded.push(
            makeFlvTag(
                9,
                1000 * i,
                new Uint8Array([0x17, 0x01, 0x00, 0x00, 0x00, i])
            )
        );
    }
    check(
        "rolling tail buffer respects maxBufferTags cap",
        bounded.bufferedTagCount === 3
    );
}

function testYuyantvRecovery(recoveryMod) {
    console.log("\n[3] yuyantvRecovery tests");
    const {
        YuyantvRecoveryController,
        YUYANTV_RECOVERY_BACKOFF_MS,
        triggerInPlaceRecovery
    } = recoveryMod;

    let refreshClicks = 0;
    let altQualityClicks = 0;
    let activeQualityClicks = 0;
    const docWithRefresh = {
        querySelector: sel =>
            sel === "#refresh" ? { click: () => refreshClicks++ } : null,
        querySelectorAll: () => []
    };
    check(
        "triggerInPlaceRecovery prefers clicking #refresh",
        triggerInPlaceRecovery(docWithRefresh) === "clicked-refresh" &&
            refreshClicks === 1
    );

    const docWithQuality = {
        querySelector: () => null,
        querySelectorAll: sel =>
            sel === ".select-opt div[data-id]"
                ? [
                      {
                          classList: { contains: c => c === "active" },
                          click: () => activeQualityClicks++
                      },
                      {
                          classList: { contains: () => false },
                          click: () => altQualityClicks++
                      }
                  ]
                : []
    };
    check(
        "triggerInPlaceRecovery falls back to non-active .select-opt div[data-id]",
        triggerInPlaceRecovery(docWithQuality) === "switched-quality" &&
            altQualityClicks === 1 &&
            activeQualityClicks === 0
    );

    const scheduled = [];
    const recoveredAttempts = [];
    let exhaustedCalls = 0;
    let nextTimerId = 1;

    const controller = new YuyantvRecoveryController({
        performRecovery: (reason, attempt) => {
            recoveredAttempts.push({ reason, attempt });
            return true;
        },
        scheduleTimer: (fn, delayMs) => {
            const id = nextTimerId++;
            scheduled.push({ id, fn, delayMs });
            return id;
        },
        clearTimer: id => {
            const idx = scheduled.findIndex(t => t.id === id);
            if (idx >= 0) scheduled.splice(idx, 1);
        },
        onExhausted: () => {
            exhaustedCalls++;
        }
    });

    const expectedDelays = [];
    for (let i = 0; i < 5; i++) {
        const res = controller.reportFailure("video-stalled");
        expectedDelays.push(res.delayMs);
        const timer = scheduled.shift();
        timer.fn();
    }
    check(
        "exponential backoff matches 1s -> 2s -> 4s -> 8s -> 15s",
        JSON.stringify(expectedDelays) ===
            JSON.stringify(YUYANTV_RECOVERY_BACKOFF_MS),
        expectedDelays
    );
    check(
        "performs 5 attempts up to consecutive failure cap",
        recoveredAttempts.length === 5 && controller.isExhausted
    );

    const capped = controller.reportFailure("video-stalled");
    check(
        "stops scheduling after reaching 5 consecutive failures",
        !capped.scheduled && capped.exhausted && exhaustedCalls === 1
    );

    const progressed = controller.markPlaybackProgress(12.5);
    check(
        "markPlaybackProgress resets consecutive failure counter",
        progressed && controller.failureCount === 0 && !controller.isExhausted
    );

    const immediateRes = controller.reportFailure("streamEnded", {
        immediate: true
    });
    check(
        "streamEnded triggers immediate in-place recovery when idle",
        immediateRes.scheduled &&
            immediateRes.immediate &&
            immediateRes.delayMs === 0 &&
            recoveredAttempts.length === 6
    );
}

async function testYuyantvPageCapture(captureMod) {
    console.log("\n[2] yuyantvPageCapture tests");
    const env = createFakeBrowserEnv();
    const roomUrl = ["https://", "www.yuyantv", ".cn/room/12345"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    const localPrefix = ["http://", "127.0.0.1:"].join("");
    env.existingTabs.push({
        id: 101,
        url: roomUrl
    });
    global.browser = env.stubBrowser;

    const fetchCalls = [];
    const origFetch = global.fetch;
    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            method: init?.method,
            headers: init?.headers,
            bodyBytes: init?.body ? init.body.byteLength : 0
        });
        return { status: 204, ok: true };
    };

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        captureMod.initYuyantvPageCapture();
        check(
            "initYuyantvPageCapture is idempotent for the same browser instance",
            env.webRequestListeners.length === 1
        );

        await new Promise(r => setImmediate(r));

        captureMod.beginYuyantvPageCapture(101, "req-1");
        await new Promise(r => setImmediate(r));
        check(
            "requests in-place refresh when byte-0 FLV header has not been captured",
            env.sentTabMessages.some(
                m =>
                    m.tabId === 101 &&
                    m.msg.subject === "yuyantv:requestInPlaceRefresh" &&
                    m.msg.data.requestId === "req-1"
            )
        );

        env.webRequestListeners[0]({
            tabId: 999,
            requestId: "other-flv",
            url: `${streamBase}other.flv`
        });
        check(
            "ignores .flv requests from non-YuyanTV tabs",
            env.createdFilters.length === 0
        );

        env.webRequestListeners[0]({
            tabId: 101,
            requestId: "flv-gen1",
            url: `${streamBase}live.flv?seq=1`
        });
        check(
            "attaches filterResponseData for registered YuyanTV room tab",
            env.createdFilters.length === 1
        );

        const filter1 = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream1 = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter1.ondata({ data: stream1.buffer.slice(0) });

        check(
            "filter.ondata passes bytes through via filter.write",
            filter1.written.length === 1 &&
                filter1.written[0].byteLength === stream1.byteLength
        );
        check(
            "buffers in FIFO before bridge ingest port is armed",
            fetchCalls.length === 0
        );

        captureMod.armYuyantvPageCapture("req-1", 43210);
        await new Promise(r => setTimeout(r, 10));

        check(
            "flushes buffered FLV snapshot to localhost endpoint on arm",
            fetchCalls.length === 1 &&
                fetchCalls[0].url ===
                    `${localPrefix}43210/yuyantv-page-capture?rid=req-1&gen=1` &&
                fetchCalls[0].method === "POST" &&
                fetchCalls[0].headers["Content-Type"] ===
                    "application/octet-stream" &&
                fetchCalls[0].bodyBytes > 0,
            fetchCalls[0]
        );

        filter1.onstop();
        await new Promise(r => setImmediate(r));
        check(
            "notifies tab with yuyantv:streamEnded on filter.onstop",
            env.sentTabMessages.some(
                m =>
                    m.tabId === 101 &&
                    m.msg.subject === "yuyantv:streamEnded" &&
                    m.msg.data.streamGen === 1
            )
        );

        env.webRequestListeners[0]({
            tabId: 101,
            requestId: "flv-gen2",
            url: `${streamBase}live.flv?seq=2`
        });
        const filter2 = env.createdFilters[1];
        filter2.ondata({ data: stream1.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "recovery reconnect increments streamGen=2 and continues pushing to active bridge port",
            fetchCalls.length === 2 &&
                fetchCalls[1].url ===
                    `${localPrefix}43210/yuyantv-page-capture?rid=req-1&gen=2`,
            fetchCalls[1]
        );

        check(
            "zero external network requests (all fetch URLs strictly localhost)",
            fetchCalls.every(c => c.url.startsWith(localPrefix))
        );

        captureMod.endYuyantvPageCaptureByRequestId("req-1");
        filter2.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "endYuyantvPageCaptureByRequestId stops further localhost POSTs",
            fetchCalls.length === 2
        );

        env.tabRemovedListeners[0](101);
        env.webRequestListeners[0]({
            tabId: 101,
            requestId: "flv-after-remove",
            url: `${streamBase}live.flv?seq=3`
        });
        check(
            "tabs.onRemoved cleans up tab state so subsequent requests are ignored",
            env.createdFilters.length === 2
        );
    } finally {
        global.fetch = origFetch;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testMediaSenderPassiveAndCctvRegression(
    MediaSender,
    senderOutfile
) {
    console.log(
        "\n[4] MediaSender passiveLiveCapture & yuyantv.ts lifecycle tests"
    );

    const roomUrl = ["https://", "www.yuyantv", ".cn/room/88888"].join("");
    const cctvUrl = ["https://", "tv.cctv", ".com/live/cctv1/"].join("");
    const localAddr = ["127", "0", "0", "1"].join(".");

    class FakeHTMLMediaElement {
        constructor(muted = false) {
            this.tagName = "VIDEO";
            this.muted = muted;
            this.paused = false;
            this.pauseCalls = 0;
            this.currentTime = 42;
            this.duration = Infinity;
            this.isConnected = true;
            this.textTracks = [];
        }
        pause() {
            this.pauseCalls++;
            this.paused = true;
        }
        play() {
            this.paused = false;
            return Promise.resolve();
        }
        querySelectorAll() {
            return [];
        }
        addEventListener() {}
        removeEventListener() {}
    }
    class FakeHTMLVideoElement extends FakeHTMLMediaElement {}

    const origWindow = global.window;
    const origDocument = global.document;
    const origHTMLMedia = global.HTMLMediaElement;
    const origHTMLVideo = global.HTMLVideoElement;
    const origMutationObserver = global.MutationObserver;
    const origBrowser = global.browser;

    let lastMutationCallback = null;
    class FakeMutationObserver {
        constructor(cb) {
            this.cb = cb;
            lastMutationCallback = cb;
        }
        observe() {}
        disconnect() {}
    }

    const runtimeMessages = [];
    let currentVideo = new FakeHTMLVideoElement(false);

    global.HTMLMediaElement = FakeHTMLMediaElement;
    global.HTMLVideoElement = FakeHTMLVideoElement;
    global.MutationObserver = FakeMutationObserver;
    global.window = {
        location: { href: roomUrl },
        postMessage: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval
    };
    global.document = {
        title: "Test Room - YuyanTV",
        body: {},
        documentElement: {},
        getElementById: id =>
            id === "dplayerVideo" ? currentVideo : id === "dplayer" ? {} : null,
        querySelector: sel =>
            sel === "#dplayer video" || sel === "video" ? currentVideo : null,
        querySelectorAll: () => []
    };
    global.browser = {
        i18n: { getMessage: k => k },
        storage: {
            sync: {
                get: async () => ({
                    options: {
                        localMediaServerPort: 9555,
                        cctvDebugEnabled: false,
                        chromecastDashStartupPadding: true
                    }
                })
            }
        },
        runtime: {
            sendMessage: async msg => {
                runtimeMessages.push(msg);
                return undefined;
            },
            onMessage: {
                addListener: () => {},
                removeListener: () => {}
            },
            onConnect: {
                addListener: () => {},
                removeListener: () => {}
            },
            connect: () => ({
                onMessage: { addListener: () => {} },
                onDisconnect: { addListener: () => {} },
                postMessage: () => {},
                disconnect: () => {}
            })
        }
    };

    async function runLoadMediaScenario({
        passiveLiveCapture,
        remoteProxy,
        bridgeStartedPayload,
        video
    }) {
        const postedToBridge = [];
        const listeners = [];
        const fakePort = {
            addEventListener: (ev, fn) => {
                if (ev === "message") listeners.push(fn);
            },
            removeEventListener: (ev, fn) => {
                const idx = listeners.indexOf(fn);
                if (idx >= 0) listeners.splice(idx, 1);
            },
            start: () => {},
            postMessage: msg => {
                postedToBridge.push(msg);
                if (
                    msg.subject === "bridge:startYuyantvPassiveHlsServer" ||
                    msg.subject === "bridge:startRemoteMediaServer"
                ) {
                    const reqId = msg.data.requestId;
                    setImmediate(() => {
                        for (const fn of listeners.slice()) {
                            fn({
                                data: {
                                    subject: "mediaCast:mediaServerStarted",
                                    data: {
                                        requestId: reqId,
                                        mediaPath: "/index.m3u8",
                                        subtitlePaths: [],
                                        localAddress: localAddr,
                                        mode: "dash-remux",
                                        ...bridgeStartedPayload
                                    }
                                }
                            });
                        }
                    });
                }
            }
        };

        let capturedLoadRequest = null;
        const fakeSession = {
            sessionId: "sess-1",
            receiver: { label: "chromecast-1" },
            media: [],
            loadMedia: (req, onSuccess) => {
                capturedLoadRequest = req;
                onSuccess({ mediaSessionId: 1, playerState: "PLAYING" });
            },
            stop: () => {}
        };

        const origInit = MediaSender.prototype.init;
        MediaSender.prototype.init = async function () {};
        let sender;
        try {
            sender = new MediaSender({
                mediaUrl: roomUrl,
                mediaElement: video,
                mediaTitle: "Room 88888",
                mediaContentType: "application/x-mpegurl",
                isVideo: true,
                isLive: true,
                passiveLiveCapture,
                remoteProxy,
                forwardPageControls: false,
                syncMediaPosition: false,
                autoRecoverOnIdle: false
            });
        } finally {
            MediaSender.prototype.init = origInit;
        }

        sender.port = fakePort;
        sender.session = fakeSession;
        await sender.loadMedia();
        return { sender, postedToBridge, capturedLoadRequest };
    }

    try {
        const yuyanVideo = new FakeHTMLVideoElement(false);
        const nowMs = Date.now();
        const yuyanRes = await runLoadMediaScenario({
            passiveLiveCapture: true,
            remoteProxy: undefined,
            bridgeStartedPayload: {
                startTime: 32,
                pageDuration: 7200,
                liveEdgeBaseSeconds: 36,
                builtAtMs: nowMs,
                stepSeconds: 2
            },
            video: yuyanVideo
        });

        check(
            "passiveLiveCapture sends bridge:startYuyantvPassiveHlsServer",
            yuyanRes.postedToBridge.some(
                m => m.subject === "bridge:startYuyantvPassiveHlsServer"
            )
        );
        check(
            "passiveLiveCapture sets BUFFERED streamType, hlsDvr: true, and pageDuration: 7200",
            yuyanRes.capturedLoadRequest?.media?.streamType === "BUFFERED" &&
                yuyanRes.capturedLoadRequest?.media?.duration === 7200 &&
                yuyanRes.capturedLoadRequest?.media?.customData?.hlsDvr ===
                    true &&
                yuyanRes.capturedLoadRequest?.media?.customData
                    ?.pageDuration === 7200,
            yuyanRes.capturedLoadRequest?.media
        );
        check(
            "passiveLiveCapture preserves bridge startTime: 32 without 60s DVR margin clamp",
            yuyanRes.capturedLoadRequest?.currentTime === 32,
            yuyanRes.capturedLoadRequest?.currentTime
        );
        check(
            "passiveLiveCapture mutes page <video> without ever calling pause()",
            yuyanVideo.muted === true && yuyanVideo.pauseCalls === 0
        );

        const rebuiltVideo = new FakeHTMLVideoElement(false);
        yuyanRes.sender.prepareUpdatedMediaElement(rebuiltVideo);
        check(
            "rebuilt <video> is automatically muted without pause; old video muted state restored",
            rebuiltVideo.muted === true &&
                rebuiltVideo.pauseCalls === 0 &&
                yuyanVideo.muted === false
        );

        yuyanRes.sender.stop(false);
        check(
            "stop() restores rebuilt <video> original unmuted state",
            rebuiltVideo.muted === false
        );

        const cctvVideo = new FakeHTMLVideoElement(false);
        const cctvRes = await runLoadMediaScenario({
            passiveLiveCapture: false,
            remoteProxy: {
                referer: cctvUrl,
                hlsLive: true
            },
            bridgeStartedPayload: {
                startTime: 32,
                pageDuration: 7200,
                liveEdgeBaseSeconds: 36,
                builtAtMs: nowMs,
                stepSeconds: 4
            },
            video: cctvVideo
        });
        check(
            "CCTV isHlsDvr branch retains 60s forward-seek margin clamp (zero regression)",
            cctvRes.capturedLoadRequest?.currentTime === 0,
            cctvRes.capturedLoadRequest?.currentTime
        );
        cctvRes.sender.stop(false);

        const origInit2 = MediaSender.prototype.init;
        MediaSender.prototype.init = async function () {};
        try {
            currentVideo = new FakeHTMLVideoElement(false);
            delete require.cache[require.resolve(senderOutfile)];
            require(senderOutfile);
            check(
                "yuyantv.ts registers window.__fxCastYuyantv and mutes initial <video> without pause",
                Boolean(global.window.__fxCastYuyantv) &&
                    currentVideo.muted === true &&
                    currentVideo.pauseCalls === 0
            );

            const nextVideo = new FakeHTMLVideoElement(false);
            const firstVideo = currentVideo;
            currentVideo = nextVideo;
            if (typeof lastMutationCallback === "function") {
                lastMutationCallback([]);
            }
            check(
                "yuyantv.ts MutationObserver mutes rebuilt <video> without pause and restores old video",
                nextVideo.muted === true &&
                    nextVideo.pauseCalls === 0 &&
                    firstVideo.muted === false
            );
        } finally {
            MediaSender.prototype.init = origInit2;
        }
    } finally {
        global.window = origWindow;
        global.document = origDocument;
        global.HTMLMediaElement = origHTMLMedia;
        global.HTMLVideoElement = origHTMLVideo;
        global.MutationObserver = origMutationObserver;
        global.browser = origBrowser;
    }
}

function isFlvHeaderBytes(buf) {
    if (!buf || buf.byteLength < 3) return false;
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    return u8[0] === 0x46 && u8[1] === 0x4c && u8[2] === 0x56;
}

async function testBugRepro1ActiveCastingProbe(captureMod) {
    console.log("\n[6] BUG_REPRO_1: D1 active casting probe & popup reopen");
    const env = createFakeBrowserEnv();
    const roomUrl = ["https://", "www.yuyantv", ".cn/room/551893"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    env.existingTabs.push({ id: 296, url: roomUrl });

    let reinjectCalled = 0;
    let triggerCastCalls = [];
    const executedFiles = [];
    env.stubBrowser.scripting.executeScript = async opts => {
        env.executedScripts.push(opts);
        if (opts.files) {
            executedFiles.push(...opts.files);
            return [{ result: undefined }];
        }
        if (typeof opts.func === "function") {
            const src = String(opts.func);
            if (src.includes("isCasting")) {
                // Multi-frame response: subframe undefined + main frame "casting".
                return [{ result: undefined }, { result: "casting" }];
            }
            if (src.includes("reinject")) {
                reinjectCalled++;
                return [{ result: { status: "started" } }];
            }
        }
        return [{ result: undefined }];
    };

    const origBrowser = global.browser;
    const origFetch = global.fetch;
    global.browser = env.stubBrowser;

    const fetchCalls = [];
    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            body: init?.body ? new Uint8Array(init.body) : new Uint8Array(0)
        });
        return { status: 204, ok: true };
    };

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        captureMod.beginYuyantvPageCapture(296, "req-active-1");
        env.webRequestListeners[0]({
            tabId: 296,
            requestId: "flv-active-1",
            url: `${streamBase}room551893.flv`
        });
        const filter = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const initial = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter.ondata({ data: initial.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-active-1", 43211);
        await new Promise(r => setTimeout(r, 10));

        // Reset scripts observed during initYuyantvPageCapture so we assert only startYuyantvCast().
        executedFiles.length = 0;

        await captureMod.startYuyantvCast(296, {
            triggerCast: async id => {
                triggerCastCalls.push(id);
            },
            isCastInstanceDestroyedError: err =>
                err instanceof Error &&
                err.name === "CastInstanceDestroyedError"
        });

        check(
            "BUG_REPRO_1: casting tab invokes triggerCast(tabId) once",
            triggerCastCalls.length === 1 && triggerCastCalls[0] === 296,
            triggerCastCalls
        );
        check(
            "BUG_REPRO_1: casting tab skips watcher/sender reinjection and never calls reinject()",
            reinjectCalled === 0 && executedFiles.length === 0,
            { reinjectCalled, executedFiles }
        );
        check(
            "BUG_REPRO_1: casting tab never emits yuyantv:endPageCapture",
            !env.sentRuntimeMessages.some(
                m => m?.subject === "yuyantv:endPageCapture"
            )
        );

        filter.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "BUG_REPRO_1: background activeRequestId and passive push stay alive after popup reopen",
            fetchCalls.length === 2 &&
                fetchCalls[1].url.includes("rid=req-active-1&gen=1"),
            fetchCalls.map(c => c.url)
        );
    } finally {
        global.fetch = origFetch;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testBugRepro2RequestIdAndObserverGuard(
    captureMod,
    MediaSender,
    senderOutfile
) {
    console.log(
        "\n[7] BUG_REPRO_2: D2 cross-generation requestId & videoObserver guard"
    );

    const roomUrl = ["https://", "www.yuyantv", ".cn/room/77777"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");

    class FakeVideo {
        constructor(muted = false) {
            this.tagName = "VIDEO";
            this.muted = muted;
            this.paused = false;
            this.pauseCalls = 0;
            this.currentTime = 10;
            this.duration = Infinity;
            this.isConnected = true;
            this.textTracks = [];
        }
        pause() {
            this.pauseCalls++;
            this.paused = true;
        }
        play() {
            this.paused = false;
            return Promise.resolve();
        }
        querySelectorAll() {
            return [];
        }
        addEventListener() {}
        removeEventListener() {}
    }

    const origWindow = global.window;
    const origDocument = global.document;
    const origHTMLMedia = global.HTMLMediaElement;
    const origHTMLVideo = global.HTMLVideoElement;
    const origMutationObserver = global.MutationObserver;
    const origBrowser = global.browser;
    const origFetch = global.fetch;

    const env = createFakeBrowserEnv();
    env.existingTabs.push({ id: 202, url: roomUrl });

    const createdObservers = [];
    class TrackedMutationObserver {
        constructor(cb) {
            this.cb = cb;
            this.disconnected = false;
            createdObservers.push(this);
        }
        observe() {}
        disconnect() {
            this.disconnected = true;
        }
    }

    let currentVideo = new FakeVideo(false);
    const runtimeEndMessages = [];
    env.stubBrowser.runtime.sendMessage = async msg => {
        env.sentRuntimeMessages.push(msg);
        if (msg?.subject === "yuyantv:endPageCapture") {
            runtimeEndMessages.push(msg);
            for (const fn of env.runtimeMessageListeners) {
                fn(msg, { tab: { id: 202 } });
            }
        }
        return undefined;
    };

    const fetchCalls = [];
    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            bodyBytes: init?.body ? init.body.byteLength : 0
        });
        return { status: 204, ok: true };
    };

    global.HTMLMediaElement = FakeVideo;
    global.HTMLVideoElement = FakeVideo;
    global.MutationObserver = TrackedMutationObserver;
    global.window = {
        location: { href: roomUrl },
        postMessage: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval
    };
    global.document = {
        title: "Room 77777",
        body: {},
        documentElement: {},
        getElementById: id =>
            id === "dplayerVideo" ? currentVideo : id === "dplayer" ? {} : null,
        querySelector: sel =>
            sel === "#dplayer video" || sel === "video" ? currentVideo : null,
        querySelectorAll: () => []
    };
    global.browser = env.stubBrowser;

    const origInit = MediaSender.prototype.init;
    MediaSender.prototype.init = async function () {};

    try {
        // Part A: MediaSender records lastStoppedMediaServerRequestId before clearing active id.
        const ms = new MediaSender({
            mediaUrl: roomUrl,
            mediaElement: currentVideo,
            isVideo: true,
            isLive: true,
            passiveLiveCapture: true
        });
        const posted = [];
        ms.port = {
            postMessage: m => posted.push(m),
            addEventListener: () => {},
            removeEventListener: () => {}
        };
        ms.activeMediaServerRequestId = "req-media-1";
        const activeBeforeStop =
            typeof ms.getActiveMediaServerRequestId === "function"
                ? ms.getActiveMediaServerRequestId()
                : undefined;
        ms.stop(false);
        const activeAfterStop =
            typeof ms.getActiveMediaServerRequestId === "function"
                ? ms.getActiveMediaServerRequestId()
                : undefined;
        const lastStoppedAfterStop =
            typeof ms.getLastStoppedMediaServerRequestId === "function"
                ? ms.getLastStoppedMediaServerRequestId()
                : undefined;

        check(
            "BUG_REPRO_2: MediaSender exposes active & lastStoppedMediaServerRequestId across stop()",
            activeBeforeStop === "req-media-1" &&
                activeAfterStop === undefined &&
                lastStoppedAfterStop === "req-media-1" &&
                posted.some(m => m.subject === "bridge:stopMediaServer"),
            { activeBeforeStop, activeAfterStop, lastStoppedAfterStop }
        );

        // Part B: yuyantv.ts cross-generation onStopped protection against stale requestId & observer disconnect.
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        captureMod.beginYuyantvPageCapture(202, "req-new");
        env.webRequestListeners[0]({
            tabId: 202,
            requestId: "flv-202",
            url: `${streamBase}room77777.flv`
        });
        const filter = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-new", 43212);
        await new Promise(r => setTimeout(r, 10));

        const origNow = Date.now;
        let fakeNow = 10_000;
        Date.now = () => fakeNow;

        const createdSenders = [];
        globalThis.__yuyantvTestSenders = createdSenders;

        try {
            delete require.cache[require.resolve(senderOutfile)];
            require(senderOutfile);

            // Scenario 1: sender1 has NO requestId yet; reinject creates sender2.
            fakeNow += 2000;
            const resReinject = global.window.__fxCastYuyantv.reinject();
            check(
                "BUG_REPRO_2: reinject creates second sender after debounce window",
                resReinject?.status === "started" &&
                    createdSenders.length === 2,
                { resReinject, count: createdSenders.length }
            );

            check(
                "BUG_REPRO_2: old sender without requestId does not emit yuyantv:endPageCapture",
                runtimeEndMessages.length === 0,
                runtimeEndMessages
            );

            // Simulate late onStopped from an older sender that had a stale requestId "req-old".
            const staleSender = createdSenders[0];
            if (staleSender) {
                staleSender.stopped = false;
                staleSender.port = { postMessage: () => {} };
                staleSender.activeMediaServerRequestId = "req-old";
                staleSender.stop(false);
            }

            const lastMsg = runtimeEndMessages[runtimeEndMessages.length - 1];
            check(
                "BUG_REPRO_2: stale sender onStopped passes its own requestId and never kills req-new",
                lastMsg?.data?.requestId === "req-old",
                lastMsg
            );

            const newestObserver =
                createdObservers[createdObservers.length - 1];
            check(
                "BUG_REPRO_2: stale sender onStopped never disconnects active sender videoObserver",
                Boolean(newestObserver) && newestObserver.disconnected === false
            );

            // Feed continuation bytes to prove req-new is still alive in background.
            filter.ondata({ data: s.audio2.buffer.slice(0) });
            await new Promise(r => setTimeout(r, 10));
            check(
                "BUG_REPRO_2: background capture req-new continues pushing after stale onStopped",
                fetchCalls.length === 2 &&
                    fetchCalls[1].url.includes("rid=req-new&gen=1"),
                fetchCalls.map(c => c.url)
            );
        } finally {
            delete globalThis.__yuyantvTestSenders;
            Date.now = origNow;
        }
    } finally {
        MediaSender.prototype.init = origInit;
        global.fetch = origFetch;
        global.window = origWindow;
        global.document = origDocument;
        global.HTMLMediaElement = origHTMLMedia;
        global.HTMLVideoElement = origHTMLVideo;
        global.MutationObserver = origMutationObserver;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testBugRepro3DestroyCastInstance(castManagerOutfile) {
    console.log(
        "\n[8] BUG_REPRO_3: D3 destroyCastInstance cleanup & sibling tab guard"
    );

    const env = createFakeBrowserEnv();
    const roomUrl = ["https://", "www.yuyantv", ".cn/room/303"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    env.existingTabs.push({ id: 303, url: roomUrl });

    const origBrowser = global.browser;
    const origFetch = global.fetch;
    global.browser = env.stubBrowser;
    if (typeof global.window.matchMedia !== "function") {
        global.window.matchMedia = () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {}
        });
    }

    const fetchCalls = [];
    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            bodyBytes: init?.body ? init.body.byteLength : 0
        });
        return { status: 204, ok: true };
    };

    delete require.cache[require.resolve(castManagerOutfile)];
    const { castManager, captureMod } = require(castManagerOutfile);

    function makeFakeContentPort(tabId, frameId) {
        const disconnectListeners = [];
        return {
            name: "trusted-cast",
            sender: { tab: { id: tabId, url: roomUrl }, frameId },
            onMessage: { addListener: () => {}, removeListener: () => {} },
            onDisconnect: {
                addListener: fn => disconnectListeners.push(fn),
                removeListener: () => {}
            },
            postMessage: () => {},
            disconnect: () => {},
            triggerDisconnect() {
                for (const fn of disconnectListeners.slice()) fn();
            }
        };
    }

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        captureMod.beginYuyantvPageCapture(303, "req-tab303");
        env.webRequestListeners[0]({
            tabId: 303,
            requestId: "flv-tab303",
            url: `${streamBase}tab303.flv`
        });
        const filter = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-tab303", 43213);
        await new Promise(r => setTimeout(r, 10));

        const portA = makeFakeContentPort(303, 0);
        const portB = makeFakeContentPort(303, 1);
        await castManager.createInstance(portA, undefined, true);
        await castManager.createInstance(portB, undefined, true);

        // Destroying portA while portB is still active on tabId=303 must NOT stop capture.
        portA.triggerDisconnect();
        filter.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "BUG_REPRO_3: destroying one instance while sibling exists on same tab preserves capture",
            fetchCalls.length === 2,
            fetchCalls.map(c => c.url)
        );

        // Destroying the last active instance on tabId=303 MUST stop capture.
        portB.triggerDisconnect();
        filter.ondata({ data: s.inter2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "BUG_REPRO_3: destroying last instance on tab calls endYuyantvPageCapture(tabId)",
            fetchCalls.length === 2,
            fetchCalls.map(c => c.url)
        );
    } finally {
        global.fetch = origFetch;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testBugRepro4SnapshotResetRecovery(captureMod) {
    console.log(
        "\n[9] BUG_REPRO_4: D4 snapshot failure / 409 resync / FIFO backpressure drop"
    );

    const env = createFakeBrowserEnv();
    const roomUrl = ["https://", "www.yuyantv", ".cn/room/40404"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    env.existingTabs.push({ id: 404, url: roomUrl });

    const origBrowser = global.browser;
    const origFetch = global.fetch;
    global.browser = env.stubBrowser;

    const s = buildSampleFlvTags();
    const fullPrefix = concatBytes([
        makeFlvHeader(),
        s.script,
        s.videoSeq,
        s.audioSeq,
        s.keyframe1,
        s.audio1
    ]);

    try {
        // 4a: Initial snapshot returns HTTP 500 -> drops queued headless continuation, resets snapshotSent, resends full FLV header snapshot on next frame.
        {
            const posts = [];
            let firstCall = true;
            global.fetch = async (url, init) => {
                const bytes = new Uint8Array(init.body);
                posts.push({ url: String(url), bytes });
                if (firstCall) {
                    firstCall = false;
                    return { status: 500, ok: false };
                }
                return { status: 204, ok: true };
            };

            captureMod._resetYuyantvPageCaptureForTests();
            captureMod.initYuyantvPageCapture();
            await new Promise(r => setImmediate(r));

            captureMod.beginYuyantvPageCapture(404, "req-500");
            env.webRequestListeners[0]({
                tabId: 404,
                requestId: "flv-500",
                url: `${streamBase}a.flv`
            });
            const filter = env.createdFilters[env.createdFilters.length - 1];
            filter.ondata({ data: fullPrefix.buffer.slice(0) });
            // Queue a headless continuation chunk while port is not armed yet.
            filter.ondata({ data: s.audio2.buffer.slice(0) });
            captureMod.armYuyantvPageCapture("req-500", 43214);
            await new Promise(r => setTimeout(r, 15));

            // Next frame arrives after 500 failure -> must emit a fresh FLV-headed snapshot.
            filter.ondata({ data: s.keyframe2.buffer.slice(0) });
            await new Promise(r => setTimeout(r, 15));

            check(
                "BUG_REPRO_4a: non-2xx on initial snapshot drops queued headless chunks and resends FLV-headed snapshot",
                posts.length === 2 &&
                    isFlvHeaderBytes(posts[0].bytes) &&
                    isFlvHeaderBytes(posts[1].bytes),
                posts.map(p => ({
                    len: p.bytes.byteLength,
                    flv: isFlvHeaderBytes(p.bytes)
                }))
            );
        }

        // 4b: Network throw on initial snapshot -> resets snapshotSent and resends FLV-headed snapshot.
        {
            const posts = [];
            let shouldThrow = true;
            global.fetch = async (url, init) => {
                const bytes = new Uint8Array(init.body);
                posts.push({ url: String(url), bytes });
                if (shouldThrow) {
                    shouldThrow = false;
                    throw new Error("ECONNRESET");
                }
                return { status: 204, ok: true };
            };

            captureMod._resetYuyantvPageCaptureForTests();
            captureMod.initYuyantvPageCapture();
            await new Promise(r => setImmediate(r));

            captureMod.beginYuyantvPageCapture(404, "req-err");
            env.webRequestListeners[0]({
                tabId: 404,
                requestId: "flv-err",
                url: `${streamBase}b.flv`
            });
            const filter = env.createdFilters[env.createdFilters.length - 1];
            filter.ondata({ data: fullPrefix.buffer.slice(0) });
            filter.ondata({ data: s.audio2.buffer.slice(0) });
            captureMod.armYuyantvPageCapture("req-err", 43214);
            await new Promise(r => setTimeout(r, 15));

            filter.ondata({ data: s.keyframe2.buffer.slice(0) });
            await new Promise(r => setTimeout(r, 15));

            check(
                "BUG_REPRO_4b: POST exception on initial snapshot resets snapshotSent and resends FLV-headed snapshot",
                posts.length === 2 &&
                    isFlvHeaderBytes(posts[0].bytes) &&
                    isFlvHeaderBytes(posts[1].bytes),
                posts.map(p => ({
                    len: p.bytes.byteLength,
                    flv: isFlvHeaderBytes(p.bytes)
                }))
            );
        }

        // 4c: Bridge HTTP 409 on continuation -> clears同gen queued headless chunks and resends FLV-headed snapshot.
        {
            const posts = [];
            global.fetch = async (url, init) => {
                const bytes = new Uint8Array(init.body);
                posts.push({ url: String(url), bytes });
                if (posts.length === 2) {
                    return { status: 409, ok: false };
                }
                return { status: 204, ok: true };
            };

            captureMod._resetYuyantvPageCaptureForTests();
            captureMod.initYuyantvPageCapture();
            await new Promise(r => setImmediate(r));

            captureMod.beginYuyantvPageCapture(404, "req-409");
            env.webRequestListeners[0]({
                tabId: 404,
                requestId: "flv-409",
                url: `${streamBase}c.flv`
            });
            const filter = env.createdFilters[env.createdFilters.length - 1];
            filter.ondata({ data: fullPrefix.buffer.slice(0) });
            filter.ondata({ data: s.audio2.buffer.slice(0) });
            filter.ondata({ data: s.inter2.buffer.slice(0) });
            captureMod.armYuyantvPageCapture("req-409", 43214);
            await new Promise(r => setTimeout(r, 15));

            filter.ondata({ data: s.keyframe2.buffer.slice(0) });
            await new Promise(r => setTimeout(r, 15));

            check(
                "BUG_REPRO_4c: HTTP 409 clears queued headless chunks and resends FLV-headed snapshot on next frame",
                posts.length === 3 &&
                    isFlvHeaderBytes(posts[0].bytes) &&
                    !isFlvHeaderBytes(posts[1].bytes) &&
                    isFlvHeaderBytes(posts[2].bytes),
                posts.map(p => ({
                    len: p.bytes.byteLength,
                    flv: isFlvHeaderBytes(p.bytes)
                }))
            );
        }

        // 4d: 16MB FIFO backpressure drops initial snapshot -> clears headless chunks and resends FLV-headed snapshot.
        {
            const posts = [];
            global.fetch = async (url, init) => {
                const bytes = new Uint8Array(init.body);
                posts.push({ url: String(url), bytes });
                return { status: 204, ok: true };
            };

            captureMod._resetYuyantvPageCaptureForTests();
            captureMod.initYuyantvPageCapture();
            await new Promise(r => setImmediate(r));

            captureMod.beginYuyantvPageCapture(404, "req-fifo");
            env.webRequestListeners[0]({
                tabId: 404,
                requestId: "flv-fifo",
                url: `${streamBase}d.flv`
            });
            const filter = env.createdFilters[env.createdFilters.length - 1];
            filter.ondata({ data: fullPrefix.buffer.slice(0) });

            // Push >16MB of continuation tags before arming to evict initial snapshot via FIFO shift().
            const bigPayload = new Uint8Array(6 * 1024 * 1024);
            bigPayload[0] = 0x27;
            bigPayload[1] = 0x01;
            const bigTag1 = makeFlvTag(9, 15000, bigPayload);
            const bigTag2 = makeFlvTag(9, 16000, bigPayload);
            const bigTag3 = makeFlvTag(9, 17000, bigPayload);
            filter.ondata({ data: bigTag1.buffer.slice(0) });
            filter.ondata({ data: bigTag2.buffer.slice(0) });
            filter.ondata({ data: bigTag3.buffer.slice(0) });

            // Next frame triggers fresh initial snapshot; then arm port.
            filter.ondata({ data: s.keyframe2.buffer.slice(0) });
            captureMod.armYuyantvPageCapture("req-fifo", 43214);
            await new Promise(r => setTimeout(r, 20));

            check(
                "BUG_REPRO_4d: 16MB FIFO eviction of initial snapshot resets snapshotSent so first armed POST starts with FLV header",
                posts.length >= 1 && isFlvHeaderBytes(posts[0].bytes),
                posts.map(p => ({
                    len: p.bytes.byteLength,
                    flv: isFlvHeaderBytes(p.bytes)
                }))
            );
        }
    } finally {
        global.fetch = origFetch;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testPreservationStartYuyantvCast(captureMod) {
    console.log(
        "\n[10] PRESERVATION: idle / absent / CastInstanceDestroyedError fallback"
    );
    const env = createFakeBrowserEnv();
    const roomUrl = ["https://", "www.yuyantv", ".cn/room/50505"].join("");
    env.existingTabs.push({ id: 505, url: roomUrl });

    const origBrowser = global.browser;
    global.browser = env.stubBrowser;
    captureMod._resetYuyantvPageCaptureForTests();

    try {
        // Case 1: idle -> injects watcher + reinject(), never injects yuyantv.js.
        {
            const files = [];
            let reinjectCalls = 0;
            env.stubBrowser.scripting.executeScript = async opts => {
                if (opts.files) {
                    files.push(...opts.files);
                    return [{ result: undefined }];
                }
                const src = String(opts.func);
                if (src.includes("isCasting")) return [{ result: "idle" }];
                if (src.includes("reinject")) {
                    reinjectCalls++;
                    return [{ result: { status: "started" } }];
                }
                return [{ result: undefined }];
            };
            await captureMod.startYuyantvCast(505, {
                triggerCast: async () => {
                    throw new Error("should not call triggerCast on idle");
                }
            });
            check(
                "PRESERVATION: idle state injects watcher and calls reinject() without yuyantv.js",
                reinjectCalls === 1 &&
                    files.includes("cast/senders/yuyantvWatcher.js") &&
                    !files.includes("cast/senders/yuyantv.js"),
                { reinjectCalls, files }
            );
        }

        // Case 2: absent -> injects watcher + yuyantv.js.
        {
            const files = [];
            env.stubBrowser.scripting.executeScript = async opts => {
                if (opts.files) {
                    files.push(...opts.files);
                    return [{ result: undefined }];
                }
                const src = String(opts.func);
                if (src.includes("isCasting")) return [{ result: "absent" }];
                return [{ result: undefined }];
            };
            await captureMod.startYuyantvCast(505, {
                triggerCast: async () => {
                    throw new Error("should not call triggerCast on absent");
                }
            });
            check(
                "PRESERVATION: absent state injects watcher and yuyantv.js",
                files.includes("cast/senders/yuyantvWatcher.js") &&
                    files.includes("cast/senders/yuyantv.js"),
                files
            );
        }

        // Case 3: casting + CastInstanceDestroyedError -> falls back to watcher + reinject().
        {
            const files = [];
            let reinjectCalls = 0;
            env.stubBrowser.scripting.executeScript = async opts => {
                if (opts.files) {
                    files.push(...opts.files);
                    return [{ result: undefined }];
                }
                const src = String(opts.func);
                if (src.includes("isCasting")) return [{ result: "casting" }];
                if (src.includes("reinject")) {
                    reinjectCalls++;
                    return [{ result: { status: "started" } }];
                }
                return [{ result: undefined }];
            };
            const destroyedErr = new Error("destroyed");
            destroyedErr.name = "CastInstanceDestroyedError";
            await captureMod.startYuyantvCast(505, {
                triggerCast: async () => {
                    throw destroyedErr;
                }
            });
            check(
                "PRESERVATION: casting + CastInstanceDestroyedError falls back to watcher + reinject()",
                reinjectCalls === 1 &&
                    files.includes("cast/senders/yuyantvWatcher.js"),
                { reinjectCalls, files }
            );
        }
    } finally {
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testE2eMuteReopenAndStopRestore(
    captureMod,
    MediaSender,
    senderOutfile
) {
    console.log(
        "\n[11] E2E: page <video> mute-without-pause, popup reopen continuity & stop restore"
    );

    const roomUrl = ["https://", "www.yuyantv", ".cn/room/60606"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    const env = createFakeBrowserEnv();
    env.existingTabs.push({ id: 606, url: roomUrl });

    class FakeVideo {
        constructor(muted = false) {
            this.tagName = "VIDEO";
            this.muted = muted;
            this.paused = false;
            this.pauseCalls = 0;
            this.currentTime = 20;
            this.duration = Infinity;
            this.isConnected = true;
            this.textTracks = [];
        }
        pause() {
            this.pauseCalls++;
            this.paused = true;
        }
        play() {
            this.paused = false;
            return Promise.resolve();
        }
        querySelectorAll() {
            return [];
        }
        addEventListener() {}
        removeEventListener() {}
    }

    const origWindow = global.window;
    const origDocument = global.document;
    const origHTMLMedia = global.HTMLMediaElement;
    const origHTMLVideo = global.HTMLVideoElement;
    const origMutationObserver = global.MutationObserver;
    const origBrowser = global.browser;
    const origFetch = global.fetch;
    const origInit = MediaSender.prototype.init;

    const pageVideo = new FakeVideo(false);
    const unloadListeners = {};
    const fetchCalls = [];
    let triggerCastCount = 0;

    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            bytes: new Uint8Array(init.body)
        });
        return { status: 204, ok: true };
    };

    env.stubBrowser.runtime.sendMessage = async msg => {
        env.sentRuntimeMessages.push(msg);
        for (const fn of env.runtimeMessageListeners) {
            fn(msg, { tab: { id: 606 } });
        }
        return undefined;
    };
    env.stubBrowser.scripting.executeScript = async opts => {
        if (typeof opts.func === "function") {
            return [{ result: opts.func() }];
        }
        return [{ result: undefined }];
    };

    global.HTMLMediaElement = FakeVideo;
    global.HTMLVideoElement = FakeVideo;
    global.MutationObserver = class {
        observe() {}
        disconnect() {}
    };
    global.window = {
        location: { href: roomUrl },
        postMessage: () => {},
        addEventListener: (ev, fn) => {
            unloadListeners[ev] = fn;
        },
        removeEventListener: () => {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval
    };
    global.document = {
        title: "E2E Room",
        body: {},
        documentElement: {},
        getElementById: id =>
            id === "dplayerVideo" ? pageVideo : id === "dplayer" ? {} : null,
        querySelector: sel =>
            sel === "#dplayer video" || sel === "video" ? pageVideo : null,
        querySelectorAll: () => []
    };
    global.browser = env.stubBrowser;
    MediaSender.prototype.init = async function () {};

    const capturedSenders = [];
    globalThis.__yuyantvTestSenders = capturedSenders;

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        delete require.cache[require.resolve(senderOutfile)];
        require(senderOutfile);

        const activeSender = capturedSenders[0];
        activeSender.port = { postMessage: () => {} };
        activeSender.activeMediaServerRequestId = "req-e2e";

        check(
            "E2E: initial cast mutes page <video> with zero pause() calls",
            pageVideo.muted === true && pageVideo.pauseCalls === 0
        );

        captureMod.beginYuyantvPageCapture(606, "req-e2e");
        env.webRequestListeners[0]({
            tabId: 606,
            requestId: "flv-e2e-1",
            url: `${streamBase}e2e.flv`
        });
        const filter1 = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter1.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-e2e", 43215);
        await new Promise(r => setTimeout(r, 10));

        // Reopen popup mid-cast -> must call triggerCast, keep streaming, keep muted without pause.
        await captureMod.startYuyantvCast(606, {
            triggerCast: async () => {
                triggerCastCount++;
            }
        });
        filter1.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));

        check(
            "E2E: popup reopen preserves active push & page <video> muted without pause()",
            triggerCastCount === 1 &&
                fetchCalls.length === 2 &&
                pageVideo.muted === true &&
                pageVideo.pauseCalls === 0
        );

        // Stop cast -> ends capture and restores original page <video> muted state.
        activeSender.stop(true);
        filter1.ondata({ data: s.inter2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));

        check(
            "E2E: stopping cast ends page capture and restores original page <video> muted=false",
            fetchCalls.length === 2 &&
                pageVideo.muted === false &&
                pageVideo.pauseCalls === 0
        );
    } finally {
        delete globalThis.__yuyantvTestSenders;
        MediaSender.prototype.init = origInit;
        global.fetch = origFetch;
        global.window = origWindow;
        global.document = origDocument;
        global.HTMLMediaElement = origHTMLMedia;
        global.HTMLVideoElement = origHTMLVideo;
        global.MutationObserver = origMutationObserver;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

function testSourceComplianceSentinels() {
    console.log("\n[5] Source compliance sentinels");
    const yuyantvOnlyFiles = [
        "extension/src/lib/flvTagFramer.ts",
        "extension/src/background/yuyantvPageCapture.ts",
        "extension/src/lib/yuyantvRecovery.ts",
        "extension/src/cast/senders/yuyantvWatcher.ts",
        "extension/src/cast/senders/yuyantv.ts"
    ];
    const allWhitelistFiles = [
        ...yuyantvOnlyFiles,
        "extension/src/background/background.ts",
        "extension/src/background/menus.ts",
        "extension/src/background/castManager.ts",
        "extension/src/cast/senders/media.ts",
        "bridge/src/bridge/components/yuyantvPassiveHlsServer.ts",
        "test/bridge/yuyantvPassiveHls.js",
        "test/senders/yuyantvCastAndRecovery.js"
    ];

    const forbiddenExternalFileRe = new RegExp(
        [
            "live" + "Room\\.js",
            "\\.h" + "ar\\b",
            "\\.lo" + "g\\b(?!\\s*\\()",
            "\\.mem" + "ory/"
        ].join("|"),
        "i"
    );
    const forbiddenDateRe = new RegExp("\\b20" + "2\\d-\\d{2}-\\d{2}\\b");
    const forbiddenMainWorldRe = new RegExp(
        ["world\\s*:\\s*[\"']", "MAIN", "[\"']"].join("")
    );
    const forbiddenReloadRe = new RegExp(
        ["\\blocation\\.", "reload\\s*\\("].join("")
    );

    for (const rel of allWhitelistFiles) {
        const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        check(
            `${rel}: zero external filename/path references`,
            !forbiddenExternalFileRe.test(content)
        );
        check(
            `${rel}: zero dates in source/comments`,
            !forbiddenDateRe.test(content)
        );
        check(
            `${rel}: zero MAIN world injection`,
            !forbiddenMainWorldRe.test(content)
        );
    }

    for (const rel of yuyantvOnlyFiles) {
        const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        check(
            `${rel}: zero location.reload() calls`,
            !forbiddenReloadRe.test(content)
        );
    }

    const captureSrc = fs.readFileSync(
        path.join(repoRoot, "extension/src/background/yuyantvPageCapture.ts"),
        "utf8"
    );
    check(
        "yuyantvPageCapture.ts: zero static castManager import (no circular dependency)",
        !/from\s+["']\.\/castManager["']/.test(captureSrc)
    );
}

async function testFuse1SameRoomQueryHashAndCrossRoomCleanup(captureMod) {
    console.log(
        "\n[12] FUSE_1: same-room query/hash preservation & cross-room/leave cleanup"
    );
    const env = createFakeBrowserEnv();
    const room551893Base = ["https://", "yuyantv", ".cn/room/551893"].join("");
    const room999999Url = ["https://", "yuyantv", ".cn/room/999999"].join("");
    const otherSiteUrl = ["https://", "example.invalid", "/home"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    const initialUrl = `${room551893Base}?scheduleId=undefined`;
    env.existingTabs.push({ id: 707, url: initialUrl });

    const origBrowser = global.browser;
    const origFetch = global.fetch;
    global.browser = env.stubBrowser;

    const fetchCalls = [];
    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            bodyBytes: init?.body ? init.body.byteLength : 0
        });
        return { status: 204, ok: true };
    };

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        captureMod.beginYuyantvPageCapture(707, "req-fuse-1");
        env.webRequestListeners[0]({
            tabId: 707,
            requestId: "flv-fuse-1",
            url: `${streamBase}room551893.flv`
        });
        const filter1 = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter1.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-fuse-1", 43220);
        await new Promise(r => setTimeout(r, 10));

        // Positive: same-room query/hash update preserves capture & activeRequestId.
        env.tabUpdatedListeners[0](
            707,
            { url: `${room551893Base}?scheduleId=123#chat` },
            { id: 707, url: `${room551893Base}?scheduleId=123#chat` }
        );
        filter1.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "FUSE_1: same-room query/hash update keeps capture and activeRequestId alive",
            fetchCalls.length === 2 &&
                fetchCalls[1].url.includes("rid=req-fuse-1&gen=1"),
            fetchCalls.map(c => c.url)
        );

        // Negative guardrail 1: switching to another room cleans up old tab state.
        env.tabUpdatedListeners[0](
            707,
            { url: room999999Url },
            { id: 707, url: room999999Url }
        );
        filter1.ondata({ data: s.inter2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "FUSE_1: cross-room navigation cleans up previous capture state",
            fetchCalls.length === 2,
            fetchCalls.map(c => c.url)
        );

        // Negative guardrail 2: navigating away from YuyanTV cleans up tab state and ignores subsequent .flv.
        captureMod.beginYuyantvPageCapture(707, "req-fuse-2");
        env.webRequestListeners[0]({
            tabId: 707,
            requestId: "flv-fuse-2",
            url: `${streamBase}room999999.flv`
        });
        const filter2 = env.createdFilters[1];
        filter2.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-fuse-2", 43220);
        await new Promise(r => setTimeout(r, 10));

        env.tabUpdatedListeners[0](
            707,
            { url: otherSiteUrl },
            { id: 707, url: otherSiteUrl }
        );
        filter2.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        env.webRequestListeners[0]({
            tabId: 707,
            requestId: "flv-after-leave",
            url: `${streamBase}other.flv`
        });
        check(
            "FUSE_1: navigating away from YuyanTV cleans up tab state and ignores later .flv",
            fetchCalls.length === 3 && env.createdFilters.length === 2,
            {
                fetchCount: fetchCalls.length,
                filterCount: env.createdFilters.length
            }
        );
    } finally {
        global.fetch = origFetch;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function testFuse2ReinjectStopReceiverAndFailClosedTriggerCast(
    captureMod,
    MediaSender,
    senderOutfile
) {
    console.log(
        "\n[13] FUSE_2: reinject stops receiver + scoped requestId & fail-closed triggerCast"
    );

    const roomUrl = ["https://", "www.yuyantv", ".cn/room/80808"].join("");
    const streamBase = ["https://", "stream.invalid", "/live/"].join("");
    const env = createFakeBrowserEnv();
    env.existingTabs.push({ id: 808, url: roomUrl });

    class FakeVideo {
        constructor(muted = false) {
            this.tagName = "VIDEO";
            this.muted = muted;
            this.paused = false;
            this.pauseCalls = 0;
            this.currentTime = 15;
            this.duration = Infinity;
            this.isConnected = true;
            this.textTracks = [];
        }
        pause() {
            this.pauseCalls++;
            this.paused = true;
        }
        play() {
            this.paused = false;
            return Promise.resolve();
        }
        querySelectorAll() {
            return [];
        }
        addEventListener() {}
        removeEventListener() {}
    }

    const origWindow = global.window;
    const origDocument = global.document;
    const origHTMLMedia = global.HTMLMediaElement;
    const origHTMLVideo = global.HTMLVideoElement;
    const origMutationObserver = global.MutationObserver;
    const origBrowser = global.browser;
    const origFetch = global.fetch;
    const origInit = MediaSender.prototype.init;
    const origNow = Date.now;

    const pageVideo = new FakeVideo(false);
    const runtimeEndMessages = [];
    const fetchCalls = [];
    let fakeNow = 20_000;

    global.fetch = async (url, init) => {
        fetchCalls.push({
            url: String(url),
            bodyBytes: init?.body ? init.body.byteLength : 0
        });
        return { status: 204, ok: true };
    };

    env.stubBrowser.runtime.sendMessage = async msg => {
        env.sentRuntimeMessages.push(msg);
        if (msg?.subject === "yuyantv:endPageCapture") {
            runtimeEndMessages.push(msg);
            for (const fn of env.runtimeMessageListeners) {
                fn(msg, { tab: { id: 808 } });
            }
        }
        return undefined;
    };

    global.HTMLMediaElement = FakeVideo;
    global.HTMLVideoElement = FakeVideo;
    global.MutationObserver = class {
        observe() {}
        disconnect() {}
    };
    global.window = {
        location: { href: roomUrl },
        postMessage: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval
    };
    global.document = {
        title: "Room 80808",
        body: {},
        documentElement: {},
        getElementById: id =>
            id === "dplayerVideo" ? pageVideo : id === "dplayer" ? {} : null,
        querySelector: sel =>
            sel === "#dplayer video" || sel === "video" ? pageVideo : null,
        querySelectorAll: () => []
    };
    global.browser = env.stubBrowser;
    MediaSender.prototype.init = async function () {};
    Date.now = () => fakeNow;

    const createdSenders = [];
    globalThis.__yuyantvTestSenders = createdSenders;

    try {
        captureMod._resetYuyantvPageCaptureForTests();
        captureMod.initYuyantvPageCapture();
        await new Promise(r => setImmediate(r));

        // Arm background with a newer capture session "req-current" to verify old sender never kills it.
        captureMod.beginYuyantvPageCapture(808, "req-current");
        env.webRequestListeners[0]({
            tabId: 808,
            requestId: "flv-808",
            url: `${streamBase}room80808.flv`
        });
        const filter = env.createdFilters[0];
        const s = buildSampleFlvTags();
        const stream = concatBytes([
            makeFlvHeader(),
            s.script,
            s.videoSeq,
            s.audioSeq,
            s.keyframe1,
            s.audio1
        ]);
        filter.ondata({ data: stream.buffer.slice(0) });
        captureMod.armYuyantvPageCapture("req-current", 43221);
        await new Promise(r => setTimeout(r, 10));

        delete require.cache[require.resolve(senderOutfile)];
        require(senderOutfile);

        let receiverStopCalls = 0;
        const firstSender = createdSenders[0];
        firstSender.port = { postMessage: () => {} };
        firstSender.activeMediaServerRequestId = "req-prev";
        firstSender.session = {
            stop: () => {
                receiverStopCalls++;
            },
            removeUpdateListener: () => {}
        };

        // Legitimate reinject() must call prev.stop() (stopping old receiver) and scope endPageCapture to "req-prev".
        fakeNow += 2000;
        const reinjectRes = global.window.__fxCastYuyantv.reinject();
        check(
            "FUSE_2: reinject() stops previous receiver session (prev.stop())",
            reinjectRes?.status === "started" && receiverStopCalls === 1,
            { reinjectRes, receiverStopCalls }
        );
        check(
            "FUSE_2: reinject() old sender emits scoped requestId=req-prev and never unparameterized endPageCapture",
            runtimeEndMessages.length === 1 &&
                runtimeEndMessages[0]?.data?.requestId === "req-prev",
            runtimeEndMessages
        );

        filter.ondata({ data: s.audio2.buffer.slice(0) });
        await new Promise(r => setTimeout(r, 10));
        check(
            "FUSE_2: scoped old requestId never kills newer active capture req-current",
            fetchCalls.length === 2 &&
                fetchCalls[1].url.includes("rid=req-current&gen=1"),
            fetchCalls.map(c => c.url)
        );

        // Negative guardrail: non-CastInstanceDestroyedError from triggerCast must rethrow and never fall back to injection.
        const injectedFiles = [];
        let reinjectScriptCalls = 0;
        env.stubBrowser.scripting.executeScript = async opts => {
            if (opts.files) {
                injectedFiles.push(...opts.files);
                return [{ result: undefined }];
            }
            const src = String(opts.func);
            if (src.includes("isCasting")) return [{ result: "casting" }];
            if (src.includes("reinject")) {
                reinjectScriptCalls++;
                return [{ result: { status: "started" } }];
            }
            return [{ result: undefined }];
        };
        const unexpectedErr = new Error("selector rpc failed");
        let caughtErr = null;
        try {
            await captureMod.startYuyantvCast(808, {
                triggerCast: async () => {
                    throw unexpectedErr;
                },
                isCastInstanceDestroyedError: err =>
                    err instanceof Error &&
                    err.name === "CastInstanceDestroyedError"
            });
        } catch (err) {
            caughtErr = err;
        }
        check(
            "FUSE_2: non-CastInstanceDestroyedError from triggerCast rethrows fail-closed without injecting sender",
            caughtErr === unexpectedErr &&
                injectedFiles.length === 0 &&
                reinjectScriptCalls === 0,
            {
                rethrown: caughtErr === unexpectedErr,
                injectedFiles,
                reinjectScriptCalls
            }
        );
    } finally {
        delete globalThis.__yuyantvTestSenders;
        Date.now = origNow;
        MediaSender.prototype.init = origInit;
        global.fetch = origFetch;
        global.window = origWindow;
        global.document = origDocument;
        global.HTMLMediaElement = origHTMLMedia;
        global.HTMLVideoElement = origHTMLVideo;
        global.MutationObserver = origMutationObserver;
        global.browser = origBrowser;
        captureMod._resetYuyantvPageCaptureForTests();
    }
}

async function main() {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "yuyantv-test-"));
    try {
        const bootstrapEnv = createFakeBrowserEnv();
        const bootstrapRoomUrl = [
            "https://",
            "www.yuyantv",
            ".cn/room/12345"
        ].join("");
        global.browser = bootstrapEnv.stubBrowser;
        global.window = global;
        global.location = { href: bootstrapRoomUrl, origin: bootstrapRoomUrl };
        global.window.location = global.location;
        global.document = {
            title: "YuyanTV Live",
            querySelector: () => null,
            querySelectorAll: () => [],
            getElementById: () => null,
            createElement: () => ({ setAttribute: () => {} })
        };
        if (!global.window.addEventListener) {
            global.window.addEventListener = () => {};
            global.window.removeEventListener = () => {};
        }
        if (!global.window.postMessage) {
            global.window.postMessage = () => {};
        }
        const { outfile, senderOutfile, castManagerOutfile } =
            await bundleModules(workDir);
        const mod = require(outfile);

        testFlvTagFramer(mod.framerMod);
        await testYuyantvPageCapture(mod.captureMod);
        testYuyantvRecovery(mod.recoveryMod);
        await testMediaSenderPassiveAndCctvRegression(
            mod.MediaSender,
            senderOutfile
        );
        testSourceComplianceSentinels();
        await testBugRepro1ActiveCastingProbe(mod.captureMod);
        await testBugRepro2RequestIdAndObserverGuard(
            mod.captureMod,
            mod.MediaSender,
            senderOutfile
        );
        await testBugRepro3DestroyCastInstance(castManagerOutfile);
        await testBugRepro4SnapshotResetRecovery(mod.captureMod);
        await testPreservationStartYuyantvCast(mod.captureMod);
        await testE2eMuteReopenAndStopRestore(
            mod.captureMod,
            mod.MediaSender,
            senderOutfile
        );
        await testFuse1SameRoomQueryHashAndCrossRoomCleanup(mod.captureMod);
        await testFuse2ReinjectStopReceiverAndFailClosedTriggerCast(
            mod.captureMod,
            mod.MediaSender,
            senderOutfile
        );
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }

    console.log(`\nResult: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        for (const f of failures) {
            console.error("FAILURE:", f.name, f.detail ?? "");
        }
        process.exit(1);
    }
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
