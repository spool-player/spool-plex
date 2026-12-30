// SPDX-License-Identifier: MPL-2.0
// What Plex Media Server 1.43.5 answers for playlists and songs, seen on a real one.
import { createSource } from '../logic/provider.mjs';

const server = 'http://10.0.0.8:32400';
let step = '';
function check(value, message) {
    if (!value)
        throw new Error('music: ' + step + ': ' + message);
}
function parameter(call, name) {
    const match = new RegExp('[?&]' + name + '=([^&]*)').exec(call.url);
    return match ? decodeURIComponent(match[1]) : undefined;
}

// Answers by path; a path it does not know is a 404, as on the server.
function plex(routes) {
    const calls = [];
    const host = { device: { id: 'device', name: 'Test', app: 'Spool' }, delay: () => new Promise(() => {}), emit: () => {},
        log: () => {}, isLogEnabled: () => false, http: url => {
            const path = url.slice(server.length).split('?')[0];
            calls.push({ url: url, path: path });
            const answer = routes[path];
            const box = typeof answer === 'function' ? answer(calls[calls.length - 1]) : answer;
            return Promise.resolve({ status: box ? 200 : 404, body: JSON.stringify({ MediaContainer: box || {} }) });
        } };
    const source = createSource({ server: server, token: 'token', serverId: 'machine' }, host);
    return { source: source, host: host, calls: calls };
}

function playlist() {
    step = 'playlist';
    const pms = plex({ '/playlists/7/items': { totalSize: 2, Metadata: [
        { ratingKey: 'z', type: 'track', title: 'Zinc', playlistItemID: 1 },
        { ratingKey: 'a', type: 'track', title: 'Amber', playlistItemID: 2 }] } });
    return pms.source.browse({ parentId: '7', parentType: 'Playlist', limit: 10 }, pms.host).then(page =>
        check(page.items.map(row => row.id).join() === 'z,a' && page.exhausted, 'opens in its own order'));
}

// PMS names no bit rate for a FLAC file, only the file's size and length.
function song(size, bitrate) {
    const track = { ratingKey: '1', type: 'track', title: 'Zinc', duration: 240000, Media: [{ id: 2, duration: 240000,
        bitrate: bitrate, audioCodec: 'flac', container: 'flac', Part: [{ id: 3, key: '/library/parts/3/1/file.flac',
            duration: 240000, size: size, container: 'flac', Stream: [{ id: 4, streamType: 2, index: 0, codec: 'flac' }] }] }] };
    const pms = plex({ '/library/metadata/1': { Metadata: [track] } });
    return pms.source.resolve({ itemId: '1', itemType: 'Audio', positionTicks: '0', preferredMaxBitrate: 5000000,
        preferredMaxHeight: 1080 }, pms.host);
}

function unnamedBitrate() {
    step = 'song without a bit rate';
    return song(30000000).then(result => {
        check(result.playMethod === 'DirectPlay', 'a file of 1 Mbps plays as it is');
        check(result.source.bitrate === 1000000, 'its bit rate is that of the file');
        return song(300000000);
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.conversionReasons.join() === 'bitrateLimit',
            'one of 10 Mbps is over the limit');
        return song(undefined);
    }).then(result => check(result.playMethod === 'Transcode', 'nothing known is still no proof that it fits'));
}

// Without a profile for music PMS answers 400: "No conversion profile found for protocol hls".
function conversionProfile() {
    step = 'converted song';
    return song(300000000).then(result => {
        const call = { url: result.url };
        check(result.url.includes('/music/:/transcode/universal/start.m3u8'), 'comes over HLS');
        check(/^add-transcode-target\(type=musicProfile&context=streaming&protocol=hls&container=mpegts&audioCodec=aac\)$/
            .test(parameter(call, 'X-Plex-Client-Profile-Extra')), 'the request names what a song may become');
        check(parameter(call, 'musicBitrate') === '320', 'and how large');
    });
}

// PMS may count a play itself when its timeline reaches the end; Spool then marks the title as well.
function countedOnce() {
    let views = 3, ownCount = true;
    const film = () => ({ ratingKey: '1', type: 'movie', title: 'Film', duration: 6000, viewCount: views, Media: [{ id: 2,
        duration: 6000, bitrate: 500, container: 'mkv', Part: [{ id: 3, key: '/library/parts/3/1/file.mkv', size: 375000 }] }] });
    const pms = plex({ '/library/metadata/1': () => ({ Metadata: [film()] }), '/:/scrobble': () => ({ size: ++views }),
        '/:/unscrobble': () => { views = 0; return { size: 0 }; },
        '/:/timeline': call => {
            if (parameter(call, 'state') === 'stopped' && Number(parameter(call, 'time')) > 5400 && ownCount) ++views;
            return { size: 0 };
        } });
    const play = ticks => pms.source.resolve({ itemId: '1', itemType: 'Movie', positionTicks: '0' }, pms.host).then(result => {
        const report = (event, position) => pms.source.report({ event: event, itemId: '1', positionTicks: position,
            playSessionId: result.playSessionId, playMethod: result.playMethod }, pms.host);
        return report('start', '0').then(() => report('stop', ticks));
    });
    const mark = value => pms.source.played({ itemId: '1', value: value }, pms.host);
    step = 'play count';
    return play('60000000').then(() => mark(true)).then(() => {
        check(views === 4, 'a play the server counted is not counted again');
        return mark(true);
    }).then(() => {
        check(views === 5, 'a mark of its own counts');
        ownCount = false;
        return play('60000000').then(() => mark(true));
    }).then(() => {
        check(views === 6, 'a play the server missed is counted');
        return play('30000000').then(() => { views = 9; return mark(true); });
    }).then(() => {
        check(views === 10, 'after a play left in the middle a mark is the viewer\'s');
        return play('60000000').then(() => mark(false));
    }).then(() => check(views === 0, 'unwatched stays unwatched'));
}

export function run() {
    return playlist().then(unnamedBitrate).then(conversionProfile).then(countedOnce);
}
