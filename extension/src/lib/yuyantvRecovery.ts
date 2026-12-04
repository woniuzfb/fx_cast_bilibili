export const YUYANTV_RECOVERY_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
export const YUYANTV_MAX_CONSECUTIVE_FAILURES = 5;
export const YUYANTV_STALL_THRESHOLD_MS = 10_000;

export type YuyantvRecoveryActionResult =
    | "clicked-refresh"
    | "switched-quality"
    | "unavailable";

export interface YuyantvRecoveryOptions {
    backoffMs?: readonly number[];
    maxConsecutiveFailures?: number;
    performRecovery: (reason: string, attempt: number) => boolean;
    scheduleTimer?: (
        fn: () => void,
        delayMs: number
    ) => ReturnType<typeof setTimeout>;
    clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
    onExhausted?: (reason: string, failures: number) => void;
}

export interface YuyantvRecoveryScheduleResult {
    scheduled: boolean;
    immediate: boolean;
    delayMs: number;
    attempt: number;
    exhausted: boolean;
}

/**
 * Pure state machine governing in-place live recovery with exponential backoff
 * and consecutive-failure capping. Never invokes full-page reload.
 */
export class YuyantvRecoveryController {
    private readonly backoffMs: readonly number[];
    private readonly maxFailures: number;
    private readonly performRecovery: (
        reason: string,
        attempt: number
    ) => boolean;
    private readonly scheduleTimer: (
        fn: () => void,
        delayMs: number
    ) => ReturnType<typeof setTimeout>;
    private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;
    private readonly onExhausted?: (reason: string, failures: number) => void;

    private consecutiveFailures = 0;
    private totalRecoveries = 0;
    private pendingTimer?: ReturnType<typeof setTimeout>;
    private stopped = false;
    private lastProgressTime = -1;

    constructor(opts: YuyantvRecoveryOptions) {
        this.backoffMs = opts.backoffMs ?? YUYANTV_RECOVERY_BACKOFF_MS;
        this.maxFailures =
            opts.maxConsecutiveFailures ?? YUYANTV_MAX_CONSECUTIVE_FAILURES;
        this.performRecovery = opts.performRecovery;
        this.scheduleTimer =
            opts.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
        this.clearTimer = opts.clearTimer ?? (id => clearTimeout(id));
        this.onExhausted = opts.onExhausted;
    }

    get failureCount(): number {
        return this.consecutiveFailures;
    }

    get recoveryCount(): number {
        return this.totalRecoveries;
    }

    get isExhausted(): boolean {
        return this.consecutiveFailures >= this.maxFailures;
    }

    get hasPendingRecovery(): boolean {
        return this.pendingTimer !== undefined;
    }

    getNextDelayMs(failureIndex: number): number {
        if (this.backoffMs.length === 0) return 1000;
        const idx = Math.max(
            0,
            Math.min(failureIndex, this.backoffMs.length - 1)
        );
        return this.backoffMs[idx];
    }

    /**
     * Reports a stream break or stall. When `immediate` is true and no prior
     * consecutive failure is pending, performs in-place recovery right away;
     * otherwise schedules recovery with exponential backoff up to the cap.
     */
    reportFailure(
        reason: string,
        opts: { immediate?: boolean } = {}
    ): YuyantvRecoveryScheduleResult {
        if (this.stopped) {
            return {
                scheduled: false,
                immediate: false,
                delayMs: 0,
                attempt: this.consecutiveFailures,
                exhausted: false
            };
        }

        if (this.pendingTimer !== undefined) {
            return {
                scheduled: false,
                immediate: false,
                delayMs: 0,
                attempt: this.consecutiveFailures,
                exhausted: this.isExhausted
            };
        }

        if (this.consecutiveFailures >= this.maxFailures) {
            this.onExhausted?.(reason, this.consecutiveFailures);
            return {
                scheduled: false,
                immediate: false,
                delayMs: 0,
                attempt: this.consecutiveFailures,
                exhausted: true
            };
        }

        if (opts.immediate && this.consecutiveFailures === 0) {
            this.consecutiveFailures = 1;
            this.totalRecoveries++;
            this.performRecovery(reason, this.consecutiveFailures);
            return {
                scheduled: true,
                immediate: true,
                delayMs: 0,
                attempt: this.consecutiveFailures,
                exhausted: false
            };
        }

        const backoffIndex = opts.immediate
            ? Math.max(0, this.consecutiveFailures - 1)
            : this.consecutiveFailures;
        const delayMs = this.getNextDelayMs(backoffIndex);
        const nextAttempt = this.consecutiveFailures + 1;

        this.pendingTimer = this.scheduleTimer(() => {
            this.pendingTimer = undefined;
            if (this.stopped) return;
            if (this.consecutiveFailures >= this.maxFailures) {
                this.onExhausted?.(reason, this.consecutiveFailures);
                return;
            }
            this.consecutiveFailures++;
            this.totalRecoveries++;
            this.performRecovery(reason, this.consecutiveFailures);
        }, delayMs);

        return {
            scheduled: true,
            immediate: false,
            delayMs,
            attempt: nextAttempt,
            exhausted: false
        };
    }

    /**
     * Resets failure counters when live playback visibly advances.
     */
    markPlaybackProgress(currentTime: number): boolean {
        if (!Number.isFinite(currentTime) || currentTime < 0) return false;
        const advanced =
            this.lastProgressTime < 0 ||
            currentTime > this.lastProgressTime + 0.05 ||
            currentTime + 0.5 < this.lastProgressTime;
        if (!advanced) return false;
        this.lastProgressTime = currentTime;
        this.markRecovered();
        return true;
    }

    markRecovered(): void {
        if (this.pendingTimer !== undefined) {
            this.clearTimer(this.pendingTimer);
            this.pendingTimer = undefined;
        }
        this.consecutiveFailures = 0;
    }

    stop(): void {
        this.stopped = true;
        if (this.pendingTimer !== undefined) {
            this.clearTimer(this.pendingTimer);
            this.pendingTimer = undefined;
        }
    }
}

export function findRoomVideoElement(
    doc: Document = document
): HTMLVideoElement | undefined {
    const byId = doc.getElementById("dplayerVideo");
    if (byId && byId.tagName?.toUpperCase() === "VIDEO") {
        return byId as HTMLVideoElement;
    }
    const inContainer = doc.querySelector("#dplayer video");
    if (inContainer && inContainer.tagName?.toUpperCase() === "VIDEO") {
        return inContainer as HTMLVideoElement;
    }
    const anyVideo = doc.querySelector("video");
    if (anyVideo && anyVideo.tagName?.toUpperCase() === "VIDEO") {
        return anyVideo as HTMLVideoElement;
    }
    return undefined;
}

export function isRefreshOverlayVisible(doc: Document = document): boolean {
    const overlay = doc.querySelector(".refresh") as HTMLElement | null;
    if (!overlay) return false;
    const inlineDisplay = overlay.style?.display;
    if (inlineDisplay === "none") return false;
    if (inlineDisplay && inlineDisplay !== "none") return true;
    try {
        const computed = doc.defaultView?.getComputedStyle?.(overlay);
        if (computed) {
            return (
                computed.display !== "none" &&
                computed.visibility !== "hidden" &&
                computed.opacity !== "0"
            );
        }
    } catch {
        /* ignore */
    }
    return false;
}

/**
 * Triggers in-place player rebuild without full-page navigation reload.
 * Prefers clicking `#refresh`, falling back to a non-active quality option.
 */
export function triggerInPlaceRecovery(
    doc: Document = document
): YuyantvRecoveryActionResult {
    const refreshBtn = doc.querySelector("#refresh") as HTMLElement | null;
    if (refreshBtn && typeof refreshBtn.click === "function") {
        refreshBtn.click();
        return "clicked-refresh";
    }

    const qualityOptions = Array.from(
        doc.querySelectorAll(".select-opt div[data-id]")
    ) as HTMLElement[];
    const alternate = qualityOptions.find(
        el =>
            !el.classList?.contains("active") && typeof el.click === "function"
    );
    if (alternate) {
        alternate.click();
        return "switched-quality";
    }

    return "unavailable";
}
