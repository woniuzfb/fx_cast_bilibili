#!/usr/bin/env node
"use strict";

/**
 * Self-contained unit and loopback integration tests for the passive FLV-to-HLS
 * bridge server. Uses dynamically synthesized in-memory FLV streams and verifies:
 *   1. Pure playlist builders (Chromecast 32s pad + dynamic tail truncation,
 *      Roku pad-free sliding window, cross-generation #EXT-X-DISCONTINUITY)
 *   2. Loopback ingest request gating (403, 410, 503, 204)
 *   3. Zero external network requests
 *   4. Live loopback FLV ingestion, Chromecast & Roku playlist/segment serving,
 *      Roku delayed-consume observer notification, cross-generation rotation,
 *      and zero tempDir/ffmpeg residue after stopMediaServer().
 */

const assert = require("assert");
const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const repoRoot = path.resolve(__dirname, "../..");
const esbuild = require(path.join(
    repoRoot,
    "bridge/node_modules/esbuild/lib/main.js"
));

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
    if (cond) {
        pass++;
        console.info("  ok   " + name);
    } else {
        fail++;
        failures.push(name);
        console.info(
            "  FAIL " + name + (detail === undefined ? "" : " :: " + detail)
        );
    }
}

function resolveFfmpeg() {
    const candidates = [
        process.env.FX_CAST_BILIBILI_FFMPEG,
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/usr/bin/ffmpeg"
    ];
    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }
    throw new Error("ffmpeg executable is required for passive HLS tests");
}

function synthesizeFlvBuffer(ffmpegPath, durationSec, freqHz) {
    const res = spawnSync(
        ffmpegPath,
        [
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            `testsrc2=size=160x90:rate=15:duration=${durationSec}`,
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=${freqHz}:sample_rate=44100:duration=${durationSec}`,
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "15",
            "-keyint_min",
            "15",
            "-sc_threshold",
            "0",
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-shortest",
            "-f",
            "flv",
            "pipe:1"
        ],
        { maxBuffer: 16 * 1024 * 1024 }
    );
    if (res.status !== 0 || !res.stdout || res.stdout.length < 1024) {
        throw new Error(
            `Failed to synthesize in-memory FLV: status=${
                res.status
            } stderr=${res.stderr?.toString("utf8")}`
        );
    }
    return res.stdout;
}

function httpRequestLocal(method, port, reqPath, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: "127.0.0.1",
                port,
                path: reqPath,
                method,
                headers: body
                    ? {
                          "Content-Type": "application/octet-stream",
                          "Content-Length": body.length
                      }
                    : undefined
            },
            res => {
                const chunks = [];
                res.on("data", chunk => chunks.push(chunk));
                res.on("end", () => {
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks)
                    });
                });
            }
        );
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
    });
}

async function waitForCondition(fn, timeoutMs, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await fn();
        if (value) return value;
        await new Promise(r => setTimeout(r, intervalMs));
    }
    return undefined;
}

function loadBundledModules(bundleDir) {
    const entryPath = path.join(bundleDir, "entry.ts");
    const outPath = path.join(bundleDir, "bundle.cjs");
    fs.writeFileSync(
        entryPath,
        [
            `export * as passive from ${JSON.stringify(
                path.join(
                    repoRoot,
                    "bridge/src/bridge/components/yuyantvPassiveHlsServer.ts"
                )
            )};`,
            `export * as mediaServer from ${JSON.stringify(
                path.join(
                    repoRoot,
                    "bridge/src/bridge/components/mediaServer.ts"
                )
            )};`
        ].join("\n")
    );
    esbuild.buildSync({
        entryPoints: [entryPath],
        bundle: true,
        platform: "node",
        format: "cjs",
        outfile: outPath,
        external: ["ws"]
    });
    return require(outPath);
}

async function run() {
    const bundleDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "fxcast-yuyantv-test-")
    );
    try {
        const { passive, mediaServer } = loadBundledModules(bundleDir);

        console.info("1. Pure playlist builders and ingest request gate");
        {
            const parsed = passive.parseFfmpegHlsPlaylist(
                [
                    "#EXTM3U",
                    "#EXT-X-VERSION:3",
                    "#EXTINF:2.040000,",
                    "g0-000000.ts",
                    "#EXTINF:1.960000,",
                    "g0-000001.ts"
                ].join("\n")
            );
            check(
                "parseFfmpegHlsPlaylist extracts durations and filenames",
                parsed.length === 2 &&
                    parsed[0].filename === "g0-000000.ts" &&
                    Math.abs(parsed[0].duration - 2.04) < 0.001 &&
                    parsed[1].filename === "g0-000001.ts"
            );

            check(
                "ingest gate returns 410 when stopped",
                passive.evaluateYuyantvIngestRequest({
                    stopped: true,
                    expectedRequestId: "req-1",
                    providedRequestId: "req-1",
                    genParam: "0",
                    backpressured: false
                }).statusCode === 410
            );
            check(
                "ingest gate returns 403 on rid mismatch",
                passive.evaluateYuyantvIngestRequest({
                    stopped: false,
                    expectedRequestId: "req-1",
                    providedRequestId: "wrong",
                    genParam: "0",
                    backpressured: false
                }).statusCode === 403
            );
            check(
                "ingest gate returns 503 under backpressure",
                passive.evaluateYuyantvIngestRequest({
                    stopped: false,
                    expectedRequestId: "req-1",
                    providedRequestId: "req-1",
                    genParam: "0",
                    backpressured: true
                }).statusCode === 503
            );
            const okDecision = passive.evaluateYuyantvIngestRequest({
                stopped: false,
                expectedRequestId: "req-1",
                providedRequestId: "req-1",
                genParam: "2",
                backpressured: false
            });
            check(
                "ingest gate accepts matching rid and valid gen",
                okDecision.ok === true && okDecision.gen === 2
            );

            const syntheticSegments = [];
            for (let i = 0; i < 40; i++) {
                syntheticSegments.push({
                    gen: i < 20 ? 0 : 1,
                    filename:
                        i < 20
                            ? `g0-${String(i).padStart(6, "0")}.ts`
                            : `g1-${String(i - 20).padStart(6, "0")}.ts`,
                    duration: 2.0,
                    seqIndex: i
                });
            }

            const anchor = 100000;
            const ccAtZero = passive.buildChromecastPassivePlaylist({
                segments: syntheticSegments,
                padReady: true,
                anchoredAtMs: anchor,
                nowMs: anchor
            });
            const ccPadMatches = ccAtZero.match(/^pad\.ts$/gm) || [];
            const ccRealAtZero = ccAtZero.match(/^g\d+-\d{6}\.ts$/gm) || [];
            check(
                "Chromecast playlist emits 8x4s pad.ts and discontinuity",
                ccPadMatches.length === 8 &&
                    ccAtZero.includes("pad.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:")
            );
            check(
                "Chromecast playlist dynamically truncates tail at anchor (t=0)",
                ccRealAtZero.length > 0 && ccRealAtZero.length < 20,
                `realSegmentsAtT0=${ccRealAtZero.length}`
            );

            const ccLater = passive.buildChromecastPassivePlaylist({
                segments: syntheticSegments,
                padReady: true,
                anchoredAtMs: anchor,
                nowMs: anchor + 30000
            });
            const ccRealLater = ccLater.match(/^g\d+-\d{6}\.ts$/gm) || [];
            check(
                "Chromecast dynamic window expands as wall clock advances",
                ccRealLater.length > ccRealAtZero.length &&
                    ccLater.includes(
                        "g0-000019.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2.000000,\ng1-000000.ts"
                    ),
                `t0=${ccRealAtZero.length}, t30=${ccRealLater.length}`
            );

            const rokuPlaylist = passive.buildRokuPassivePlaylist({
                segments: syntheticSegments,
                windowSize: 15
            });
            const rokuSegs = rokuPlaylist.match(/^g\d+-\d{6}\.ts$/gm) || [];
            check(
                "Roku playlist omits pad.ts and ENDLIST with sliding sequence",
                !rokuPlaylist.includes("pad.ts") &&
                    !rokuPlaylist.includes("#EXT-X-ENDLIST") &&
                    rokuPlaylist.includes("#EXT-X-MEDIA-SEQUENCE:25") &&
                    rokuSegs.length === 15
            );

            const rokuCrossGen = passive.buildRokuPassivePlaylist({
                segments: syntheticSegments.slice(0, 25),
                windowSize: 15
            });
            check(
                "Roku playlist preserves cross-gen #EXT-X-DISCONTINUITY",
                rokuCrossGen.includes(
                    "g0-000019.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2.000000,\ng1-000000.ts"
                ) && rokuCrossGen.includes("#EXT-X-MEDIA-SEQUENCE:10")
            );
        }

        console.info("2. Zero external network requests invariant");
        {
            const src = fs.readFileSync(
                path.join(
                    repoRoot,
                    "bridge/src/bridge/components/yuyantvPassiveHlsServer.ts"
                ),
                "utf8"
            );
            check(
                "yuyantvPassiveHlsServer.ts has zero https/fetch/outbound calls",
                !/\bhttps\b/.test(src) &&
                    !/\bfetch\s*\(/.test(src) &&
                    !/http\.(request|get)\s*\(/.test(src)
            );
        }

        console.info("3. Live loopback FLV-to-HLS integration test");
        {
            const ffmpegPath = resolveFfmpeg();
            const flvGen0 = synthesizeFlvBuffer(ffmpegPath, 4.5, 440);
            const flvGen1 = synthesizeFlvBuffer(ffmpegPath, 4.5, 660);

            const outboundViolations = [];
            const origHttpsRequest = https.request;
            const origHttpsGet = https.get;
            let serverStopped = false;
            try {
                https.request = (...args) => {
                    outboundViolations.push(`https.request:${String(args[0])}`);
                    return origHttpsRequest.apply(https, args);
                };
                https.get = (...args) => {
                    outboundViolations.push(`https.get:${String(args[0])}`);
                    return origHttpsGet.apply(https, args);
                };

                const messages = [];
                const mockMessenger = {
                    sendMessage(msg) {
                        messages.push(msg);
                    },
                    send(data) {
                        messages.push(data);
                    }
                };

                const requestId = "yuyantv-test-req-1";
                const started = await passive.startYuyantvPassiveHlsServer(
                    mockMessenger,
                    {
                        requestId,
                        port: 0,
                        title: "Passive Live Test"
                    }
                );
                check(
                    "startYuyantvPassiveHlsServer returns active ports and tempDir",
                    Boolean(
                        started &&
                            started.ingestPort > 0 &&
                            started.mediaPort > 0 &&
                            fs.existsSync(started.tempDir)
                    )
                );
                check(
                    "getActiveYuyantvPassiveRequestId matches active session",
                    passive.getActiveYuyantvPassiveRequestId() === requestId
                );

                const captureReadyMsg = messages.find(
                    m => m.subject === "mediaCast:yuyantvCaptureReady"
                );
                check(
                    "emits mediaCast:yuyantvCaptureReady with requestId and port",
                    Boolean(
                        captureReadyMsg &&
                            captureReadyMsg.data.requestId === requestId &&
                            captureReadyMsg.data.port === started.ingestPort
                    )
                );

                const badRidRes = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=bad-rid&gen=0`,
                    flvGen0.subarray(0, 64)
                );
                check(
                    "loopback ingest rejects mismatched rid with 403",
                    badRidRes.statusCode === 403,
                    `status=${badRidRes.statusCode}`
                );

                const ingestGen0 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    flvGen0
                );
                check(
                    "loopback ingest accepts gen=0 FLV stream with 204",
                    ingestGen0.statusCode === 204,
                    `status=${ingestGen0.statusCode}`
                );

                const serverStartedMsg = await waitForCondition(
                    () =>
                        messages.find(
                            m => m.subject === "mediaCast:mediaServerStarted"
                        ),
                    15000
                );
                check(
                    "emits mediaCast:mediaServerStarted with Chromecast runway metadata",
                    Boolean(
                        serverStartedMsg &&
                            serverStartedMsg.data.requestId === requestId &&
                            serverStartedMsg.data.mediaPath === "index.m3u8" &&
                            serverStartedMsg.data.mode === "dash-remux" &&
                            serverStartedMsg.data.startTime === 32 &&
                            serverStartedMsg.data.padBaseSeconds === 32 &&
                            serverStartedMsg.data.pageDuration === 7200 &&
                            serverStartedMsg.data.stepSeconds === 2 &&
                            serverStartedMsg.data.liveEdgeBaseSeconds > 32 &&
                            serverStartedMsg.data.builtAtMs > 0
                    )
                );

                const relayDebugMsg = messages.find(
                    m =>
                        m.subject === "mediaCast:relayDebug" &&
                        m.data.event === "synthetic DVR playlist constructed"
                );
                check(
                    "emits mediaCast:relayDebug for Roku optimisticRelayMedia",
                    Boolean(
                        relayDebugMsg &&
                            relayDebugMsg.data.totalDurationSeconds === 7200 &&
                            relayDebugMsg.data.details &&
                            relayDebugMsg.data.details.pageDuration === 7200 &&
                            relayDebugMsg.data.details.stepSeconds === 2
                    )
                );

                const ccRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/index.m3u8"
                );
                const ccBody = ccRes.body.toString("utf8");
                check(
                    "Chromecast /index.m3u8 serves 32s pad + discontinuity + g0 segment",
                    ccRes.statusCode === 200 &&
                        (ccBody.match(/^pad\.ts$/gm) || []).length === 8 &&
                        ccBody.includes("#EXT-X-DISCONTINUITY") &&
                        ccBody.includes("g0-000000.ts") &&
                        !ccBody.includes("#EXT-X-ENDLIST")
                );

                const padSegRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/pad.ts"
                );
                const g0SegRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/g0-000000.ts"
                );
                check(
                    "pad.ts and g0-000000.ts serve valid MPEG-TS bytes",
                    padSegRes.statusCode === 200 &&
                        padSegRes.body.length > 0 &&
                        padSegRes.body[0] === 0x47 &&
                        g0SegRes.statusCode === 200 &&
                        g0SegRes.body.length > 0 &&
                        g0SegRes.body[0] === 0x47
                );

                const observedRoku = [];
                const detachObserver =
                    mediaServer.observeLiveRelayClientRequests(info => {
                        observedRoku.push(info);
                    });
                const rokuRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/index.m3u8?fxcastReceiver=roku&fxcastSession=roku-sess-42"
                );
                detachObserver();
                const rokuBody = rokuRes.body.toString("utf8");
                check(
                    "Roku request notifies observeLiveRelayClientRequests with session id",
                    observedRoku.some(
                        info =>
                            info.isRokuPlaylist === true &&
                            info.relaySessionId === "roku-sess-42" &&
                            info.path === "/index.m3u8" &&
                            info.clientHost === "127.0.0.1"
                    )
                );
                check(
                    "Roku /index.m3u8 omits pad.ts and serves on-disk sliding window",
                    rokuRes.statusCode === 200 &&
                        !rokuBody.includes("pad.ts") &&
                        !rokuBody.includes("#EXT-X-ENDLIST") &&
                        rokuBody.includes("g0-000000.ts")
                );

                const ingestGen1 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=1`,
                    flvGen1
                );
                check(
                    "loopback ingest accepts cross-generation gen=1 FLV with 204",
                    ingestGen1.statusCode === 204,
                    `status=${ingestGen1.statusCode}`
                );

                const crossGenPlaylists = await waitForCondition(async () => {
                    const cc = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8"
                    );
                    const rk = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8?fxcastReceiver=roku&fxcastSession=roku-sess-42"
                    );
                    const ccText = cc.body.toString("utf8");
                    const rkText = rk.body.toString("utf8");
                    if (
                        ccText.includes("g1-000000.ts") &&
                        rkText.includes("g1-000000.ts")
                    ) {
                        return { ccText, rkText };
                    }
                    return undefined;
                }, 15000);

                check(
                    "cross-generation rotation seamlessly continues /index.m3u8 with #EXT-X-DISCONTINUITY",
                    Boolean(
                        crossGenPlaylists &&
                            /g0-\d{6}\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:[0-9.]+,\ng1-000000\.ts/.test(
                                crossGenPlaylists.ccText
                            ) &&
                            /g0-\d{6}\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:[0-9.]+,\ng1-000000\.ts/.test(
                                crossGenPlaylists.rkText
                            )
                    )
                );

                const g1SegRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/g1-000000.ts"
                );
                check(
                    "g1-000000.ts serves valid MPEG-TS bytes",
                    g1SegRes.statusCode === 200 &&
                        g1SegRes.body.length > 0 &&
                        g1SegRes.body[0] === 0x47
                );

                await mediaServer.stopMediaServer();
                serverStopped = true;

                const stoppedMsg = messages.find(
                    m => m.subject === "mediaCast:mediaServerStopped"
                );
                check(
                    "stopMediaServer stops passive HLS server and emits mediaServerStopped",
                    Boolean(
                        stoppedMsg && stoppedMsg.data.requestId === requestId
                    ) &&
                        passive.getActiveYuyantvPassiveRequestId() === undefined
                );
                check(
                    "tempDir is completely removed after stopMediaServer",
                    !fs.existsSync(started.tempDir)
                );

                let leftoverFfmpeg = false;
                try {
                    const psOut = execFileSync(
                        "ps",
                        ["-ax", "-o", "command="],
                        {
                            encoding: "utf8"
                        }
                    );
                    leftoverFfmpeg = psOut.includes(started.tempDir);
                } catch {
                    leftoverFfmpeg = false;
                }
                check(
                    "zero ffmpeg processes remain for tempDir after stop",
                    !leftoverFfmpeg
                );
                check(
                    "zero outbound external HTTPS requests occurred",
                    outboundViolations.length === 0,
                    outboundViolations.join(", ")
                );
            } finally {
                try {
                    if (!serverStopped) {
                        await mediaServer.stopMediaServer();
                    }
                } finally {
                    https.request = origHttpsRequest;
                    https.get = origHttpsGet;
                }
            }
        }

        console.info("4. BUG_REPRO_5: same-gen ffmpeg restart 409 and runId");
        {
            const ffmpegPath = resolveFfmpeg();
            const flvRun0 = synthesizeFlvBuffer(ffmpegPath, 4.5, 440);
            const flvRun1 = synthesizeFlvBuffer(ffmpegPath, 4.5, 550);

            const findPidsForDir = dir => {
                try {
                    const psOut = execFileSync(
                        "ps",
                        ["-ax", "-o", "pid=,command="],
                        { encoding: "utf8" }
                    );
                    const pids = [];
                    for (const rawLine of psOut.split(/\r?\n/)) {
                        const line = rawLine.trim();
                        if (!line || !line.includes(dir)) continue;
                        const match = /^(\d+)\s+/.exec(line);
                        if (match) pids.push(Number(match[1]));
                    }
                    return pids;
                } catch {
                    return [];
                }
            };

            const messages = [];
            const mockMessenger = {
                sendMessage(msg) {
                    messages.push(msg);
                },
                send(data) {
                    messages.push(data);
                }
            };

            const requestId = "yuyantv-bug-repro-5";
            const started = await passive.startYuyantvPassiveHlsServer(
                mockMessenger,
                {
                    requestId,
                    port: 0,
                    title: "Same-Gen Restart Test"
                }
            );
            try {
                const postRun0 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    flvRun0
                );
                check(
                    "BUG_REPRO_5: initial gen=0 FLV ingest returns 204",
                    postRun0.statusCode === 204,
                    `status=${postRun0.statusCode}`
                );

                const initialRoku = await waitForCondition(async () => {
                    const res = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8?fxcastReceiver=roku"
                    );
                    const text = res.body.toString("utf8");
                    return res.statusCode === 200 &&
                        text.includes("g0-000000.ts")
                        ? text
                        : undefined;
                }, 15000);
                check(
                    "BUG_REPRO_5: initial gen=0 run produces g0-000000.ts",
                    Boolean(initialRoku)
                );

                const activePids = findPidsForDir(started.tempDir);
                for (const pid of activePids) {
                    try {
                        process.kill(pid, "SIGKILL");
                    } catch {
                        /* process already exited */
                    }
                }
                await waitForCondition(
                    () => findPidsForDir(started.tempDir).length === 0,
                    5000,
                    50
                );
                await new Promise(r => setTimeout(r, 150));

                const shortRes = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    Buffer.from([0x46, 0x4c])
                );
                check(
                    "BUG_REPRO_5: same-gen restart rejects <3-byte body with 409",
                    shortRes.statusCode === 409,
                    `status=${shortRes.statusCode}`
                );

                const bareTagRes = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    flvRun0.subarray(13, 128)
                );
                check(
                    "BUG_REPRO_5: same-gen restart rejects headerless FLV tag with 409 without spawning ffmpeg",
                    bareTagRes.statusCode === 409 &&
                        findPidsForDir(started.tempDir).length === 0,
                    `status=${bareTagRes.statusCode}, pids=${
                        findPidsForDir(started.tempDir).length
                    }`
                );

                const postRun1 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    flvRun1
                );
                check(
                    "BUG_REPRO_5: same-gen restart accepts full FLV header snapshot with 204",
                    postRun1.statusCode === 204,
                    `status=${postRun1.statusCode}`
                );

                const restartedPlaylists = await waitForCondition(async () => {
                    const rk = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8?fxcastReceiver=roku"
                    );
                    const cc = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8"
                    );
                    const rkText = rk.body.toString("utf8");
                    const ccText = cc.body.toString("utf8");
                    if (
                        rk.statusCode === 200 &&
                        rkText.includes("g0-r1-000000.ts")
                    ) {
                        return { rkText, ccText };
                    }
                    return undefined;
                }, 15000);
                check(
                    "BUG_REPRO_5: restarted same-gen emits g0-r1-000000.ts with #EXT-X-DISCONTINUITY",
                    Boolean(
                        restartedPlaylists &&
                            /g0-\d{6}\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:[0-9.]+,\ng0-r1-000000\.ts/.test(
                                restartedPlaylists.rkText
                            )
                    ),
                    restartedPlaylists ? restartedPlaylists.rkText : "timeout"
                );

                const restartedSegRes = await httpRequestLocal(
                    "GET",
                    started.mediaPort,
                    "/g0-r1-000000.ts"
                );
                check(
                    "BUG_REPRO_5: GET /g0-r1-000000.ts returns HTTP 200 with valid MPEG-TS",
                    restartedSegRes.statusCode === 200 &&
                        restartedSegRes.body.length > 0 &&
                        restartedSegRes.body[0] === 0x47,
                    `status=${restartedSegRes.statusCode}, len=${restartedSegRes.body.length}`
                );
            } finally {
                await passive.stopYuyantvPassiveHlsServer();
            }
        }

        console.info("5. BUG_REPRO_6: Roku playlist HLS compliance");
        {
            const longHeadSegments = [];
            for (let i = 0; i < 20; i++) {
                longHeadSegments.push({
                    gen: 0,
                    runId: 0,
                    filename: `g0-${String(i).padStart(6, "0")}.ts`,
                    duration: i === 0 ? 7.4 : 2.0,
                    seqIndex: i
                });
            }
            const longHeadPlaylist = passive.buildRokuPassivePlaylist({
                segments: longHeadSegments,
                windowSize: 15
            });
            check(
                "BUG_REPRO_6: TARGETDURATION stays monotonic after long segment slides out",
                Boolean(
                    longHeadPlaylist &&
                        longHeadPlaylist.includes("#EXT-X-TARGETDURATION:8") &&
                        longHeadPlaylist.includes("#EXT-X-MEDIA-SEQUENCE:5") &&
                        !longHeadPlaylist.includes("g0-000000.ts")
                ),
                longHeadPlaylist
            );

            const multiBoundarySegments = [];
            for (let i = 0; i < 25; i++) {
                if (i < 5) {
                    multiBoundarySegments.push({
                        gen: 0,
                        runId: 0,
                        filename: `g0-${String(i).padStart(6, "0")}.ts`,
                        duration: 2.0,
                        seqIndex: i
                    });
                } else if (i < 10) {
                    multiBoundarySegments.push({
                        gen: 0,
                        runId: 1,
                        filename: `g0-r1-${String(i - 5).padStart(6, "0")}.ts`,
                        duration: 2.0,
                        seqIndex: i
                    });
                } else {
                    multiBoundarySegments.push({
                        gen: 1,
                        runId: 2,
                        filename: `g1-${String(i - 10).padStart(6, "0")}.ts`,
                        duration: 2.0,
                        seqIndex: i
                    });
                }
            }

            const noSlideOut = passive.buildRokuPassivePlaylist({
                segments: multiBoundarySegments.slice(0, 15),
                windowSize: 15
            });
            check(
                "BUG_REPRO_6: omits DISCONTINUITY-SEQUENCE when startIdx is 0",
                Boolean(
                    noSlideOut &&
                        !noSlideOut.includes(
                            "#EXT-X-DISCONTINUITY-SEQUENCE:"
                        ) &&
                        (noSlideOut.match(/^#EXT-X-DISCONTINUITY$/gm) || [])
                            .length === 2
                ),
                noSlideOut
            );

            const atBoundaryStartIdx = passive.buildRokuPassivePlaylist({
                segments: multiBoundarySegments.slice(0, 20),
                windowSize: 15
            });
            check(
                "BUG_REPRO_6: increments DISCONTINUITY-SEQUENCE when boundary is at k === startIdx",
                Boolean(
                    atBoundaryStartIdx &&
                        atBoundaryStartIdx.includes(
                            "#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-DISCONTINUITY-SEQUENCE:1"
                        ) &&
                        (
                            atBoundaryStartIdx.match(
                                /^#EXT-X-DISCONTINUITY$/gm
                            ) || []
                        ).length === 1
                ),
                atBoundaryStartIdx
            );

            const bothSlidOut = passive.buildRokuPassivePlaylist({
                segments: multiBoundarySegments,
                windowSize: 15
            });
            check(
                "BUG_REPRO_6: accumulates DISCONTINUITY-SEQUENCE as multiple boundaries slide out",
                Boolean(
                    bothSlidOut &&
                        bothSlidOut.includes(
                            "#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-DISCONTINUITY-SEQUENCE:2"
                        ) &&
                        !bothSlidOut.includes("#EXT-X-DISCONTINUITY\n")
                ),
                bothSlidOut
            );
        }

        console.info(
            "6. YUYANTV_ROKU_E2E_REGRESSION: continuous pull and teardown"
        );
        {
            const ffmpegPath = resolveFfmpeg();
            const flvGen0 = synthesizeFlvBuffer(ffmpegPath, 4.5, 440);
            const flvGen1 = synthesizeFlvBuffer(ffmpegPath, 4.5, 660);

            const messages = [];
            const mockMessenger = {
                sendMessage(msg) {
                    messages.push(msg);
                },
                send(data) {
                    messages.push(data);
                }
            };
            const requestId = "yuyantv-roku-e2e-reg";
            const started = await passive.startYuyantvPassiveHlsServer(
                mockMessenger,
                {
                    requestId,
                    port: 0,
                    title: "Roku E2E Regression"
                }
            );
            try {
                const post0 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=0`,
                    flvGen0
                );
                check(
                    "YUYANTV_ROKU_E2E_REGRESSION: gen=0 ingest succeeds",
                    post0.statusCode === 204
                );

                const firstPull = await waitForCondition(async () => {
                    const res = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8?fxcastReceiver=roku&fxcastSession=e2e-roku-1"
                    );
                    const text = res.body.toString("utf8");
                    const segs = text.match(/^g\d+(?:-r\d+)?-\d{6}\.ts$/gm);
                    return res.statusCode === 200 && segs && segs.length >= 2
                        ? { text, segs }
                        : undefined;
                }, 15000);
                check(
                    "YUYANTV_ROKU_E2E_REGRESSION: Roku pulls multiple gen=0 segments",
                    Boolean(firstPull && firstPull.segs.length >= 2)
                );

                const post1 = await httpRequestLocal(
                    "POST",
                    started.ingestPort,
                    `/yuyantv-page-capture?rid=${encodeURIComponent(
                        requestId
                    )}&gen=1`,
                    flvGen1
                );
                check(
                    "YUYANTV_ROKU_E2E_REGRESSION: cross-gen gen=1 ingest succeeds",
                    post1.statusCode === 204
                );

                const secondPull = await waitForCondition(async () => {
                    const res = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8?fxcastReceiver=roku&fxcastSession=e2e-roku-1"
                    );
                    const text = res.body.toString("utf8");
                    const segs = text.match(/^g\d+(?:-r\d+)?-\d{6}\.ts$/gm);
                    if (
                        res.statusCode === 200 &&
                        segs &&
                        text.includes("g1-000000.ts") &&
                        firstPull &&
                        segs.length > firstPull.segs.length
                    ) {
                        return { text, segs };
                    }
                    return undefined;
                }, 15000);
                check(
                    "YUYANTV_ROKU_E2E_REGRESSION: Roku playlist advances across streamGen with discontinuity",
                    Boolean(
                        secondPull &&
                            /g0-\d{6}\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:[0-9.]+,\ng1-000000\.ts/.test(
                                secondPull.text
                            )
                    )
                );

                let allSegmentsFetchable = Boolean(secondPull);
                if (secondPull) {
                    for (const seg of secondPull.segs) {
                        const segRes = await httpRequestLocal(
                            "GET",
                            started.mediaPort,
                            `/${seg}`
                        );
                        if (
                            segRes.statusCode !== 200 ||
                            segRes.body.length === 0 ||
                            segRes.body[0] !== 0x47
                        ) {
                            allSegmentsFetchable = false;
                            break;
                        }
                    }
                }
                check(
                    "YUYANTV_ROKU_E2E_REGRESSION: every exposed segment serves HTTP 200 MPEG-TS",
                    allSegmentsFetchable
                );
            } finally {
                await passive.stopYuyantvPassiveHlsServer();
            }

            let leftoverFfmpeg = false;
            try {
                const psOut = execFileSync("ps", ["-ax", "-o", "command="], {
                    encoding: "utf8"
                });
                leftoverFfmpeg = psOut.includes(started.tempDir);
            } catch {
                leftoverFfmpeg = false;
            }
            check(
                "YUYANTV_ROKU_E2E_REGRESSION: teardown removes tempDir and all ffmpeg processes",
                !fs.existsSync(started.tempDir) && !leftoverFfmpeg
            );
        }

        console.info(
            "7. Receiver-type startTime contract (Roku vs Chromecast/default)"
        );
        {
            const ffmpegPath = resolveFfmpeg();
            const flvSample = synthesizeFlvBuffer(ffmpegPath, 4.5, 440);

            const runStartTimeCase = async (label, receiverType) => {
                const messages = [];
                const mockMessenger = {
                    sendMessage(msg) {
                        messages.push(msg);
                    },
                    send(data) {
                        messages.push(data);
                    }
                };
                const requestId = `yuyantv-start-time-${label}`;
                const started = await passive.startYuyantvPassiveHlsServer(
                    mockMessenger,
                    {
                        requestId,
                        port: 0,
                        title: `StartTime ${label}`,
                        ...(receiverType !== undefined ? { receiverType } : {})
                    }
                );
                try {
                    const postRes = await httpRequestLocal(
                        "POST",
                        started.ingestPort,
                        `/yuyantv-page-capture?rid=${encodeURIComponent(
                            requestId
                        )}&gen=0`,
                        flvSample
                    );
                    const startedMsg = await waitForCondition(
                        () =>
                            messages.find(
                                m =>
                                    m.subject === "mediaCast:mediaServerStarted"
                            ),
                        15000
                    );
                    const ccRes = await httpRequestLocal(
                        "GET",
                        started.mediaPort,
                        "/index.m3u8"
                    );
                    return {
                        postStatus: postRes.statusCode,
                        startedMsg,
                        ccStatus: ccRes.statusCode,
                        ccBody: ccRes.body.toString("utf8")
                    };
                } finally {
                    await passive.stopYuyantvPassiveHlsServer();
                }
            };

            const rokuCase = await runStartTimeCase("roku", "roku");
            check(
                "receiverType=roku emits mediaServerStarted with startTime=0",
                Boolean(
                    rokuCase.postStatus === 204 &&
                        rokuCase.startedMsg &&
                        rokuCase.startedMsg.data.startTime === 0 &&
                        rokuCase.startedMsg.data.padBaseSeconds === 32
                ),
                rokuCase.startedMsg
                    ? `startTime=${rokuCase.startedMsg.data.startTime}`
                    : "no mediaServerStarted"
            );

            const ccCase = await runStartTimeCase("chromecast", "chromecast");
            check(
                "receiverType=chromecast keeps startTime=32 and 8x4s pad.ts runway",
                Boolean(
                    ccCase.postStatus === 204 &&
                        ccCase.startedMsg &&
                        ccCase.startedMsg.data.startTime === 32 &&
                        ccCase.ccStatus === 200 &&
                        (ccCase.ccBody.match(/^pad\.ts$/gm) || []).length ===
                            8 &&
                        ccCase.ccBody.includes("#EXT-X-DISCONTINUITY")
                ),
                ccCase.startedMsg
                    ? `startTime=${ccCase.startedMsg.data.startTime}`
                    : "no mediaServerStarted"
            );

            const defaultCase = await runStartTimeCase("default", undefined);
            check(
                "omitted receiverType keeps startTime=32 and 8x4s pad.ts runway",
                Boolean(
                    defaultCase.postStatus === 204 &&
                        defaultCase.startedMsg &&
                        defaultCase.startedMsg.data.startTime === 32 &&
                        defaultCase.ccStatus === 200 &&
                        (defaultCase.ccBody.match(/^pad\.ts$/gm) || [])
                            .length === 8 &&
                        defaultCase.ccBody.includes("#EXT-X-DISCONTINUITY")
                ),
                defaultCase.startedMsg
                    ? `startTime=${defaultCase.startedMsg.data.startTime}`
                    : "no mediaServerStarted"
            );
        }
    } finally {
        fs.rmSync(bundleDir, { recursive: true, force: true });
    }

    console.info(`\nSummary: ${pass} passed, ${fail} failed`);
    assert.strictEqual(
        fail,
        0,
        `yuyantvPassiveHls test failures: ${failures.join(", ")}`
    );
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
