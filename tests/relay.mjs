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
        { uri: direct, local: false }, { uri: relayed, local: false, relay: true }] }, host);
    return { calls: calls, download: args => source.download(Object.assign({ itemId: '1' }, args), host),
        resolve: context => source.resolve(Object.assign({ itemId: '1', positionTicks: '0' }, context), host) };
}

function transcodes(result, kbps, message) {
    check(result.playMethod === 'Transcode' && parameter(result.url, 'maxVideoBitrate') === String(kbps), message);
}

export function run() {
    return fixture(relayed, 'movie', 20000).resolve({}).then(result => {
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
        'quality_unavailable')).then(() => fixture(relayed, 'track', 320).resolve({})).then(result => {
        check(result.playMethod === 'DirectPlay', '320 kbps music plays directly');
        return fails(() => fixture(relayed, 'movie', 20000).download({ mode: 'original' }), 'download_unavailable');
    }).then(() => {
        const converted = fixture(relayed, 'movie', 20000);
        return fails(() => converted.download({ mode: 'transcoded', maxBitrate: 1000000 }), 'download_unavailable')
            .then(() => check(!converted.calls.some(url => url.includes('/decision')), 'a refused download starts no transcode'));
    }).then(() => fixture(relayed, 'movie', 20000, { directAnswers: true }).download({ mode: 'original' })).then(result => {
        check(result.url.startsWith(direct + '/library/parts/3/'), 'a download leaves the relay when a direct address answers again');
        return fixture(direct, 'movie', 20000).download({ mode: 'original' });
    }).then(result => check(result.url.startsWith(direct), 'a direct remote connection downloads as before'));
}
