import { Logger } from "../../lib/logger";
import {
    YUYANTV_STALL_THRESHOLD_MS,
    YuyantvRecoveryController,
    findRoomVideoElement,
    isRefreshOverlayVisible,
    triggerInPlaceRecovery
} from "../../lib/yuyantvRecovery";

declare global {
    interface Window {
        __fxCastYuyantvWatcher?: {
            stop: () => void;
        };
    }
}

if (!window.__fxCastYuyantvWatcher) {
    initYuyantvWatcher();
}

function initYuyantvWatcher() {
    const logger = new Logger("fx_cast_bilibili [yuyantv watcher]");

    let trackedVideo: HTMLVideoElement | undefined;
    let lastVideoTime = -1;
    let lastProgressAt = Date.now();
    let destroyed = false;

    const controller = new YuyantvRecoveryController({
        performRecovery: (reason, attempt) => {
            const action = triggerInPlaceRecovery(document);
            logger.info("Triggered in-place recovery", {
                reason,
                attempt,
                action
            });
            return action !== "unavailable";
        },
        onExhausted: (reason, failures) => {
            logger.info("In-place recovery capped after consecutive failures", {
                reason,
                failures
            });
        }
    });

    const onVideoEnded = () => {
        controller.reportFailure("video-ended", { immediate: true });
    };

    const onVideoError = () => {
        controller.reportFailure("video-error");
    };

    const onVideoProgress = () => {
        if (!trackedVideo) return;
        const current = trackedVideo.currentTime;
        if (Number.isFinite(current)) {
            if (lastVideoTime < 0 || Math.abs(current - lastVideoTime) > 0.05) {
                lastVideoTime = current;
                lastProgressAt = Date.now();
                controller.markPlaybackProgress(current);
            }
        }
    };

    function detachVideoListeners() {
        if (!trackedVideo) return;
        trackedVideo.removeEventListener("ended", onVideoEnded);
        trackedVideo.removeEventListener("error", onVideoError);
        trackedVideo.removeEventListener("timeupdate", onVideoProgress);
        trackedVideo.removeEventListener("playing", onVideoProgress);
        trackedVideo = undefined;
    }

    function bindCurrentVideo() {
        const video = findRoomVideoElement(document);
        if (video === trackedVideo) return;
        detachVideoListeners();
        if (!video) return;

        trackedVideo = video;
        lastVideoTime = Number.isFinite(video.currentTime)
            ? video.currentTime
            : -1;
        lastProgressAt = Date.now();
        video.addEventListener("ended", onVideoEnded);
        video.addEventListener("error", onVideoError);
        video.addEventListener("timeupdate", onVideoProgress);
        video.addEventListener("playing", onVideoProgress);
    }

    const onRuntimeMessage = (message: { subject?: string; data?: any }) => {
        if (destroyed) return;
        if (message?.subject === "yuyantv:streamEnded") {
            controller.reportFailure("streamEnded", { immediate: true });
        } else if (message?.subject === "yuyantv:requestInPlaceRefresh") {
            const action = triggerInPlaceRecovery(document);
            logger.info("Triggered in-place refresh for byte-0 capture", {
                requestId: message.data?.requestId,
                action
            });
        }
    };

    browser.runtime.onMessage.addListener(onRuntimeMessage);

    const observer = new MutationObserver(() => {
        if (destroyed) return;
        bindCurrentVideo();
    });
    if (document.documentElement) {
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true
        });
    }

    bindCurrentVideo();

    const pollTimer = window.setInterval(() => {
        if (destroyed) return;
        bindCurrentVideo();

        if (isRefreshOverlayVisible(document)) {
            controller.reportFailure("refresh-overlay");
            return;
        }

        if (trackedVideo && !trackedVideo.paused) {
            const now = Date.now();
            const current = trackedVideo.currentTime;
            if (
                Number.isFinite(current) &&
                (lastVideoTime < 0 || Math.abs(current - lastVideoTime) > 0.05)
            ) {
                lastVideoTime = current;
                lastProgressAt = now;
                controller.markPlaybackProgress(current);
            } else if (now - lastProgressAt >= YUYANTV_STALL_THRESHOLD_MS) {
                controller.reportFailure("video-stalled");
            }
        }
    }, 2000);

    function teardown() {
        if (destroyed) return;
        destroyed = true;
        window.clearInterval(pollTimer);
        observer.disconnect();
        detachVideoListeners();
        controller.stop();
        browser.runtime.onMessage.removeListener(onRuntimeMessage);
        window.removeEventListener("pagehide", teardown);
        window.removeEventListener("beforeunload", teardown);
        delete window.__fxCastYuyantvWatcher;
    }

    window.addEventListener("pagehide", teardown);
    window.addEventListener("beforeunload", teardown);

    window.__fxCastYuyantvWatcher = {
        stop: teardown
    };
}
