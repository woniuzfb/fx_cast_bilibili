import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type { Messenger } from "../messaging";
import {
    generateStartupPadSegment,
    notifyLiveRelayClientRequest
} from "./mediaServer";

export const YUYANTV_CHROMECAST_PAD_SEGMENT_SECONDS = 4;
export const YUYANTV_CHROMECAST_PAD_COUNT = 8;
export const YUYANTV_CHROMECAST_PAD_BASE_SECONDS =
    YUYANTV_CHROMECAST_PAD_SEGMENT_SECONDS * YUYANTV_CHROMECAST_PAD_COUNT;
export const YUYANTV_CHROMECAST_WINDOW_RUNWAY_SECONDS = 60;
export const YUYANTV_ROKU_SLIDING_WINDOW_SEGMENTS = 15;
export const YUYANTV_PAGE_DURATION_SECONDS = 7200;
export const YUYANTV_STEP_SECONDS = 2;

const GEN_ROTATE_GRACE_MS = 1500;
const GEN_KILL_ESCALATE_MS = 1000;
const SEGMENT_SCAN_INTERVAL_MS = 150;
const MAX_INGEST_BODY_BYTES = 16 * 1024 * 1024;
const MAX_STDIN_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MEDIA_SEGMENT_RE = /^\/(pad\.ts|g\d+(?:-r\d+)?-\d{6}\.ts)$/;

export interface PassiveHlsSegment {
    gen: number;
    runId?: number;
    filename: string;
    duration: number;
    seqIndex: number;
}

function isDiscontinuityBoundary(
    prev: PassiveHlsSegment,
    curr: PassiveHlsSegment
): boolean {
    return (
        curr.gen !== prev.gen ||
        (curr.runId !== undefined &&
            prev.runId !== undefined &&
            curr.runId !== prev.runId)
    );
}

function hasFlvHeader(buf: Buffer): boolean {
    return (
        buf.length >= 3 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56
    );
}

export interface ParsedFfmpegSegment {
    filename: string;
    duration: number;
}

export interface ChromecastPlaylistOptions {
    segments: readonly PassiveHlsSegment[];
    padReady: boolean;
    padCount?: number;
    padSegmentSeconds?: number;
    positionSeconds?: number;
    anchoredAtMs?: number;
    nowMs?: number;
}

export interface RokuPlaylistOptions {
    segments: readonly PassiveHlsSegment[];
    windowSize?: number;
}

export interface YuyantvPassiveHlsStartOptions {
    requestId: string;
    port: number;
    title?: string;
    receiverType?: string;
}

export interface YuyantvPassiveHlsStartResult {
    requestId: string;
    ingestPort: number;
    mediaPort: number;
    localAddress: string;
    tempDir: string;
}

export interface IngestDecisionInput {
    stopped: boolean;
    expectedRequestId: string | undefined;
    providedRequestId: string | null;
    genParam: string | null;
    backpressured: boolean;
}

export type IngestDecision =
    | { ok: true; gen: number }
    | { ok: false; statusCode: 400 | 403 | 410 | 503 };

/**
 * Pure request gate for the loopback FLV ingest endpoint.
 */
export function evaluateYuyantvIngestRequest(
    input: IngestDecisionInput
): IngestDecision {
    if (input.stopped || !input.expectedRequestId) {
        return { ok: false, statusCode: 410 };
    }
    if (input.providedRequestId !== input.expectedRequestId) {
        return { ok: false, statusCode: 403 };
    }
    const gen =
        input.genParam === null || input.genParam === ""
            ? 0
            : Number(input.genParam);
    if (!Number.isInteger(gen) || gen < 0) {
        return { ok: false, statusCode: 400 };
    }
    if (input.backpressured) {
        return { ok: false, statusCode: 503 };
    }
    return { ok: true, gen };
}

/**
 * Parse `#EXTINF` durations and segment filenames from an ffmpeg HLS playlist.
 */
export function parseFfmpegHlsPlaylist(content: string): ParsedFfmpegSegment[] {
    const result: ParsedFfmpegSegment[] = [];
    const lines = content.split(/\r?\n/);
    let pendingDuration: number | undefined;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("#EXTINF:")) {
            const commaIdx = line.indexOf(",");
            const numStr =
                commaIdx >= 0 ? line.slice(8, commaIdx) : line.slice(8);
            const parsed = Number(numStr);
            if (Number.isFinite(parsed) && parsed > 0) {
                pendingDuration = parsed;
            }
            continue;
        }
        if (line.startsWith("#")) continue;
        if (pendingDuration !== undefined) {
            result.push({
                filename: path.basename(line),
                duration: pendingDuration
            });
            pendingDuration = undefined;
        }
    }
    return result;
}

/**
 * Build the Chromecast HLS EVENT playlist with a 32s startup pad runway,
 * discontinuity boundaries across startup and stream generations, and dynamic
 * tail truncation anchored at the first Chromecast playlist request.
 */
export function buildChromecastPassivePlaylist(
    options: ChromecastPlaylistOptions
): string | undefined {
    const {
        segments,
        padReady,
        padCount = YUYANTV_CHROMECAST_PAD_COUNT,
        padSegmentSeconds = YUYANTV_CHROMECAST_PAD_SEGMENT_SECONDS,
        positionSeconds = YUYANTV_CHROMECAST_PAD_BASE_SECONDS,
        anchoredAtMs,
        nowMs
    } = options;
    if (!padReady || segments.length === 0) return undefined;

    let maxDuration = padSegmentSeconds;
    for (const seg of segments) {
        if (seg.duration > maxDuration) maxDuration = seg.duration;
    }
    const targetDuration = Math.max(4, Math.ceil(maxDuration));

    const elapsedSec =
        anchoredAtMs !== undefined
            ? Math.max(0, ((nowMs ?? Date.now()) - anchoredAtMs) / 1000)
            : 0;
    const capByMiddle = 2 * (positionSeconds + elapsedSec - targetDuration - 1);
    const capByRunway =
        positionSeconds + YUYANTV_CHROMECAST_WINDOW_RUNWAY_SECONDS + elapsedSec;
    const visibleEnd = Math.min(capByMiddle, capByRunway);

    interface PlaylistEntry {
        filename: string;
        duration: number;
        discontinuityBefore: boolean;
    }

    const entries: PlaylistEntry[] = [];
    for (let i = 0; i < padCount; i++) {
        entries.push({
            filename: "pad.ts",
            duration: padSegmentSeconds,
            discontinuityBefore: false
        });
    }
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const discontinuityBefore =
            i === 0 || isDiscontinuityBoundary(segments[i - 1], seg);
        entries.push({
            filename: seg.filename,
            duration: seg.duration,
            discontinuityBefore
        });
    }

    const lines: string[] = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${targetDuration}`,
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:EVENT"
    ];

    let total = 0;
    let includedRealCount = 0;
    for (const entry of entries) {
        if (total + entry.duration <= visibleEnd) {
            if (entry.discontinuityBefore) {
                lines.push("#EXT-X-DISCONTINUITY");
            }
            lines.push(`#EXTINF:${entry.duration.toFixed(6)},`);
            lines.push(entry.filename);
            total += entry.duration;
            if (entry.filename !== "pad.ts") includedRealCount++;
        } else if (entry.filename !== "pad.ts" && includedRealCount === 0) {
            // Always expose at least the first real segment after the pad
            // runway so the receiver can transition out of startup padding.
            if (entry.discontinuityBefore) {
                lines.push("#EXT-X-DISCONTINUITY");
            }
            lines.push(`#EXTINF:${entry.duration.toFixed(6)},`);
            lines.push(entry.filename);
            includedRealCount++;
            break;
        } else {
            break;
        }
    }

    return `${lines.join("\n")}\n`;
}

/**
 * Build the Roku live sliding-window playlist without startup padding,
 * exposing only completed on-disk segments and preserving generation
 * discontinuity boundaries.
 */
export function buildRokuPassivePlaylist(
    options: RokuPlaylistOptions
): string | undefined {
    const { segments, windowSize = YUYANTV_ROKU_SLIDING_WINDOW_SEGMENTS } =
        options;
    if (segments.length === 0) return undefined;

    const effectiveWindow = Math.max(1, windowSize);
    const startIdx = Math.max(0, segments.length - effectiveWindow);
    const slice = segments.slice(startIdx);

    let maxDuration = 0;
    for (const seg of segments) {
        if (seg.duration > maxDuration) maxDuration = seg.duration;
    }
    const targetDuration = Math.max(4, Math.ceil(maxDuration));

    let discontinuitySequence = 0;
    if (startIdx > 0) {
        for (let i = 1; i <= startIdx; i++) {
            if (isDiscontinuityBoundary(segments[i - 1], segments[i])) {
                discontinuitySequence++;
            }
        }
    }

    const lines: string[] = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${targetDuration}`,
        `#EXT-X-MEDIA-SEQUENCE:${startIdx}`
    ];
    if (discontinuitySequence > 0) {
        lines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`);
    }

    for (let i = 0; i < slice.length; i++) {
        const seg = slice[i];
        if (i > 0 && isDiscontinuityBoundary(slice[i - 1], seg)) {
            lines.push("#EXT-X-DISCONTINUITY");
        }
        lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
        lines.push(seg.filename);
    }

    return `${lines.join("\n")}\n`;
}

function resolveFfmpegPath(): string | undefined {
    return [
        process.env.FX_CAST_BILIBILI_FFMPEG,
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/usr/bin/ffmpeg"
    ].find(candidate => candidate && fs.existsSync(candidate));
}

function firstLocalAddress(): string {
    for (const addresses of Object.values(os.networkInterfaces())) {
        const address = addresses?.find(
            value => value.family === "IPv4" && !value.internal
        );
        if (address) return address.address;
    }
    return "127.0.0.1";
}

function closeHttpServer(server: http.Server): Promise<void> {
    return new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve();
        };
        const timeout = setTimeout(finish, 3000);
        server.close(() => finish());
        server.closeAllConnections?.();
        server.closeIdleConnections?.();
    });
}

function terminateFfmpegProcess(
    proc: ChildProcess,
    graceMs: number
): Promise<void> {
    if (proc.exitCode !== null || proc.killed) {
        return Promise.resolve();
    }
    return new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(graceTimer);
            clearTimeout(killTimer);
            clearTimeout(finalTimer);
            resolve();
        };
        proc.once("exit", finish);
        proc.once("error", finish);

        try {
            if (
                proc.stdin &&
                !proc.stdin.destroyed &&
                !proc.stdin.writableEnded
            ) {
                proc.stdin.end();
            }
        } catch {
            /* ignore broken pipe during teardown */
        }

        const graceTimer = setTimeout(() => {
            if (proc.exitCode === null) {
                try {
                    proc.kill("SIGTERM");
                } catch {
                    /* already exited */
                }
            }
        }, graceMs);

        const killTimer = setTimeout(() => {
            if (proc.exitCode === null) {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    /* already exited */
                }
            }
        }, graceMs + GEN_KILL_ESCALATE_MS);

        const finalTimer = setTimeout(
            finish,
            graceMs + GEN_KILL_ESCALATE_MS + 1000
        );
    });
}

function readRequestBody(
    req: http.IncomingMessage,
    maxBytes: number
): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
                req.destroy();
                reject(new Error("Ingest payload exceeds limit"));
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks, total)));
        req.on("error", reject);
    });
}

interface ActivePassiveSession {
    requestId: string;
    receiverType?: "chromecast" | "roku";
    messaging: Messenger;
    ffmpegPath: string;
    tempDir: string;
    localAddress: string;
    ingestServer: http.Server;
    mediaServer: http.Server;
    stopped: boolean;
    stoppedMessageEmitted: boolean;
    padReady: boolean;
    readyEmitted: boolean;
    chromecastAnchoredAtMs: number | undefined;
    segments: PassiveHlsSegment[];
    seenFilenames: Set<string>;
    ffmpegRunSeq: number;
    genRestartCount: Map<number, number>;
    currentGen: number | undefined;
    currentRunId: number | undefined;
    currentPlaylistFilename: string | undefined;
    activeFfmpeg: ChildProcess | undefined;
    activeFfmpegStdinDraining: boolean;
    allProcesses: Set<ChildProcess>;
    ingestChain: Promise<void>;
    scanTimer: ReturnType<typeof setInterval> | undefined;
}

let activeSession: ActivePassiveSession | undefined;
let stopInFlight: Promise<void> | undefined;

export function getActiveYuyantvPassiveRequestId(): string | undefined {
    return activeSession && !activeSession.stopped
        ? activeSession.requestId
        : undefined;
}

function scanGenerationPlaylist(
    session: ActivePassiveSession,
    gen: number,
    runId: number,
    playlistFilename: string
): void {
    if (session.stopped) return;
    const playlistPath = path.join(session.tempDir, playlistFilename);
    let raw: string;
    try {
        raw = fs.readFileSync(playlistPath, "utf8");
    } catch {
        return;
    }
    const parsed = parseFfmpegHlsPlaylist(raw);
    let added = false;
    for (const item of parsed) {
        if (session.seenFilenames.has(item.filename)) continue;
        const segPath = path.join(session.tempDir, item.filename);
        try {
            const stat = fs.statSync(segPath);
            if (!stat.isFile() || stat.size <= 0) continue;
        } catch {
            continue;
        }
        session.seenFilenames.add(item.filename);
        session.segments.push({
            gen,
            runId,
            filename: item.filename,
            duration: item.duration,
            seqIndex: session.segments.length
        });
        added = true;
    }
    if (added) {
        maybeEmitReady(session);
    }
}

function maybeEmitReady(session: ActivePassiveSession): void {
    if (
        session.readyEmitted ||
        session.stopped ||
        !session.padReady ||
        session.segments.length === 0
    ) {
        return;
    }
    session.readyEmitted = true;
    const totalRealDuration = session.segments.reduce(
        (sum, seg) => sum + seg.duration,
        0
    );
    const liveEdgeBaseSeconds =
        YUYANTV_CHROMECAST_PAD_BASE_SECONDS + totalRealDuration;
    const builtAtMs = Date.now();

    session.messaging.sendMessage({
        subject: "mediaCast:relayDebug",
        data: {
            requestId: session.requestId,
            event: "synthetic DVR playlist constructed",
            totalDurationSeconds: YUYANTV_PAGE_DURATION_SECONDS,
            pageDuration: YUYANTV_PAGE_DURATION_SECONDS,
            liveEdgeBaseSeconds,
            builtAtMs,
            stepSeconds: YUYANTV_STEP_SECONDS,
            details: {
                pageDuration: YUYANTV_PAGE_DURATION_SECONDS,
                liveEdgeBaseSeconds,
                builtAtMs,
                stepSeconds: YUYANTV_STEP_SECONDS
            }
        }
    });

    session.messaging.sendMessage({
        subject: "mediaCast:mediaServerStarted",
        data: {
            requestId: session.requestId,
            mediaPath: "index.m3u8",
            subtitlePaths: [],
            localAddress: session.localAddress,
            mode: "dash-remux",
            startTime:
                session.receiverType === "roku"
                    ? 0
                    : YUYANTV_CHROMECAST_PAD_BASE_SECONDS,
            pageDuration: YUYANTV_PAGE_DURATION_SECONDS,
            liveEdgeBaseSeconds,
            builtAtMs,
            stepSeconds: YUYANTV_STEP_SECONDS,
            padBaseSeconds: YUYANTV_CHROMECAST_PAD_BASE_SECONDS
        }
    });
}

function spawnGenerationFfmpeg(
    session: ActivePassiveSession,
    gen: number
): ChildProcess {
    const runId = session.ffmpegRunSeq++;
    const runIndex = session.genRestartCount.get(gen) ?? 0;
    session.genRestartCount.set(gen, runIndex + 1);
    const segmentPattern =
        runIndex === 0 ? `g${gen}-%06d.ts` : `g${gen}-r${runIndex}-%06d.ts`;
    const playlistFilename =
        runIndex === 0 ? `g${gen}.m3u8` : `g${gen}-r${runIndex}.m3u8`;

    const args = [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-fflags",
        "+genpts+discardcorrupt",
        "-f",
        "flv",
        "-i",
        "pipe:0",
        "-c",
        "copy",
        "-f",
        "hls",
        "-hls_time",
        String(YUYANTV_STEP_SECONDS),
        "-hls_list_size",
        "0",
        "-hls_playlist_type",
        "event",
        "-hls_segment_type",
        "mpegts",
        "-hls_flags",
        "temp_file",
        "-hls_segment_filename",
        path.join(session.tempDir, segmentPattern),
        path.join(session.tempDir, playlistFilename)
    ];
    const proc = spawn(session.ffmpegPath, args, {
        stdio: ["pipe", "ignore", "pipe"]
    });
    session.allProcesses.add(proc);
    session.activeFfmpeg = proc;
    session.activeFfmpegStdinDraining = false;
    session.currentGen = gen;
    session.currentRunId = runId;
    session.currentPlaylistFilename = playlistFilename;

    proc.stdin?.on("error", () => {
        /* expected if ffmpeg closes early on corrupt FLV or teardown */
    });
    proc.stderr?.on("data", () => {
        /* drain stderr so child process cannot block on pipe buffer */
    });
    proc.once("exit", () => {
        session.allProcesses.delete(proc);
        if (session.activeFfmpeg === proc) {
            session.activeFfmpeg = undefined;
            session.activeFfmpegStdinDraining = false;
        }
        scanGenerationPlaylist(session, gen, runId, playlistFilename);
    });
    proc.once("error", () => {
        session.allProcesses.delete(proc);
        if (session.activeFfmpeg === proc) {
            session.activeFfmpeg = undefined;
            session.activeFfmpegStdinDraining = false;
        }
    });

    return proc;
}

async function ensureGenerationFfmpeg(
    session: ActivePassiveSession,
    gen: number
): Promise<ChildProcess | undefined> {
    if (session.stopped) return undefined;
    if (
        session.currentGen === gen &&
        session.activeFfmpeg &&
        session.activeFfmpeg.exitCode === null &&
        session.activeFfmpeg.signalCode === null
    ) {
        return session.activeFfmpeg;
    }
    if (session.currentGen !== undefined && gen < session.currentGen) {
        return undefined;
    }

    if (session.activeFfmpeg) {
        const prevProc = session.activeFfmpeg;
        const prevGen = session.currentGen;
        const prevRunId = session.currentRunId;
        const prevPlaylistFilename = session.currentPlaylistFilename;
        session.activeFfmpeg = undefined;
        session.activeFfmpegStdinDraining = false;
        await terminateFfmpegProcess(prevProc, GEN_ROTATE_GRACE_MS);
        if (
            prevGen !== undefined &&
            prevRunId !== undefined &&
            prevPlaylistFilename !== undefined
        ) {
            scanGenerationPlaylist(
                session,
                prevGen,
                prevRunId,
                prevPlaylistFilename
            );
        }
    }

    if (session.stopped) return undefined;
    return spawnGenerationFfmpeg(session, gen);
}

function isSessionBackpressured(session: ActivePassiveSession): boolean {
    const stdin = session.activeFfmpeg?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    return (
        session.activeFfmpegStdinDraining ||
        stdin.writableLength >= MAX_STDIN_BACKPRESSURE_BYTES
    );
}

/**
 * Start the standalone passive FLV-to-HLS server for live room capture.
 * Performs zero external network requests: accepts captured FLV bytes over
 * loopback HTTP and serves HLS playlists and segments on the LAN port.
 */
export async function startYuyantvPassiveHlsServer(
    messaging: Messenger,
    options: YuyantvPassiveHlsStartOptions
): Promise<YuyantvPassiveHlsStartResult | undefined> {
    await stopYuyantvPassiveHlsServer();

    const { requestId, port } = options;
    const receiverType: "chromecast" | "roku" | undefined =
        options.receiverType === "roku" || options.receiverType === "chromecast"
            ? options.receiverType
            : undefined;
    const ffmpegPath = resolveFfmpegPath();
    if (!ffmpegPath) {
        messaging.sendMessage({
            subject: "mediaCast:mediaServerError",
            data: {
                requestId,
                message: "ffmpeg executable not found for passive HLS remux"
            }
        });
        return undefined;
    }

    const tempDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "fxcast-yuyantv-hls-")
    );
    const localAddress = firstLocalAddress();

    const ingestServer = http.createServer();
    const mediaServer = http.createServer();

    const session: ActivePassiveSession = {
        requestId,
        receiverType,
        messaging,
        ffmpegPath,
        tempDir,
        localAddress,
        ingestServer,
        mediaServer,
        stopped: false,
        stoppedMessageEmitted: false,
        padReady: false,
        readyEmitted: false,
        chromecastAnchoredAtMs: undefined,
        segments: [],
        seenFilenames: new Set<string>(),
        ffmpegRunSeq: 0,
        genRestartCount: new Map<number, number>(),
        currentGen: undefined,
        currentRunId: undefined,
        currentPlaylistFilename: undefined,
        activeFfmpeg: undefined,
        activeFfmpegStdinDraining: false,
        allProcesses: new Set<ChildProcess>(),
        ingestChain: Promise.resolve(),
        scanTimer: undefined
    };
    activeSession = session;

    ingestServer.on("request", (req, res) => {
        let reqUrl: URL;
        try {
            reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        } catch {
            res.writeHead(400).end();
            return;
        }
        if (reqUrl.pathname !== "/yuyantv-page-capture") {
            res.writeHead(404).end();
            return;
        }
        if (req.method !== "POST") {
            res.writeHead(405).end();
            return;
        }

        const decision = evaluateYuyantvIngestRequest({
            stopped: session.stopped || activeSession !== session,
            expectedRequestId: session.requestId,
            providedRequestId: reqUrl.searchParams.get("rid"),
            genParam: reqUrl.searchParams.get("gen"),
            backpressured: isSessionBackpressured(session)
        });
        if (!decision.ok) {
            if (decision.statusCode === 503) {
                res.writeHead(503, { "Retry-After": "1" }).end();
            } else {
                res.writeHead(decision.statusCode).end();
            }
            req.resume();
            return;
        }

        const { gen } = decision;
        void readRequestBody(req, MAX_INGEST_BODY_BYTES)
            .then(body => {
                if (session.stopped || activeSession !== session) {
                    res.writeHead(410).end();
                    return;
                }
                if (body.length === 0) {
                    res.writeHead(204).end();
                    return;
                }
                session.ingestChain = session.ingestChain
                    .then(async () => {
                        if (session.stopped || activeSession !== session) {
                            res.writeHead(410).end();
                            return;
                        }
                        if (
                            session.currentGen !== undefined &&
                            gen < session.currentGen
                        ) {
                            // Drop stale bytes from a superseded generation.
                            res.writeHead(204).end();
                            return;
                        }
                        const needsSameGenRestart =
                            session.currentGen === gen &&
                            (!session.activeFfmpeg ||
                                session.activeFfmpeg.exitCode !== null ||
                                session.activeFfmpeg.signalCode !== null);
                        if (needsSameGenRestart && !hasFlvHeader(body)) {
                            res.writeHead(409).end();
                            return;
                        }
                        const proc = await ensureGenerationFfmpeg(session, gen);
                        if (
                            !proc ||
                            !proc.stdin ||
                            proc.stdin.destroyed ||
                            proc.stdin.writableEnded ||
                            session.stopped
                        ) {
                            res.writeHead(session.stopped ? 410 : 503).end();
                            return;
                        }
                        if (isSessionBackpressured(session)) {
                            res.writeHead(503, { "Retry-After": "1" }).end();
                            return;
                        }
                        const accepted = proc.stdin.write(body);
                        if (!accepted) {
                            session.activeFfmpegStdinDraining = true;
                            proc.stdin.once("drain", () => {
                                if (session.activeFfmpeg === proc) {
                                    session.activeFfmpegStdinDraining = false;
                                }
                            });
                        }
                        res.writeHead(204).end();
                    })
                    .catch(() => {
                        if (!res.headersSent) {
                            res.writeHead(500).end();
                        }
                    });
            })
            .catch(() => {
                if (!res.headersSent) {
                    res.writeHead(413).end();
                }
            });
    });

    mediaServer.on("request", (req, res) => {
        if (session.stopped || activeSession !== session) {
            res.writeHead(410).end();
            return;
        }
        let reqUrl: URL;
        try {
            reqUrl = new URL(req.url ?? "/", "http://yuyantv.local");
        } catch {
            res.writeHead(400).end();
            return;
        }

        const clientHost = (req.socket.remoteAddress ?? "").replace(
            /^::ffff:/i,
            ""
        );
        const isRoku = reqUrl.searchParams.get("fxcastReceiver") === "roku";
        notifyLiveRelayClientRequest({
            clientHost,
            path: reqUrl.pathname,
            isRokuPlaylist: reqUrl.pathname === "/index.m3u8" && isRoku,
            relaySessionId:
                reqUrl.searchParams.get("fxcastSession") ?? undefined
        });

        if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
        }

        if (reqUrl.pathname === "/index.m3u8") {
            if (
                session.currentGen !== undefined &&
                session.currentRunId !== undefined &&
                session.currentPlaylistFilename !== undefined
            ) {
                scanGenerationPlaylist(
                    session,
                    session.currentGen,
                    session.currentRunId,
                    session.currentPlaylistFilename
                );
            }
            let playlist: string | undefined;
            if (isRoku) {
                playlist = buildRokuPassivePlaylist({
                    segments: session.segments
                });
            } else {
                if (
                    session.chromecastAnchoredAtMs === undefined &&
                    session.padReady &&
                    session.segments.length > 0
                ) {
                    session.chromecastAnchoredAtMs = Date.now();
                }
                playlist = buildChromecastPassivePlaylist({
                    segments: session.segments,
                    padReady: session.padReady,
                    anchoredAtMs: session.chromecastAnchoredAtMs
                });
            }
            if (!playlist) {
                res.writeHead(503, {
                    "Cache-Control": "no-store",
                    "Retry-After": "1"
                }).end();
                return;
            }
            res.writeHead(200, {
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-store",
                "Content-Type": "application/x-mpegURL",
                "Content-Length": Buffer.byteLength(playlist)
            });
            if (req.method === "HEAD") res.end();
            else res.end(playlist);
            return;
        }

        const segMatch = ALLOWED_MEDIA_SEGMENT_RE.exec(reqUrl.pathname);
        if (segMatch) {
            const segPath = path.join(session.tempDir, segMatch[1]);
            void fs.promises
                .readFile(segPath)
                .then(body => {
                    res.writeHead(200, {
                        "Access-Control-Allow-Origin": "*",
                        "Cache-Control": "no-store",
                        "Content-Type": "video/mp2t",
                        "Content-Length": body.length
                    });
                    if (req.method === "HEAD") res.end();
                    else res.end(body);
                })
                .catch(() => {
                    if (!res.headersSent) {
                        res.writeHead(404).end();
                    }
                });
            return;
        }

        res.writeHead(404).end();
    });

    const padPath = path.join(tempDir, "pad.ts");
    void generateStartupPadSegment(
        ffmpegPath,
        padPath,
        YUYANTV_CHROMECAST_PAD_SEGMENT_SECONDS
    ).then(ok => {
        if (session.stopped || activeSession !== session) return;
        session.padReady = ok;
        if (ok) {
            maybeEmitReady(session);
        } else {
            session.messaging.sendMessage({
                subject: "mediaCast:mediaServerError",
                data: {
                    requestId: session.requestId,
                    message: "Failed to generate startup pad segment"
                }
            });
            void stopYuyantvPassiveHlsServer();
        }
    });

    try {
        await Promise.all([
            new Promise<void>((resolve, reject) => {
                ingestServer.once("error", reject);
                ingestServer.listen(0, "127.0.0.1", () => {
                    ingestServer.off("error", reject);
                    resolve();
                });
            }),
            new Promise<void>((resolve, reject) => {
                mediaServer.once("error", reject);
                mediaServer.listen(port, "0.0.0.0", () => {
                    mediaServer.off("error", reject);
                    resolve();
                });
            })
        ]);
    } catch (err) {
        await stopYuyantvPassiveHlsServer();
        messaging.sendMessage({
            subject: "mediaCast:mediaServerError",
            data: {
                requestId,
                message: err instanceof Error ? err.message : String(err)
            }
        });
        return undefined;
    }

    const ingestAddress = ingestServer.address();
    const mediaAddress = mediaServer.address();
    const ingestPort =
        typeof ingestAddress === "object" && ingestAddress
            ? ingestAddress.port
            : 0;
    const mediaPort =
        typeof mediaAddress === "object" && mediaAddress
            ? mediaAddress.port
            : port;

    session.scanTimer = setInterval(() => {
        if (
            session.stopped ||
            session.currentGen === undefined ||
            session.currentRunId === undefined ||
            session.currentPlaylistFilename === undefined
        ) {
            return;
        }
        scanGenerationPlaylist(
            session,
            session.currentGen,
            session.currentRunId,
            session.currentPlaylistFilename
        );
    }, SEGMENT_SCAN_INTERVAL_MS);
    session.scanTimer.unref?.();

    messaging.sendMessage({
        subject: "mediaCast:yuyantvCaptureReady",
        data: {
            requestId,
            port: ingestPort
        }
    });

    return {
        requestId,
        ingestPort,
        mediaPort,
        localAddress,
        tempDir
    };
}

/**
 * Stop the active passive FLV-to-HLS server, terminating all child ffmpeg
 * processes, closing both HTTP servers, and removing the temporary directory.
 */
export function stopYuyantvPassiveHlsServer(): Promise<void> {
    if (stopInFlight) return stopInFlight;
    const session = activeSession;
    if (!session) return Promise.resolve();

    activeSession = undefined;
    session.stopped = true;
    if (session.scanTimer) {
        clearInterval(session.scanTimer);
        session.scanTimer = undefined;
    }

    stopInFlight = (async () => {
        const procs = [...session.allProcesses];
        session.allProcesses.clear();
        session.activeFfmpeg = undefined;
        session.activeFfmpegStdinDraining = false;

        await Promise.all(procs.map(proc => terminateFfmpegProcess(proc, 250)));

        await Promise.all([
            closeHttpServer(session.ingestServer),
            closeHttpServer(session.mediaServer)
        ]);

        await fs.promises.rm(session.tempDir, { recursive: true, force: true });

        if (!session.stoppedMessageEmitted) {
            session.stoppedMessageEmitted = true;
            session.messaging.sendMessage({
                subject: "mediaCast:mediaServerStopped",
                data: { requestId: session.requestId }
            });
        }
    })().finally(() => {
        stopInFlight = undefined;
    });

    return stopInFlight;
}
