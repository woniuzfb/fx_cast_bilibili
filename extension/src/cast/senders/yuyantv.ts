import { Logger } from "../../lib/logger";
import { findRoomVideoElement } from "../../lib/yuyantvRecovery";
import MediaSender from "./media";

declare global {
    interface Window {
        __fxCastYuyantv?: {
            reinject: () => {
                status: "started" | "debounced";
                retryAfterMs?: number;
            };
            isCasting: () => boolean;
        };
    }
}

if (window.__fxCastYuyantv) {
    window.__fxCastYuyantv.reinject();
} else {
    initYuyantvSender();
}

function resolveRoomTitle(): string {
    const heading = document.querySelector(
        ".room-title, .anchor-title, .live-title, h1"
    );
    const headingText = heading?.textContent?.trim();
    if (headingText) return headingText;
    return document.title?.trim() || "YuyanTV Live";
}

function initYuyantvSender() {
    const logger = new Logger("fx_cast_bilibili [yuyantv sender]");
    let sender: MediaSender | undefined;
    let videoObserver: MutationObserver | undefined;
    let trackedVideo: HTMLVideoElement | undefined;
    let lastReinjectAt = 0;

    function notifyEndPageCapture(requestId?: string) {
        void browser.runtime
            .sendMessage({
                subject: "yuyantv:endPageCapture",
                data: requestId ? { requestId } : {}
            })
            .catch(() => undefined);
    }

    function detachVideoObserver() {
        videoObserver?.disconnect();
        videoObserver = undefined;
        trackedVideo = undefined;
    }

    function attachVideoObserver(activeSender: MediaSender) {
        detachVideoObserver();
        const syncVideo = () => {
            const current = findRoomVideoElement(document);
            if (!current || current === trackedVideo) return;
            trackedVideo = current;
            activeSender.prepareUpdatedMediaElement(current);
        };

        syncVideo();

        const target =
            document.getElementById("dplayer") ??
            document.body ??
            document.documentElement;
        if (!target) return;

        videoObserver = new MutationObserver(() => {
            syncVideo();
        });
        videoObserver.observe(target, {
            childList: true,
            subtree: true
        });
    }

    function teardownOnUnload() {
        detachVideoObserver();
        if (sender) {
            const active = sender;
            sender = undefined;
            active.stop();
        }
        notifyEndPageCapture();
    }

    window.addEventListener("pagehide", teardownOnUnload);
    window.addEventListener("beforeunload", teardownOnUnload);

    function startCast() {
        if (sender) {
            const prev = sender;
            sender = undefined;
            detachVideoObserver();
            prev.stop();
        }

        const video = findRoomVideoElement(document);
        if (!video) {
            logger.error("YuyanTV live video element not found");
            return;
        }

        trackedVideo = video;
        const activeSender = new MediaSender({
            mediaUrl: window.location.href,
            mediaElement: video,
            mediaTitle: resolveRoomTitle(),
            mediaContentType: "application/x-mpegurl",
            isVideo: true,
            isLive: true,
            passiveLiveCapture: true,
            forwardPageControls: false,
            syncMediaPosition: false,
            autoRecoverOnIdle: false,
            onStopped: () => {
                if (sender === activeSender) {
                    sender = undefined;
                    detachVideoObserver();
                }
                const requestId =
                    activeSender.getActiveMediaServerRequestId() ??
                    activeSender.getLastStoppedMediaServerRequestId();
                if (requestId) {
                    notifyEndPageCapture(requestId);
                }
            }
        });
        sender = activeSender;
        attachVideoObserver(activeSender);
    }

    window.__fxCastYuyantv = {
        reinject: () => {
            const now = Date.now();
            const elapsed = now - lastReinjectAt;
            if (elapsed < 1000) {
                return { status: "debounced", retryAfterMs: 1000 - elapsed };
            }
            lastReinjectAt = now;
            startCast();
            return { status: "started" };
        },
        isCasting: () => Boolean(sender)
    };

    lastReinjectAt = Date.now();
    startCast();
}
