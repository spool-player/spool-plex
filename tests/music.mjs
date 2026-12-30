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

export function run() {
    return playlist();
}
