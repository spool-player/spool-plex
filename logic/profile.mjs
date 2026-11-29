// SPDX-License-Identifier: MPL-2.0
import { asArray, finiteNumber, records, ticks } from './items.mjs';

// Match Spool's first-party quality precedence, then express it in Plex's units.
export function maxBitrate(context, local) {
    return context.maxBitrate || (context.unlimitedLocalNetwork && local ? 1000000000 : 0)
        || context.preferredMaxBitrate || context.measuredBitrate || 120000000;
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

export function playbackPlan(media, context, local, isVideo = true) {
    const part = asArray(media.Part)[0] || {};
    const video = records(part.Stream).find(s => s.streamType === 1 || s.streamType === '1');
    const codec = String((video && video.codec) || media.videoCodec || '').toLowerCase();
    const height = wholeNumber((video && video.height) || media.height);
    const bitrate = wholeNumber(Number(media.bitrate) * 1000, 1000000000000);
    const ceiling = maxBitrate(context, local);
    const heightLimit = maxHeight(context);
    const codecs = (context.videoCodecs || []).map(c => String(c).trim().toLowerCase());
    const decodable = !context.restrictVideoCodecs || !isVideo || codecs.indexOf(codec) >= 0;
    // Missing analysis is not evidence that a constrained source fits.
    const fits = bitrate > 0 && bitrate <= ceiling && (!isVideo || !heightLimit || height > 0 && height <= heightLimit);
    const transcode = Boolean(context.forceTranscode || !fits || !decodable);
    if (transcode && isVideo && context.restrictVideoCodecs && codecs.indexOf('h264') < 0)
        throw new Error('unsupported_transcode_codec');
    const resolutionHeight = heightLimit && height ? Math.min(heightLimit, height) : heightLimit || height;
    const width = wholeNumber((video && video.width) || media.width);
    const resolutionWidth = width && height ? Math.floor(width * resolutionHeight / height / 2) * 2
        : Math.floor(resolutionHeight * 16 / 9 / 2) * 2;
    const sizeBytes = positiveInteger(part.size);
    const partRuntimeTicks = runtimeTicks(part.duration);
    return {
        ceiling: ceiling, height: heightLimit, isVideo: isVideo,
        source: { bitrate: bitrate, width: width, height: height, sizeBytes: sizeBytes,
            runtimeTicks: runtimeTicks(media.duration) || partRuntimeTicks },
        // File duration belongs to this part, never the movie or edition timeline.
        delivery: { bitrate: bitrate, sizeBytes: sizeBytes, runtimeTicks: partRuntimeTicks },
        direct: !transcode && (!isVideo || !context.preferRemux || context.maxBitrate >= 1000000000),
        // Copying an over-limit or unsupported video would silently ignore the choice.
        directStream: transcode ? 0 : 1,
        bitrateKbps: Math.floor(ceiling / 1000),
        resolution: resolutionHeight ? Math.max(2, resolutionWidth) + 'x' + resolutionHeight : undefined
    };
}
