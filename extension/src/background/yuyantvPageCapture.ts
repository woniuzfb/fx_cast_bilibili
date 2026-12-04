import logger from "../lib/logger";
import { FlvTagFramer } from "../lib/flvTagFramer";
import { injectSenderFile } from "./injectSender";

export const YUYANTV_LIVE_PAGE_RE =
    /^https?:\/\/(?:www\.)?yuyantv\.cn\/room\/[^/?#]+/i;

export function isYuyantvLivePage(url?: string): boolean {
    return typeof url === "string" && YUYANTV_LIVE_PAGE_RE.test(url);
}

function getYuyantvRoomKey(url?: string): string | undefined {
    if (!url) return undefined;
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`.toLowerCase();
    } catch {
        return undefined;
    }
}

const MAX_PENDING_FIFO_BYTES = 16 * 1024 * 1024;
const YUYANTV_STREAM_PATH_RE = /\.(?:flv|ts)(?:$|\?)/i;

interface PendingUploadChunk {
    streamGen: number;
    bytes: Uint8Array;
    isInitialSnapshot?: boolean;
}

export interface StartYuyantvCastOptions {
    triggerCast?: (tabId: number) => Promise<void>;
    isCastInstanceDestroyedError?: (err: unknown) => boolean;
}

interface TabCaptureState {
    tabId: number;
    roomUrl?: string;
    framer: FlvTagFramer;
    streamGen: number;
    activeStreamId?: string;
    activeStreamIsFlv: boolean;
    activeRequestId?: string;
    ingestPort?: number;
    snapshotSent: boolean;
    streamBaseTimestamp: number;
    pendingChunks: PendingUploadChunk[];
    pendingBytes: number;
    uploadChain: Promise<void>;
    uploadEpoch: number;
    refreshRequestedForRequestId?: string;
}

let wired = false;
let lastWiredBrowser: typeof browser | undefined;
let boundBrowser: typeof browser | undefined =
    typeof browser !== "undefined" ? browser : undefined;

const tabStates = new Map<number, TabCaptureState>();
const requestIdToTabId = new Map<string, number>();

function extBrowser(): typeof browser {
    if (boundBrowser) return boundBrowser;
    return browser;
}

function getOrCreateTabState(tabId: number, roomUrl?: string): TabCaptureState {
    let state = tabStates.get(tabId);
    if (!state) {
        state = {
            tabId,
            roomUrl,
            framer: new FlvTagFramer(),
            streamGen: 0,
            activeStreamIsFlv: true,
            snapshotSent: false,
            streamBaseTimestamp: 0,
            pendingChunks: [],
            pendingBytes: 0,
            uploadChain: Promise.resolve(),
            uploadEpoch: 0
        };
        tabStates.set(tabId, state);
    } else if (roomUrl) {
        state.roomUrl = roomUrl;
    }
    return state;
}

function isMediaStreamRequest(url: string): {
    matched: boolean;
    isFlv: boolean;
} {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return { matched: false, isFlv: false };
        }
        if (
            parsed.hostname === "127.0.0.1" ||
            parsed.hostname === "localhost" ||
            parsed.hostname === "::1"
        ) {
            return { matched: false, isFlv: false };
        }
        const pathAndSearch = `${parsed.pathname}${parsed.search}`;
        if (!YUYANTV_STREAM_PATH_RE.test(pathAndSearch)) {
            return { matched: false, isFlv: false };
        }
        const isFlv = /\.flv(?:$|\?)/i.test(pathAndSearch);
        return { matched: true, isFlv };
    } catch {
        return { matched: false, isFlv: false };
    }
}

function resetSnapshotForStreamGen(
    state: TabCaptureState,
    streamGen: number
): void {
    const remaining: PendingUploadChunk[] = [];
    for (const chunk of state.pendingChunks) {
        if (chunk.streamGen === streamGen && !chunk.isInitialSnapshot) {
            state.pendingBytes = Math.max(
                0,
                state.pendingBytes - chunk.bytes.byteLength
            );
            continue;
        }
        remaining.push(chunk);
    }
    state.pendingChunks = remaining;
    if (state.streamGen === streamGen) {
        state.snapshotSent = false;
    }
}

function enqueueBytes(
    state: TabCaptureState,
    streamGen: number,
    bytes: Uint8Array,
    isInitialSnapshot = false
): void {
    if (bytes.byteLength === 0 || !state.activeRequestId) return;

    state.pendingChunks.push({ streamGen, bytes, isInitialSnapshot });
    state.pendingBytes += bytes.byteLength;

    while (
        state.pendingBytes > MAX_PENDING_FIFO_BYTES &&
        state.pendingChunks.length > 1
    ) {
        const dropped = state.pendingChunks.shift();
        if (!dropped) break;
        state.pendingBytes -= dropped.bytes.byteLength;
        if (dropped.isInitialSnapshot) {
            resetSnapshotForStreamGen(state, dropped.streamGen);
        }
    }

    if (state.ingestPort !== undefined) {
        scheduleFlush(state);
    }
}

function scheduleFlush(state: TabCaptureState): void {
    const epoch = state.uploadEpoch;
    const requestId = state.activeRequestId;
    const port = state.ingestPort;
    if (!requestId || port === undefined) return;

    state.uploadChain = state.uploadChain.then(async () => {
        while (state.pendingChunks.length > 0) {
            if (
                state.uploadEpoch !== epoch ||
                state.activeRequestId !== requestId ||
                state.ingestPort !== port
            ) {
                return;
            }
            const next = state.pendingChunks.shift();
            if (!next) break;
            state.pendingBytes -= next.bytes.byteLength;

            const endpointUrl =
                `http://127.0.0.1:${port}/yuyantv-page-capture` +
                `?rid=${encodeURIComponent(requestId)}` +
                `&gen=${next.streamGen}`;

            try {
                const body = next.bytes.slice().buffer;
                const res = await fetch(endpointUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/octet-stream"
                    },
                    body
                });
                if (res.status === 410 || res.status === 403) {
                    if (
                        state.uploadEpoch === epoch &&
                        state.activeRequestId === requestId
                    ) {
                        endYuyantvPageCapture(state.tabId, requestId);
                    }
                    return;
                }
                if (res.status === 409) {
                    if (
                        state.uploadEpoch === epoch &&
                        state.activeRequestId === requestId
                    ) {
                        resetSnapshotForStreamGen(state, next.streamGen);
                    }
                    continue;
                }
                const isOk =
                    typeof res.ok === "boolean"
                        ? res.ok
                        : res.status >= 200 && res.status < 300;
                if (!isOk) {
                    if (
                        next.isInitialSnapshot &&
                        state.uploadEpoch === epoch &&
                        state.activeRequestId === requestId
                    ) {
                        resetSnapshotForStreamGen(state, next.streamGen);
                    }
                    continue;
                }
            } catch (err) {
                logger.info(
                    "YuyanTV passive capture localhost POST failed",
                    String(err)
                );
                if (
                    next.isInitialSnapshot &&
                    state.uploadEpoch === epoch &&
                    state.activeRequestId === requestId
                ) {
                    resetSnapshotForStreamGen(state, next.streamGen);
                }
                return;
            }
        }
    });
}

function tryEmitInitialSnapshot(state: TabCaptureState): boolean {
    if (!state.activeRequestId || state.snapshotSent) return state.snapshotSent;
    const snapshot = state.framer.buildJoinSnapshot();
    if (!snapshot) return false;

    state.snapshotSent = true;
    state.streamBaseTimestamp = snapshot.baseTimestamp;
    enqueueBytes(state, state.streamGen, snapshot.bytes, true);
    return true;
}

function notifyTabStreamEnded(
    tabId: number,
    streamGen: number,
    reason: string
): void {
    void extBrowser()
        .tabs.sendMessage(tabId, {
            subject: "yuyantv:streamEnded",
            data: { streamGen, reason }
        })
        .catch(() => undefined);
}

function notifyTabInPlaceRefresh(tabId: number, requestId: string): void {
    void extBrowser()
        .tabs.sendMessage(tabId, {
            subject: "yuyantv:requestInPlaceRefresh",
            data: { requestId }
        })
        .catch(() => undefined);
}

function cleanupTabState(tabId: number): void {
    const state = tabStates.get(tabId);
    if (!state) return;
    if (state.activeRequestId) {
        requestIdToTabId.delete(state.activeRequestId);
    }
    state.uploadEpoch++;
    state.activeRequestId = undefined;
    state.ingestPort = undefined;
    state.activeStreamId = undefined;
    state.pendingChunks = [];
    state.pendingBytes = 0;
    state.snapshotSent = false;
    state.framer.reset();
    tabStates.delete(tabId);
}

function attachStreamFilter(
    state: TabCaptureState,
    requestId: string,
    isFlv: boolean
): void {
    const b = extBrowser();
    if (typeof b.webRequest?.filterResponseData !== "function") {
        return;
    }

    const filter = b.webRequest.filterResponseData(requestId);
    const streamGen = state.streamGen + 1;
    state.streamGen = streamGen;
    state.activeStreamId = requestId;
    state.activeStreamIsFlv = isFlv;
    state.framer.reset();
    state.snapshotSent = false;
    state.streamBaseTimestamp = 0;

    filter.ondata = event => {
        filter.write(event.data);

        if (state.activeStreamId !== requestId) {
            return;
        }

        const copy = new Uint8Array(event.data.slice(0));
        if (!isFlv) {
            if (state.activeRequestId) {
                enqueueBytes(state, streamGen, copy);
            }
            return;
        }

        const completedTags = state.framer.push(copy);
        if (!state.activeRequestId || completedTags.length === 0) {
            return;
        }

        if (!state.snapshotSent) {
            tryEmitInitialSnapshot(state);
            return;
        }

        const normalized = state.framer.normalizeContinuationTags(
            completedTags,
            state.streamBaseTimestamp
        );
        if (normalized.byteLength > 0) {
            enqueueBytes(state, streamGen, normalized);
        }
    };

    filter.onstop = () => {
        try {
            filter.close();
        } catch {
            /* ignore */
        }
        if (
            tabStates.get(state.tabId) === state &&
            state.activeStreamId === requestId
        ) {
            notifyTabStreamEnded(state.tabId, streamGen, "stop");
        }
    };

    filter.onerror = () => {
        try {
            filter.disconnect();
        } catch {
            /* ignore */
        }
        if (
            tabStates.get(state.tabId) === state &&
            state.activeStreamId === requestId
        ) {
            notifyTabStreamEnded(
                state.tabId,
                streamGen,
                filter.error || "error"
            );
        }
    };
}

export async function injectYuyantvWatcher(tabId: number): Promise<void> {
    try {
        await injectSenderFile(tabId, "cast/senders/yuyantvWatcher.js");
    } catch (err) {
        logger.info("YuyanTV watcher injection skipped", String(err));
    }
}

function defaultIsCastInstanceDestroyedError(err: unknown): boolean {
    return err instanceof Error && err.name === "CastInstanceDestroyedError";
}

async function reinjectYuyantvSender(tabId: number): Promise<boolean> {
    try {
        const results = await extBrowser().scripting.executeScript({
            target: { tabId },
            func: (() => (window as any).__fxCastYuyantv?.reinject?.()) as any
        });
        const result = results.find(r => r?.result !== undefined)?.result as
            | { status?: string }
            | undefined;
        return Boolean(result?.status);
    } catch {
        return false;
    }
}

export async function startYuyantvCast(
    tabId: number,
    options?: StartYuyantvCastOptions
): Promise<void> {
    const b = extBrowser();
    let roomUrl: string | undefined;
    try {
        const tab = await b.tabs.get(tabId);
        roomUrl = tab?.url;
    } catch {
        /* ignore */
    }
    if (isYuyantvLivePage(roomUrl)) {
        getOrCreateTabState(tabId, roomUrl);
    }

    let probeState: "absent" | "casting" | "idle" = "absent";
    try {
        const probe = await b.scripting.executeScript({
            target: { tabId },
            func: (() => {
                const api = (window as any).__fxCastYuyantv;
                if (!api) return "absent";
                return api.isCasting?.() ? "casting" : "idle";
            }) as any
        });
        const detected = probe.find(r => typeof r.result === "string")?.result;
        if (
            detected === "casting" ||
            detected === "idle" ||
            detected === "absent"
        ) {
            probeState = detected;
        }
    } catch {
        probeState = "absent";
    }

    if (probeState === "casting") {
        if (options?.triggerCast) {
            const isDestroyed =
                options.isCastInstanceDestroyedError ??
                defaultIsCastInstanceDestroyedError;
            try {
                await options.triggerCast(tabId);
                return;
            } catch (err) {
                if (!isDestroyed(err)) {
                    throw err;
                }
                await injectYuyantvWatcher(tabId);
                if (await reinjectYuyantvSender(tabId)) {
                    return;
                }
                await injectSenderFile(tabId, "cast/senders/yuyantv.js");
                return;
            }
        }
        return;
    }

    await injectYuyantvWatcher(tabId);

    if (probeState === "idle" && (await reinjectYuyantvSender(tabId))) {
        return;
    }

    await injectSenderFile(tabId, "cast/senders/yuyantv.js");
}

export function beginYuyantvPageCapture(
    tabId: number,
    requestId: string
): void {
    const state = getOrCreateTabState(tabId);

    if (state.activeRequestId && state.activeRequestId !== requestId) {
        requestIdToTabId.delete(state.activeRequestId);
    }

    state.uploadEpoch++;
    state.activeRequestId = requestId;
    state.ingestPort = undefined;
    state.pendingChunks = [];
    state.pendingBytes = 0;
    state.uploadChain = Promise.resolve();
    state.snapshotSent = false;
    state.streamBaseTimestamp = 0;
    requestIdToTabId.set(requestId, tabId);

    if (state.framer.hasHeader) {
        tryEmitInitialSnapshot(state);
    } else if (state.refreshRequestedForRequestId !== requestId) {
        state.refreshRequestedForRequestId = requestId;
        notifyTabInPlaceRefresh(tabId, requestId);
    }
}

export function armYuyantvPageCapture(requestId: string, port: number): void {
    const tabId = requestIdToTabId.get(requestId);
    if (tabId === undefined) return;
    const state = tabStates.get(tabId);
    if (!state || state.activeRequestId !== requestId) return;

    state.ingestPort = port;
    if (state.framer.hasHeader && !state.snapshotSent) {
        tryEmitInitialSnapshot(state);
    }
    scheduleFlush(state);
}

export function endYuyantvPageCapture(tabId: number, requestId?: string): void {
    const state = tabStates.get(tabId);
    if (!state) return;
    if (
        requestId &&
        state.activeRequestId &&
        state.activeRequestId !== requestId
    ) {
        return;
    }
    if (state.activeRequestId) {
        requestIdToTabId.delete(state.activeRequestId);
    }
    state.uploadEpoch++;
    state.activeRequestId = undefined;
    state.ingestPort = undefined;
    state.pendingChunks = [];
    state.pendingBytes = 0;
    state.uploadChain = Promise.resolve();
    state.snapshotSent = false;
    state.streamBaseTimestamp = 0;
    state.refreshRequestedForRequestId = undefined;
}

export function endYuyantvPageCaptureByRequestId(requestId: string): void {
    const tabId = requestIdToTabId.get(requestId);
    if (tabId === undefined) return;
    endYuyantvPageCapture(tabId, requestId);
}

/**
 * Synchronously registers YuyanTV room passive stream capture listeners.
 * Idempotent per browser instance so repeated init() calls never stack
 * duplicate listeners.
 */
export function initYuyantvPageCapture(): void {
    if (typeof browser === "undefined") return;
    if (wired && browser === lastWiredBrowser) return;

    wired = true;
    lastWiredBrowser = browser;
    boundBrowser = browser;

    browser.webRequest?.onBeforeRequest?.addListener(
        details => {
            const tabId = details.tabId;
            if (tabId === undefined || tabId < 0) return;

            const media = isMediaStreamRequest(details.url);
            if (!media.matched) return;

            let state = tabStates.get(tabId);
            if (!state) {
                const candidateUrl =
                    (details as { documentUrl?: string; originUrl?: string })
                        .documentUrl ||
                    (details as { documentUrl?: string; originUrl?: string })
                        .originUrl;
                if (!isYuyantvLivePage(candidateUrl)) {
                    return;
                }
                state = getOrCreateTabState(tabId, candidateUrl);
            }

            attachStreamFilter(state, details.requestId, media.isFlv);
        },
        { urls: ["http://*/*", "https://*/*"] },
        ["blocking"]
    );

    browser.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
        const nextUrl = changeInfo.url ?? tab?.url;
        if (changeInfo.url !== undefined) {
            if (isYuyantvLivePage(changeInfo.url)) {
                const existing = tabStates.get(tabId);
                if (
                    existing &&
                    existing.roomUrl !== undefined &&
                    getYuyantvRoomKey(existing.roomUrl) !==
                        getYuyantvRoomKey(changeInfo.url)
                ) {
                    cleanupTabState(tabId);
                } else if (existing) {
                    existing.roomUrl = changeInfo.url;
                }
                getOrCreateTabState(tabId, changeInfo.url);
            } else if (tabStates.has(tabId)) {
                cleanupTabState(tabId);
            }
        }

        if (changeInfo.status === "complete" && isYuyantvLivePage(nextUrl)) {
            getOrCreateTabState(tabId, nextUrl);
            void injectYuyantvWatcher(tabId);
        }
    });

    browser.tabs?.onRemoved?.addListener(tabId => {
        cleanupTabState(tabId);
    });

    browser.runtime?.onMessage?.addListener((message, sender) => {
        if (message?.subject !== "yuyantv:endPageCapture") return;
        const tabId = sender?.tab?.id;
        if (tabId === undefined) return;
        endYuyantvPageCapture(tabId, message?.data?.requestId);
    });

    void browser.tabs
        ?.query?.({})
        .then(tabs => {
            for (const tab of tabs) {
                if (tab.id !== undefined && isYuyantvLivePage(tab.url)) {
                    getOrCreateTabState(tab.id, tab.url);
                    void injectYuyantvWatcher(tab.id);
                }
            }
        })
        .catch(() => undefined);
}

/** Test-only helper to clear module state between isolated test runs. */
export function _resetYuyantvPageCaptureForTests(): void {
    for (const tabId of Array.from(tabStates.keys())) {
        cleanupTabState(tabId);
    }
    requestIdToTabId.clear();
    wired = false;
    lastWiredBrowser = undefined;
    boundBrowser = typeof browser !== "undefined" ? browser : undefined;
}
