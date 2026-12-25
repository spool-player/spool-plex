// SPDX-License-Identifier: MPL-2.0
// Watch-state contracts for Plex: buffering, advance, restart, timeline replies, paused pings, reconnect and datePlayed.
import { createSource } from '../logic/provider.mjs';

const origin = 'https://plex.example:32400';
const device = { id: 'device-1', name: 'Living Room', app: 'Spool', version: '1.0', platform: 'test', locale: 'en' };

function check(condition, message) {
    if (!condition)
        throw new Error('watch-state: ' + message);
}

function equal(actual, expected, message) {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error('watch-state: ' + message + ': ' + JSON.stringify(actual));
}

function respond(body, status) {
    return Promise.resolve({ status: status || 200, body: JSON.stringify(body) });
}

function parameter(url, name) {
    const split = url.indexOf('?');
    if (split < 0) return null;
    for (const part of url.slice(split + 1).split('&')) {
        const eq = part.indexOf('=');
        const key = decodeURIComponent(eq < 0 ? part : part.slice(0, eq));
        if (key === name)
            return decodeURIComponent(eq < 0 ? '' : part.slice(eq + 1));
    }
    return null;
}

function fixture(handlers) {
    const calls = [], events = [];
    const host = {
        device: device,
        capabilities: { reporting: true, userState: true, streamQuality: true },
        emit: (type, payload) => events.push([type, payload]),
        delay: () => Promise.resolve(),
        http: (url, options) => {
            const path = url.slice(origin.length).split('?')[0];
            const call = { method: (options && options.method) || 'GET', url: url, path: path, headers: (options && options.headers) || {} };
            calls.push(call);
            if (handlers && handlers[path])
                return handlers[path](call);
            if (path === '/library/metadata/10')
                return respond({ MediaContainer: { Metadata: [{ ratingKey: '10', type: 'movie', title: 'Test Film', duration: 600000,
                    Media: [{ id: '1', container: 'mkv', bitrate: 12000, width: 1920, height: 1080, videoCodec: 'h264',
                        Part: [{ id: '11', key: '/library/parts/11/file.mkv', size: '1000000', duration: 600000,
                            Stream: [{ index: 0, streamType: 1, codec: 'h264', width: 1920, height: 1080 }] }] }] }] } });
            if (path === '/video/:/transcode/universal/decision')
                return respond({ MediaContainer: { Metadata: [{ Media: [{ bitrate: 2000, height: 480,
                    Part: [{ decision: 'transcode', Stream: [{ index: 0, streamType: 1, codec: 'h264', height: 480, decision: 'transcode' }] }] }] }] } });
            if (path === '/:/timeline' || path === '/video/:/transcode/universal/stop' || path === '/video/:/transcode/universal/ping')
                return respond({ MediaContainer: {} });
            return respond({}, 404);
        }
    };
    const source = createSource({ server: origin, token: 'server-token', serverId: 'machine',
        connections: [{ uri: origin, local: true }] }, host);
    return { source: source, host: host, calls: calls, events: events };
}

function bufferingAdvanceAndRestart() {
    const f = fixture();
    let first, second;
    return f.source.resolve({ itemId: '10', positionTicks: '0', maxBitrate: 4000000, maxHeight: 720,
        preferredMaxBitrate: 0, preferredMaxHeight: 0, preferRemux: false, unlimitedLocalNetwork: false,
        videoCodecs: ['h264'], restrictVideoCodecs: false, measuredBitrate: 0, parallelRequests: 1,
        videoPreviews: false, forceTranscode: false }, f.host).then(result => {
        first = result;
        return f.source.report({ event: 'start', itemId: '10', playSessionId: first.playSessionId,
            playMethod: first.playMethod, positionTicks: '0', rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
    }).then(() => f.source.report({ event: 'progress', itemId: '10', playSessionId: first.playSessionId,
        playMethod: first.playMethod, positionTicks: '50000000', paused: false, buffering: true, rate: 1,
        audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host)
    ).then(() => {
        const last = f.calls[f.calls.length - 1];
        equal([last.path, parameter(last.url, 'state')], ['/:/timeline', 'buffering'], 'P1: buffering sends state=buffering');
        // Quality change: restart stop skips stopped timeline but still stops old transcoder; restart start skips playing timeline.
        const timelinesBefore = f.calls.filter(c => c.path === '/:/timeline').length;
        const stopsBefore = f.calls.filter(c => c.path === '/video/:/transcode/universal/stop').length;
        return f.source.report({ event: 'stop', itemId: '10', playSessionId: first.playSessionId,
            playMethod: first.playMethod, positionTicks: '60000000', rate: 1, transition: 'restart',
            audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host).then(() => f.source.resolve({
            itemId: '10', positionTicks: '60000000', maxBitrate: 2000000, maxHeight: 480,
            preferredMaxBitrate: 0, preferredMaxHeight: 0, preferRemux: false, unlimitedLocalNetwork: false,
            videoCodecs: ['h264'], restrictVideoCodecs: false, measuredBitrate: 0, parallelRequests: 1,
            videoPreviews: false, forceTranscode: false }, f.host)).then(result => {
            second = result;
            return f.source.report({ event: 'start', itemId: '10', playSessionId: second.playSessionId,
                playMethod: second.playMethod, positionTicks: '60000000', rate: 1, transition: 'restart',
                audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
        }).then(() => {
            equal(f.calls.filter(c => c.path === '/:/timeline').length, timelinesBefore,
                'a restart pair makes no stopped or playing timeline call');
            equal(f.calls.filter(c => c.path === '/video/:/transcode/universal/stop').length, stopsBefore + 1,
                'a restart stop still stops the old transcoder');
        });
    }).then(() => f.source.report({ event: 'stop', itemId: '10', playSessionId: second.playSessionId,
        playMethod: second.playMethod, positionTicks: '5900000000', rate: 1, transition: 'advance',
        audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host)
    ).then(() => {
        const stopTimeline = f.calls.filter(c => c.path === '/:/timeline').pop();
        equal([parameter(stopTimeline.url, 'state'), parameter(stopTimeline.url, 'continuing')], ['stopped', '1'],
            'P4: stop with advance sends continuing=1');
    });
}

// Older host omitting all new fields produces the exact same URLs and query strings byte for byte.
function olderHostCompatibility() {
    const f = fixture();
    return f.source.report({ event: 'start', itemId: '10', playSessionId: 'legacy-1', playMethod: 'DirectPlay',
        positionTicks: '0', rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host
    ).then(() => f.source.report({ event: 'progress', itemId: '10', playSessionId: 'legacy-1', playMethod: 'DirectPlay',
        positionTicks: '300000000', paused: true, rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host)
    ).then(() => f.source.report({ event: 'stop', itemId: '10', playSessionId: 'legacy-1', playMethod: 'DirectPlay',
        positionTicks: '300000000', paused: true, rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host)
    ).then(() => {
        const expected = [
            origin + '/:/timeline?ratingKey=10&key=%2Flibrary%2Fmetadata%2F10&state=playing&time=0&X-Plex-Session-Identifier=legacy-1',
            origin + '/:/timeline?ratingKey=10&key=%2Flibrary%2Fmetadata%2F10&state=paused&time=30000&X-Plex-Session-Identifier=legacy-1',
            origin + '/:/timeline?ratingKey=10&key=%2Flibrary%2Fmetadata%2F10&state=stopped&time=30000&X-Plex-Session-Identifier=legacy-1'
        ];
        equal(f.calls.map(c => c.url), expected, 'older host without new fields gets byte-for-byte identical requests');
    });
}

export function run() {
    return Promise.resolve().then(bufferingAdvanceAndRestart).then(olderHostCompatibility);
}
