// SPDX-License-Identifier: MPL-2.0
import { createSource } from '../logic/provider.mjs';

const direct = 'https://203-0-113-9.abc.plex.direct:32400';
const relayed = 'https://198-51-100-7.abc.plex.direct:8443';

function check(value, message) { if (!value) throw new Error('relay: ' + message); }
function fails(action, expected) {
    return Promise.resolve().then(action).then(() => { throw new Error('relay: expected ' + expected); },
        error => check(error.message === expected, 'expected ' + expected + ', got ' + error.message));
}
function parameter(url, name) {
    const match = new RegExp('[?&]' + name + '=([^&]*)').exec(url);
    return match ? decodeURIComponent(match[1]) : '';
}

// A server saved with a direct remote address and a relay, currently on `server`.
// `outputKbps` is what the server says a transcode comes to; by default, what was asked for.
// `answer` may return its own promise for a request instead of the usual answer.
function fixture(server, type, kbps, options = {}) {
    const calls = [];
    const music = type === 'track';
    const row = { ratingKey: '1', type: type, duration: 7200000, Media: [{ id: 2, bitrate: kbps, height: music ? undefined : 1080,
        container: music ? 'mp3' : 'mkv', Part: [{ id: 3, key: '/library/parts/3/1/file.mkv', size: 8388608,
            Stream: [music ? { streamType: 2, codec: 'mp3', index: 0 }
                : { streamType: 1, codec: 'h264', index: 0, width: 1920, height: 1080 }] }] }] };
    const host = { device: { id: 'device' }, emit: () => {}, isLogEnabled: () => false, delay: () => new Promise(() => {}),
        http: url => {
            calls.push(url);
            const own = options.answer && options.answer(url);
            if (own) return own;
            if (url.startsWith(direct) && server === relayed && !options.directAnswers)
                return Promise.reject(new Error('network_error'));
            const path = url.slice(url.indexOf('/', 8)).split('?')[0];
            let box = { machineIdentifier: 'machine' };
            if (path === '/library/metadata/1') box = { Metadata: [row] };
            else if (path.endsWith('/decision')) box = { generalDecisionCode: 1001, Metadata: [{ Media: [{
                bitrate: options.outputKbps || Number(parameter(url, 'maxVideoBitrate')), Part: [{ decision: 'transcode', Stream: [{
                    streamType: 1, codec: 'h264', index: 0, height: 1080, decision: 'transcode' }] }] }] }] };
            return Promise.resolve({ status: 200, body: JSON.stringify({ MediaContainer: box }) });
        } };
    const source = createSource({ server: server, token: 'secret', serverId: 'machine', connections: [
        { uri: direct, local: options.local === true }, { uri: relayed, local: false, relay: true }] }, host);
    return { calls: calls, download: args => source.download(Object.assign({ itemId: '1' }, args), host),
        resolve: context => source.resolve(Object.assign({ itemId: '1', positionTicks: '0' }, context), host) };
}

function transcodes(result, kbps, message) {
    check(result.playMethod === 'Transcode' && parameter(result.url, 'maxVideoBitrate') === String(kbps), message);
}

// An answer the test gives when it is ready, and a promise for when it was asked for.
function held() {
    const result = {};
    result.asked = new Promise(resolve => { result.ask = resolve; });
    result.answer = new Promise((resolve, reject) => { result.give = resolve; result.fail = reject; });
    return result;
}
function ok(box) { return { status: 200, body: JSON.stringify({ MediaContainer: box }) }; }
function turns(count) { return count ? Promise.resolve().then(() => turns(count - 1)) : Promise.resolve(); }

// Starts `action` on the direct address and holds its decision there, lets another
// read lose that address and move the account to the relay, then answers the decision.
function movedDuringDecision(action, kbps) {
    const decision = held();
    let lost = false;
    const moved = fixture(direct, 'movie', 20000, { local: true, answer: url => {
        if (!url.startsWith(direct)) return null;
        if (url.includes('/decision')) { decision.ask(); return decision.answer; }
        return lost ? Promise.reject(new Error('network_error')) : null;
    } });
    const pending = action(moved);
    return decision.asked.then(() => { lost = true; return moved.resolve({}); }).then(other => {
        check(other.url.startsWith(relayed), 'the other read moved the account to the relay');
        decision.give(ok({ generalDecisionCode: 1001, Metadata: [{ Media: [{ bitrate: kbps, Part: [{ decision: 'transcode',
            Stream: [{ streamType: 1, codec: 'h264', index: 0, height: 1080, decision: 'transcode' }] }] }] }] }));
        return pending;
    });
}

// The same move, landing `count` promise turns into a download instead.
function movedDuringDownload(mode, count) {
    let lost = false;
    const moved = fixture(direct, 'movie', 20000, { answer: url => {
        if (url === relayed + '/') return turns(count).then(() => ok({ machineIdentifier: 'machine' }));
        if (url === direct + '/' && !lost) return turns(30).then(() => ok({ machineIdentifier: 'machine' }));
        return lost && url.startsWith(direct) && !url.includes('/decision') ? Promise.reject(new Error('network_error')) : null;
    } });
    const pending = moved.download({ mode: mode, maxBitrate: 4000000 });
    lost = true;
    const other = moved.resolve({});
    return pending.then(result => result.url, error => {
        check(error.message === 'download_unavailable', 'unexpected download failure ' + error.message);
        return '';
    }).then(url => other.then(() => {
        check(!url.startsWith(relayed), mode + ' download given a relay address, move after ' + count);
        check(!moved.calls.some(call => call.startsWith(relayed) && call.includes('/decision') && call.includes('download=1')),
            'a download asked the relay for a transcode, move after ' + count);
        return url !== '';
    }));
}
function movedAtAnyTime(mode) {
    const all = [];
    for (let count = 0; count < 60; ++count) all.push(movedDuringDownload(mode, count));
    return Promise.all(all).then(started => check(started.includes(true) && started.includes(false),
        'the moves cover both sides of the address check'));
}

function overlappingProbes() {
    const probe = held();
    let probes = 0;
    const both = fixture(relayed, 'movie', 20000, { directAnswers: true, answer: url => {
        if (url !== direct + '/' || ++probes > 1) return null;
        probe.ask();
        return probe.answer;
    } });
    const first = both.download({ mode: 'original' });
    return probe.asked.then(() => both.download({ mode: 'original' })).then(second => {
        check(second.url.startsWith(direct), 'the second download found the direct address');
        probe.fail(new Error('network_error'));
        return first;
    }).then(result => check(result.url.startsWith(direct), 'the first download uses what the second one found'));
}

function directProbeFails(failure) {
    return fixture(relayed, 'movie', 20000, { answer: url => url.startsWith(direct) ? failure() : null })
        .download({ mode: 'original' });
}

function relayTracks() {
    const part = { id: 3, key: '/library/parts/3/file.mkv', Stream: [
        { id: 20, streamType: 1, index: 0, codec: 'h264' }, { id: 21, streamType: 2, index: 4 },
        { id: 22, streamType: 3, index: 7 }, { id: 23, streamType: 3, key: '/library/streams/23.srt' }] };
    const choice = held();
    let moved = false;
    const f = fixture(relayed, 'movie', 20000, { directAnswers: true, answer: url => {
        if (!url.startsWith(relayed)) return;
        if (url.includes('/library/metadata/1')) return moved ? Promise.reject(new Error('network_error'))
            : Promise.resolve(ok({ Metadata: [{ ratingKey: '1', type: 'movie', Media: [{ id: 2, bitrate: 20000, Part: [part] }] }] }));
        if (url.includes('/library/parts/3?')) {
            choice.ask();
            return choice.answer;
        }
        if (url.includes('/decision')) return Promise.resolve(ok({ Metadata: [{ Media: [{ bitrate: 1700, Part: [{
            decision: 'transcode', Stream: [{ streamType: 1, codec: 'h264', decision: 'transcode' },
                { streamType: 2, id: 21 }, { streamType: 3, id: 22, decision: 'burn' }] }] }] }] }));
    } });
    const pending = f.resolve({ audioStreamIndex: 4, subtitleStreamIndex: 7 });
    return choice.asked.then(() => {
        moved = true;
        return f.resolve({});
    }).then(other => {
        check(other.url.startsWith(direct), 'a concurrent read moved to the direct connection');
        choice.give(ok({}));
        return pending;
    }).then(result => {
        const put = f.calls.find(url => url.includes('/library/parts/3?'));
        check(parameter(put, 'audioStreamID') === '21' && parameter(put, 'subtitleStreamID') === '22',
            'the relay receives the original part selections');
        transcodes(result, 1700, 'a track change keeps the relay target');
        check(result.url.startsWith(relayed) && result.audioStreamIndex === 4 && result.subtitleStreamIndex === 7
            && result.streams.some(track => track.url === relayed + '/library/streams/23.srt')
            && String(result.conversionReasons) === 'bitrateLimit', 'decision, delivered tracks, sidecar and reason stay with the relay');
    });
}

export function run() {
    return relayTracks().then(() => fixture(relayed, 'movie', 20000).resolve({})).then(result => {
        transcodes(result, 1700, 'an unlimited 20 Mbps film is transcoded to what the relay carries');
        check(parameter(result.url, 'location') === 'wan', 'a relay is still a remote location');
        return fixture(relayed, 'movie', 20000).resolve({ preferredMaxBitrate: 8000000, unlimitedLocalNetwork: true });
    }).then(result => {
        transcodes(result, 1700, 'a higher saved quality does not lift the relay limit');
        return fixture(direct, 'movie', 20000).resolve({});
    }).then(result => {
        check(result.playMethod === 'DirectPlay', 'the same film plays directly on a direct remote connection');
        return fixture(relayed, 'movie', 1900).resolve({});
    }).then(result => {
        transcodes(result, 1700, 'a film that would fill the whole relay is not sent as it is');
        return fixture(relayed, 'movie', 1500).resolve({});
    }).then(result => {
        check(result.playMethod === 'DirectPlay', 'a film well under the limit plays directly');
        return fixture(relayed, 'movie', 20000).resolve({ maxBitrate: 4000000 });
    }).then(result => {
        transcodes(result, 4000, 'the quality picked for this play wins');
        return fixture(relayed, 'movie', 20000).resolve({ measuredBitrate: 900000 });
    }).then(result => {
        transcodes(result, 900, 'a slower measured connection wins');
        return fixture(relayed, 'movie', 20000, { outputKbps: 1900 }).resolve({});
    }).then(result => {
        transcodes(result, 1700, 'output slightly over the request still fits the relay');
        return fails(() => fixture(relayed, 'movie', 20000, { outputKbps: 2100 }).resolve({}), 'quality_unavailable');
    }).then(() => fails(() => fixture(relayed, 'movie', 20000, { outputKbps: 1000 }).resolve({ measuredBitrate: 900000 }),
        'quality_unavailable')).then(() => fails(() => fixture(relayed, 'movie', 20000, { outputKbps: 1900 })
        .resolve({ measuredBitrate: 1700000 }), 'quality_unavailable')).then(() => fails(() => fixture(relayed, 'movie', 20000,
        { outputKbps: 1900 }).resolve({ preferredMaxBitrate: 1800000 }), 'quality_unavailable')).then(() => fixture(relayed, 'movie',
        20000, { outputKbps: 1750 }).resolve({ preferredMaxBitrate: 1800000 })).then(result => {
        transcodes(result, 1700, 'output over the request but within a saved limit is played');
        return fixture(relayed, 'track', 320).resolve({});
    }).then(result => {
        check(result.playMethod === 'DirectPlay', '320 kbps music plays directly');
        return fails(() => fixture(relayed, 'movie', 20000).download({ mode: 'original' }), 'download_unavailable');
    }).then(() => {
        const converted = fixture(relayed, 'movie', 20000);
        return fails(() => converted.download({ mode: 'transcoded', maxBitrate: 1000000 }), 'download_unavailable')
            .then(() => check(!converted.calls.some(url => url.includes('/decision')), 'a refused download starts no transcode'));
    }).then(() => fixture(relayed, 'movie', 20000, { directAnswers: true }).download({ mode: 'original' })).then(result => {
        check(result.url.startsWith(direct + '/library/parts/3/'), 'a download leaves the relay when a direct address answers again');
        return fixture(direct, 'movie', 20000).download({ mode: 'original' });
    }).then(result => {
        check(result.url.startsWith(direct), 'a direct remote connection downloads as before');
        return movedDuringDecision(source => source.download({ mode: 'transcoded', maxBitrate: 4000000 }), 4000);
    }).then(result => {
        check(result.url.startsWith(direct + '/video/') && result.url.includes('start.mkv'),
            'a converted download stays at the address that accepted it');
        return movedDuringDecision(source => source.resolve({ preferredMaxBitrate: 8000000 }), 8000);
    }).then(result => {
        check(result.url.startsWith(direct) && parameter(result.url, 'location') === 'lan', 'playback stays at the address it was planned for');
        transcodes(result, 8000, 'a local plan keeps its own quality');
        return movedAtAnyTime('original');
    }).then(() => movedAtAnyTime('transcoded')).then(overlappingProbes)
        .then(() => fails(() => directProbeFails(() => Promise.resolve({ status: 401, body: '' })), 'download_unavailable'))
        .then(() => fails(() => directProbeFails(() => Promise.reject(new Error('operation_cancelled'))), 'operation_cancelled'))
        .then(() => fails(() => fixture(relayed, 'movie', 20000, { answer: url => url.startsWith(relayed)
            ? Promise.resolve({ status: 401, body: '' }) : null }).download({ mode: 'original' }), 'http_401'));
}
