export const FLV_HEADER_MIN_BYTES = 13;
export const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_BUFFER_TAGS = 512;
const MAX_SINGLE_TAG_BYTES = 16 * 1024 * 1024;

export interface ParsedFlvTag {
    readonly tagType: number;
    readonly timestamp: number;
    readonly bytes: Uint8Array;
    readonly isScript: boolean;
    readonly isVideoSeqHeader: boolean;
    readonly isAudioSeqHeader: boolean;
    readonly isVideoKeyframe: boolean;
}

export interface FlvJoinSnapshot {
    readonly bytes: Uint8Array;
    readonly baseTimestamp: number;
    readonly keyframeTimestamp: number;
    readonly tagCount: number;
}

export interface FlvTagFramerOptions {
    maxBufferBytes?: number;
    maxBufferTags?: number;
}

export function readFlvTagTimestamp(tag: Uint8Array): number {
    if (tag.byteLength < 11) return 0;
    const low24 = (tag[4] << 16) | (tag[5] << 8) | tag[6];
    const high8 = tag[7];
    return ((high8 << 24) | low24) >>> 0;
}

export function cloneFlvTagWithTimestamp(
    tag: Uint8Array,
    timestampMs: number
): Uint8Array {
    const out = new Uint8Array(tag.byteLength);
    out.set(tag);
    const ts = Math.max(0, Math.floor(timestampMs)) >>> 0;
    out[4] = (ts >>> 16) & 0xff;
    out[5] = (ts >>> 8) & 0xff;
    out[6] = ts & 0xff;
    out[7] = (ts >>> 24) & 0xff;
    return out;
}

function concatUint8Arrays(parts: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const part of parts) {
        total += part.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        merged.set(part, offset);
        offset += part.byteLength;
    }
    return merged;
}

function classifyFlvTag(tag: Uint8Array): {
    tagType: number;
    isScript: boolean;
    isVideoSeqHeader: boolean;
    isAudioSeqHeader: boolean;
    isVideoKeyframe: boolean;
} {
    const tagType = tag[0] & 0x1f;
    const dataSize = (tag[1] << 16) | (tag[2] << 8) | tag[3];
    const isScript = tagType === 18;
    let isVideoSeqHeader = false;
    let isAudioSeqHeader = false;
    let isVideoKeyframe = false;

    if (tagType === 8 && dataSize >= 2) {
        const soundFormat = (tag[11] >>> 4) & 0x0f;
        const aacPacketType = tag[12];
        if (soundFormat === 10 && aacPacketType === 0) {
            isAudioSeqHeader = true;
        }
    } else if (tagType === 9 && dataSize >= 1) {
        const firstByte = tag[11];
        const isExHeader = (firstByte & 0x80) !== 0;
        if (isExHeader) {
            const frameType = (firstByte >>> 4) & 0x07;
            const packetType = firstByte & 0x0f;
            if (packetType === 0) {
                isVideoSeqHeader = true;
            } else if (
                frameType === 1 &&
                (packetType === 1 || packetType === 3)
            ) {
                isVideoKeyframe = true;
            }
        } else {
            const frameType = (firstByte >>> 4) & 0x0f;
            const codecId = firstByte & 0x0f;
            if ((codecId === 7 || codecId === 12) && dataSize >= 2) {
                const packetType = tag[12];
                if (packetType === 0) {
                    isVideoSeqHeader = true;
                } else if (frameType === 1 && packetType === 1) {
                    isVideoKeyframe = true;
                }
            } else if (frameType === 1) {
                isVideoKeyframe = true;
            }
        }
    }

    return {
        tagType,
        isScript,
        isVideoSeqHeader,
        isAudioSeqHeader,
        isVideoKeyframe
    };
}

/**
 * Pure in-memory incremental FLV tag framer.
 *
 * Parses arbitrarily chunked HTTP-FLV response streams on exact FLV tag
 * boundaries, caches the 13-byte header and latest sequence/script headers,
 * maintains a bounded rolling tail of complete media tags, and assembles a
 * self-contained keyframe-aligned FLV stream for mid-stream cast joins.
 */
export class FlvTagFramer {
    private readonly maxBufferBytes: number;
    private readonly maxBufferTags: number;

    private pending = new Uint8Array(0);
    private flvHeader?: Uint8Array;
    private headerInvalid = false;

    private scriptTag?: Uint8Array;
    private videoSeqHeader?: Uint8Array;
    private audioSeqHeader?: Uint8Array;

    private rollingTags: ParsedFlvTag[] = [];
    private rollingBytes = 0;

    constructor(opts: FlvTagFramerOptions = {}) {
        this.maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
        this.maxBufferTags = opts.maxBufferTags ?? DEFAULT_MAX_BUFFER_TAGS;
    }

    get hasHeader(): boolean {
        return this.flvHeader !== undefined;
    }

    get isCorrupted(): boolean {
        return this.headerInvalid;
    }

    get bufferedTagCount(): number {
        return this.rollingTags.length;
    }

    get bufferedBytes(): number {
        return this.rollingBytes;
    }

    get hasVideoSeqHeader(): boolean {
        return this.videoSeqHeader !== undefined;
    }

    get hasAudioSeqHeader(): boolean {
        return this.audioSeqHeader !== undefined;
    }

    get hasScriptTag(): boolean {
        return this.scriptTag !== undefined;
    }

    reset(): void {
        this.pending = new Uint8Array(0);
        this.flvHeader = undefined;
        this.headerInvalid = false;
        this.scriptTag = undefined;
        this.videoSeqHeader = undefined;
        this.audioSeqHeader = undefined;
        this.rollingTags = [];
        this.rollingBytes = 0;
    }

    /**
     * Ingests an arbitrary byte chunk and returns all newly completed FLV tags.
     */
    push(chunk: Uint8Array | ArrayBuffer): ParsedFlvTag[] {
        const incoming =
            chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (incoming.byteLength === 0 || this.headerInvalid) {
            return [];
        }

        if (this.pending.byteLength === 0) {
            this.pending = incoming.slice();
        } else {
            const combined = new Uint8Array(
                this.pending.byteLength + incoming.byteLength
            );
            combined.set(this.pending, 0);
            combined.set(incoming, this.pending.byteLength);
            this.pending = combined;
        }

        let offset = 0;

        if (!this.flvHeader) {
            if (this.pending.byteLength < FLV_HEADER_MIN_BYTES) {
                return [];
            }
            if (
                this.pending[0] !== 0x46 ||
                this.pending[1] !== 0x4c ||
                this.pending[2] !== 0x56 ||
                this.pending[3] !== 0x01
            ) {
                this.headerInvalid = true;
                this.pending = new Uint8Array(0);
                return [];
            }
            const dataOffset =
                ((this.pending[5] << 24) |
                    (this.pending[6] << 16) |
                    (this.pending[7] << 8) |
                    this.pending[8]) >>>
                0;
            if (dataOffset < 9 || dataOffset > 64) {
                this.headerInvalid = true;
                this.pending = new Uint8Array(0);
                return [];
            }
            const totalHeaderLen = dataOffset + 4;
            if (this.pending.byteLength < totalHeaderLen) {
                return [];
            }
            this.flvHeader = this.pending.slice(0, totalHeaderLen);
            offset = totalHeaderLen;
        }

        const completed: ParsedFlvTag[] = [];

        while (this.pending.byteLength - offset >= 11) {
            const dataSize =
                (this.pending[offset + 1] << 16) |
                (this.pending[offset + 2] << 8) |
                this.pending[offset + 3];
            if (dataSize > MAX_SINGLE_TAG_BYTES) {
                this.headerInvalid = true;
                this.pending = new Uint8Array(0);
                return completed;
            }
            const totalTagLen = 11 + dataSize + 4;
            if (this.pending.byteLength - offset < totalTagLen) {
                break;
            }

            const tagBytes = this.pending.slice(offset, offset + totalTagLen);
            offset += totalTagLen;

            const info = classifyFlvTag(tagBytes);
            const timestamp = readFlvTagTimestamp(tagBytes);
            const parsed: ParsedFlvTag = {
                tagType: info.tagType,
                timestamp,
                bytes: tagBytes,
                isScript: info.isScript,
                isVideoSeqHeader: info.isVideoSeqHeader,
                isAudioSeqHeader: info.isAudioSeqHeader,
                isVideoKeyframe: info.isVideoKeyframe
            };

            if (parsed.isScript) {
                this.scriptTag = tagBytes;
            } else if (parsed.isVideoSeqHeader) {
                this.videoSeqHeader = tagBytes;
            } else if (parsed.isAudioSeqHeader) {
                this.audioSeqHeader = tagBytes;
            } else {
                this.appendRollingTag(parsed);
            }

            completed.push(parsed);
        }

        this.pending = offset > 0 ? this.pending.slice(offset) : this.pending;
        return completed;
    }

    /**
     * Assembles a self-contained FLV byte stream starting from the latest
     * complete video keyframe in the rolling buffer, with header + cached
     * script/sequence headers at timestamp 0 and subsequent tags normalized
     * relative to the keyframe timestamp.
     *
     * Returns null when the FLV header or a complete keyframe is not yet
     * available.
     */
    buildJoinSnapshot(): FlvJoinSnapshot | null {
        if (!this.flvHeader) return null;

        let keyframeIndex = -1;
        for (let i = this.rollingTags.length - 1; i >= 0; i--) {
            if (this.rollingTags[i].isVideoKeyframe) {
                keyframeIndex = i;
                break;
            }
        }
        if (keyframeIndex < 0) return null;

        const keyframeTag = this.rollingTags[keyframeIndex];
        const baseTimestamp = keyframeTag.timestamp;
        const parts: Uint8Array[] = [this.flvHeader];

        if (this.scriptTag) {
            parts.push(cloneFlvTagWithTimestamp(this.scriptTag, 0));
        }
        if (this.videoSeqHeader) {
            parts.push(cloneFlvTagWithTimestamp(this.videoSeqHeader, 0));
        }
        if (this.audioSeqHeader) {
            parts.push(cloneFlvTagWithTimestamp(this.audioSeqHeader, 0));
        }

        let mediaTagCount = 0;
        for (let i = keyframeIndex; i < this.rollingTags.length; i++) {
            const tag = this.rollingTags[i];
            const normalizedTs = Math.max(0, tag.timestamp - baseTimestamp);
            parts.push(cloneFlvTagWithTimestamp(tag.bytes, normalizedTs));
            mediaTagCount++;
        }

        return {
            bytes: concatUint8Arrays(parts),
            baseTimestamp,
            keyframeTimestamp: keyframeTag.timestamp,
            tagCount: mediaTagCount
        };
    }

    /**
     * Normalizes a list of newly completed tags relative to the active stream's
     * baseTimestamp so they can be appended seamlessly after buildJoinSnapshot().
     */
    normalizeContinuationTags(
        tags: ParsedFlvTag[],
        baseTimestamp: number
    ): Uint8Array {
        const parts: Uint8Array[] = [];
        for (const tag of tags) {
            if (tag.isScript || tag.isVideoSeqHeader || tag.isAudioSeqHeader) {
                const ts = Math.max(0, tag.timestamp - baseTimestamp);
                parts.push(cloneFlvTagWithTimestamp(tag.bytes, ts));
                continue;
            }
            const normalizedTs = Math.max(0, tag.timestamp - baseTimestamp);
            parts.push(cloneFlvTagWithTimestamp(tag.bytes, normalizedTs));
        }
        return concatUint8Arrays(parts);
    }

    private appendRollingTag(tag: ParsedFlvTag): void {
        this.rollingTags.push(tag);
        this.rollingBytes += tag.bytes.byteLength;

        while (
            this.rollingTags.length > this.maxBufferTags ||
            (this.rollingBytes > this.maxBufferBytes &&
                this.rollingTags.length > 1)
        ) {
            const evicted = this.rollingTags.shift();
            if (!evicted) break;
            this.rollingBytes -= evicted.bytes.byteLength;
        }
    }
}
