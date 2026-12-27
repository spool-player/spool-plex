// SPDX-License-Identifier: MPL-2.0
// Watch-state contracts for Plex: buffering, advance, restart, timeline replies, paused pings, reconnect and datePlayed.
import { createSource } from '../logic/provider.mjs';
import { connect } from '../logic/events.mjs';
import { item } from '../logic/items.mjs';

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
        // A failed replacement may never start. The old session must be closed at the final position.
        const timelinesBefore = f.calls.filter(c => c.path === '/:/timeline').length;
        const stopsBefore = f.calls.filter(c => c.path === '/video/:/transcode/universal/stop').length;
        return f.source.report({ event: 'stop', itemId: '10', playSessionId: first.playSessionId,
            playMethod: first.playMethod, positionTicks: '60000000', rate: 1, transition: 'restart',
            audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host).then(() => {
            const last = f.calls.filter(c => c.path === '/:/timeline').pop();
            equal(['state', 'time', 'continuing'].map(k => parameter(last.url, k)), ['stopped', '6000', null],
                'restart stop saves the last position even without a replacement');
            return f.source.resolve({
                itemId: '10', positionTicks: '60000000', maxBitrate: 2000000, maxHeight: 480,
                preferredMaxBitrate: 0, preferredMaxHeight: 0, preferRemux: false, unlimitedLocalNetwork: false,
                videoCodecs: ['h264'], restrictVideoCodecs: false, measuredBitrate: 0, parallelRequests: 1,
                videoPreviews: false, forceTranscode: false }, f.host);
        }).then(result => {
            second = result;
            return f.source.report({ event: 'start', itemId: '10', playSessionId: second.playSessionId,
                playMethod: second.playMethod, positionTicks: '60000000', rate: 1, transition: 'restart',
                audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
        }).then(() => {
            const timelines = f.calls.filter(c => c.path === '/:/timeline');
            equal([timelines.length, parameter(timelines[timelinesBefore + 1].url, 'state'),
                parameter(timelines[timelinesBefore + 1].url, 'X-Plex-Session-Identifier')],
                [timelinesBefore + 2, 'playing', second.playSessionId], 'replacement reports its own session');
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

function timelineEndedAndPausedPing() {
    let timelineResponse = { MediaContainer: {} };
    let pingStatus = 200;
    const f = fixture({
        '/:/timeline': () => respond(timelineResponse),
        '/video/:/transcode/universal/ping': () => respond({}, pingStatus)
    });
    const realNow = Date.now;
    let now = 1800000000000;
    Date.now = () => now;
    let transcodeSession;
    return f.source.resolve({ itemId: '10', positionTicks: '0', maxBitrate: 2000000, maxHeight: 480,
        preferredMaxBitrate: 0, preferredMaxHeight: 0, preferRemux: false, unlimitedLocalNetwork: false,
        videoCodecs: ['h264'], restrictVideoCodecs: false, measuredBitrate: 0, parallelRequests: 1,
        videoPreviews: false, forceTranscode: false }, f.host).then(result => {
        transcodeSession = result;
        return f.source.report({ event: 'start', itemId: '10', playSessionId: transcodeSession.playSessionId,
            playMethod: transcodeSession.playMethod, positionTicks: '0', rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
    }).then(reply => {
        equal(reply, {}, 'normal timeline reply returns empty object');
        // P3: paused transcode pings immediately, then at most once every 30 s.
        const pause = () => f.source.report({ event: 'progress', itemId: '10', playSessionId: transcodeSession.playSessionId,
            playMethod: transcodeSession.playMethod, deviceAt: now, positionTicks: '100000000', paused: true, rate: 1,
            audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
        return pause().then(() => {
            const pings = f.calls.filter(c => c.path === '/video/:/transcode/universal/ping');
            equal([pings.length, parameter(pings[0].url, 'session')], [1, transcodeSession.playSessionId],
                'P3: paused transcode sends ping with session id');
            now += 10000;
            return pause();
        }).then(() => {
            now += 19000;
            return pause();
        }).then(() => {
            equal(f.calls.filter(c => c.path === '/video/:/transcode/universal/ping').length, 1,
                'P3: paused ticks within 30 s do not ping again');
            now += 1000;
            pingStatus = 500;
            return pause();
        }).then(reply => {
            equal([f.calls.filter(c => c.path === '/video/:/transcode/universal/ping').length, reply], [2, {}],
                'P3: pings again at 30 s and a failed ping does not fail report');
            // DirectPlay paused sends no transcoder ping.
            return f.source.report({ event: 'progress', itemId: '10', playSessionId: 'direct-1', playMethod: 'DirectPlay',
                positionTicks: '100000000', paused: true, rate: 1, audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
        }).then(() => {
            equal(f.calls.filter(c => c.path === '/video/:/transcode/universal/ping').length, 2,
                'DirectPlay paused never pings the transcoder');
            // P2: server termination uses local words and skips ping.
            now += 60000;
            pingStatus = 200;
            timelineResponse = { MediaContainer: { terminationCode: 2013, terminationText: 'Stream limit reached.',
                playbackState: 'ignore', mdeDecisionCode: 1000, extraSecret: 'must-not-appear' } };
            return pause();
        }).then(reply => {
            equal(reply, { ended: { code: 'playback_terminated', severity: 'error', summary: 'The server ended this playback.' } },
                'P2: ended excludes server text');
            const serialized = JSON.stringify(reply);
            check(serialized.indexOf('must-not-appear') < 0 && serialized.indexOf('mdeDecisionCode') < 0
                && serialized.indexOf('playbackState') < 0, 'P2: no other reply fields leak');
            equal(f.calls.filter(c => c.path === '/video/:/transcode/universal/ping').length, 2,
                'terminated session does not send a transcoder ping');
            timelineResponse = { MediaContainer: { terminationCode: 0, terminationText: 'Example sentence.' } };
            return pause();
        }).then(reply => {
            equal(reply, {}, 'ordinary server text cannot end playback with a zero code');
            // Termination code without text uses fallback summary.
            timelineResponse = { MediaContainer: { terminationCode: 2000 } };
            return f.source.report({ event: 'progress', itemId: '10', playSessionId: transcodeSession.playSessionId,
                playMethod: transcodeSession.playMethod, positionTicks: '100000000', paused: false, rate: 1,
                audioStreamIndex: -1, subtitleStreamIndex: -1 }, f.host);
        }).then(reply => {
            equal(reply, { ended: { code: 'playback_terminated', severity: 'error', summary: 'The server ended this playback.' } },
                'P2: terminationCode without text still returns ended');
        });
    }).then(() => { Date.now = realNow; }, error => { Date.now = realNow; throw error; });
}

// Point 8: userStateStale on socket reconnect (not initial open) and datePlayed from lastViewedAt.
function reconnectAndDatePlayed() {
    const sockets = [], events = [];
    let refuse = false;
    const delays = [];
    const host = {
        emit: (type, payload) => events.push([type, payload]),
        delay: () => new Promise(resolve => delays.push(resolve)),
        socket: () => {
            if (refuse) throw new Error('socket_denied');
            const s = { onopen: null, onmessage: null, onclose: null, closed: false, close() { this.closed = true; } };
            sockets.push(s);
            return s;
        }
    };
    const stop = connect(host, 'wss://plex.example:32400/:/websockets/notifications', {});
    sockets[0].onopen();
    equal(events, [], 'initial socket open does not emit userStateStale');
    sockets[0].onclose(1006);
    delays.shift()();
    return Promise.resolve().then(() => {
        check(sockets.length === 2, 'socket reopens after drop');
        sockets[1].onopen();
        equal(events, [['userStateStale', {}]], 'reconnected socket emits userStateStale');
        // After an initial refusal, connecting also emits userStateStale.
        stop();
        events.length = 0;
        sockets.length = 0;
        refuse = true;
        const stop2 = connect(host, 'wss://plex.example:32400/:/websockets/notifications', {});
        refuse = false;
        delays.shift()();
        return Promise.resolve().then(() => {
            sockets[0].onopen();
            equal(events, [['userStateStale', {}]], 'recovery after refused open emits userStateStale');
            stop2();
        });
    }).then(() => {
        equal(item({ ratingKey: '1', type: 'movie', title: 'A', lastViewedAt: 1700000000 }).datePlayed,
            '2023-11-14T22:13:20.000Z', 'datePlayed comes from numeric lastViewedAt');
        equal(item({ ratingKey: '2', type: 'episode', title: 'B', lastViewedAt: '1700000060' }).datePlayed,
            '2023-11-14T22:14:20.000Z', 'datePlayed comes from string lastViewedAt');
        equal(item({ ratingKey: '3', type: 'movie', title: 'C' }).datePlayed, '', 'missing lastViewedAt leaves datePlayed empty');
    });
}

function legacyConversion() {
    const f = fixture();
    return f.source.report({ event: 'progress', itemId: '10', playSessionId: 'older', playMethod: 'Transcode',
        paused: true, positionTicks: '100000000' }, f.host).then(() =>
        equal(f.calls.map(c => c.path), ['/:/timeline'], 'legacy pause sends only the timeline'));
}

function socketBackoff() {
    const sockets = [];
    const timers = [];
    const stop = connect({
        socket: () => {
            const socket = { close: () => {} };
            sockets.push(socket);
            return socket;
        },
        delay: ms => new Promise(resolve => timers.push({ ms: ms, fire: resolve }))
    }, 'wss://media.example/', {});
    function advance(remaining) {
        check(timers.length === 1, 'only one reconnect timer runs');
        const timer = timers.shift();
        check(timer.ms > 0 && timer.ms <= 10000 && timer.ms <= remaining, 'bounded reconnect delay, got ' + timer.ms);
        timer.fire();
        return Promise.resolve().then(() => {
            if (remaining === timer.ms) return;
            check(!sockets.length, 'no early reconnect between timers');
            return advance(remaining - timer.ms);
        });
    }
    return [2000, 4000, 8000, 16000, 32000, 60000].reduce((chain, ms) => chain.then(() => {
        sockets.shift().onclose();
        return advance(ms);
    }), Promise.resolve()).then(() => {
        check(sockets.length === 1, 'reconnect after the full backoff');
        stop();
    });
}

export function run() {
    return Promise.resolve().then(bufferingAdvanceAndRestart).then(timelineEndedAndPausedPing)
        .then(reconnectAndDatePlayed).then(socketBackoff).then(olderHostCompatibility).then(legacyConversion);
}
