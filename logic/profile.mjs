// SPDX-License-Identifier: MPL-2.0
import { asArray, finiteNumber, records, ticks } from './items.mjs';

// Plex limits every relay connection to 2 Mbps, with or without Plex Pass
// (support article 216766168), and the server does not lower a transcode to
// fit: the client must ask. That is the whole connection, video, audio and
// container together, and bitrates are averages, so 15% is left for peaks and
// overhead; a 1.9 Mbps film sent as it is would stall.
const relayLink = 2000000;
const relayCeiling = 1700000;

// Match Spool's first-party quality precedence, then express it in Plex's units.
// Only a quality picked for this play may exceed what the connection carries.
export function maxBitrate(context, local, connectionLimit = Infinity) {
    return context.maxBitrate || Math.min(connectionLimit, (context.unlimitedLocalNetwork && local ? 1000000000 : 0)
        || context.preferredMaxBitrate || context.measuredBitrate || 120000000);
}

export function maxHeight(context) {
    return context.maxHeight || context.preferredMaxHeight || 0;
}

function positiveInteger(value) {
    if (typeof value === 'number')
        return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    if (typeof value !== 'string' || !/^[0-9]+$/.test(value))
        return undefined;
    const decimal = value.replace(/^0+/, '');
    return decimal && (decimal.length < 19 || decimal.length === 19 && decimal <= '9223372036854775807')
        ? decimal : undefined;
}

function runtimeTicks(duration) {
    const milliseconds = positiveInteger(duration);
    return milliseconds === undefined ? undefined : ticks(milliseconds);
}

function wholeNumber(value, maximum = 2147483647) {
    const number = finiteNumber(value);
    return Number.isInteger(number) && number <= maximum ? number : 0;
}

export function playbackPlan(media, context, local, isVideo = true, relay = false) {
    const part = asArray(media.Part)[0] || {};
    const video = records(part.Stream).find(s => s.streamType === 1 || s.streamType === '1');
    const codec = String((video && video.codec) || media.videoCodec || '').toLowerCase();
    const height = wholeNumber((video && video.height) || media.height);
    // PMS names none for some files, FLAC songs among them. A file with one
    // part tells it by its size and length.
    const length = Number(part.duration || media.duration);
    const measured = asArray(media.Part).length === 1 && length > 0 ? Math.round(Number(part.size) * 8000 / length) : 0;
    const bitrate = wholeNumber(Number(media.bitrate) * 1000, 1000000000000) || wholeNumber(measured, 1000000000000);
    const ceiling = maxBitrate(context, local, relay ? relayCeiling : undefined);
    const heightLimit = maxHeight(context);
    const codecs = (context.videoCodecs || []).map(c => String(c).trim().toLowerCase());
    const decodable = !context.restrictVideoCodecs || !isVideo || codecs.indexOf(codec) >= 0;
    // Missing analysis is not evidence that a constrained source fits.
    const fits = bitrate > 0 && bitrate <= ceiling && (!isVideo || !heightLimit || height > 0 && height <= heightLimit);
    const transcode = Boolean(context.forceTranscode || !fits || !decodable);
    if (transcode && isVideo && context.restrictVideoCodecs && codecs.indexOf('h264') < 0)
        throw new Error('unsupported_transcode_codec');
    const reasons = [];
    if (bitrate > ceiling)
        reasons.push('bitrateLimit');
    if (isVideo && heightLimit && height > heightLimit)
        reasons.push('resolution');
    if (codec && !decodable)
        reasons.push('videoCodec');
    const resolutionHeight = heightLimit && height ? Math.min(heightLimit, height) : heightLimit || height;
    const width = wholeNumber((video && video.width) || media.width);
    const resolutionWidth = width && height ? Math.floor(width * resolutionHeight / height / 2) * 2
        : Math.floor(resolutionHeight * 16 / 9 / 2) * 2;
    const sizeBytes = positiveInteger(part.size);
    const partRuntimeTicks = runtimeTicks(part.duration);
    return {
        ceiling: ceiling,
        // The relay ceiling is a target with headroom, not a limit anyone chose:
        // output slightly over it is still played while the relay can carry it,
        // but never over a picked, saved or measured limit.
        outputCeiling: maxBitrate(context, local, relay ? relayLink : undefined),
        height: heightLimit, isVideo: isVideo, reasons: reasons,
        source: { bitrate: bitrate, width: width, height: height, sizeBytes: sizeBytes,
            runtimeTicks: asArray(media.Part).length > 1 ? partRuntimeTicks : runtimeTicks(media.duration) || partRuntimeTicks },
        // File duration belongs to this part, never the movie or edition timeline.
        delivery: { bitrate: bitrate, sizeBytes: sizeBytes, runtimeTicks: partRuntimeTicks },
        direct: !transcode && (!isVideo || !context.preferRemux || context.maxBitrate >= 1000000000),
        // Copying an over-limit or unsupported video would silently ignore the choice.
        directStream: transcode ? 0 : 1,
        bitrateKbps: Math.floor(ceiling / 1000),
        resolution: resolutionHeight ? Math.max(2, resolutionWidth) + 'x' + resolutionHeight : undefined
    };
}
