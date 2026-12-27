// SPDX-License-Identifier: MPL-2.0
// Request sharing and recovery: one genre list per library, and a
// notification socket that survives a refused open.
import { createSource } from '../logic/provider.mjs';

const server = 'https://primary.test:32400';
function check(value, message) { if (!value) throw new Error('reliability: ' + message); }
const box = value => ({ status: 200, body: JSON.stringify({ MediaContainer: value }) });
// The contract runner has no timers: let queued promise reactions run.
const settle = () => Array.from({ length: 8 }).reduce(chain => chain.then(() => {}), Promise.resolve());

// Genre filters resolve tag ids from one /genre list per library, whether
// browse and browseIndex ask together or several genres are selected.
function oneGenreRequest() {
    const calls = [];
    let failGenre = true;
    const respond = call => {
        calls.push(call);
        if (call.path === '/library/sections/1/genre') {
            if (failGenre) {
                failGenre = false;
                return Promise.reject('network_error');
            }
            return box({ Directory: [{ key: 11, title: 'Drama' }, { key: 12, title: 'Comedy' }, { key: 13, title: 'Western' }] });
        }
        if (call.path === '/library/sections/1/all') return box({ totalSize: 0, size: 0, Metadata: [] });
        if (call.path === '/library/sections/1/firstCharacter') return box({ Directory: [] });
        throw new Error('unexpected route ' + call.path);
    };
    const host = {
        device: { id: 'contract-device' }, delay: () => new Promise(() => {}), emit: () => {},
        http: (url, options) => respond({ url: url, path: url.slice(server.length).split('?')[0], options: options })
    };
    const source = createSource({ server: server, token: 'fixture-token', serverId: 'machine' }, host);
    const genres = () => calls.filter(c => c.path === '/library/sections/1/genre').length;
    const filters = { genres: ['Drama', 'comedy', 'Western'] };
    const args = { parentId: 'section:1', collectionType: 'movies', limit: 5, filters: filters };
    const browseBoth = () => Promise.all([source.browse(args, host), source.browseIndex(args, host)]);
    return browseBoth().then(() => check(false, 'a failed genre list fails the filtered browse'), () => {
        check(genres() === 1, 'concurrent filtered reads share one genre request, got ' + genres());
        return browseBoth().catch(error => check(false, 'a failed genre list is not kept, got ' + error));
    }).then(() => {
        check(genres() === 2, 'a failed genre list is not kept: the next read fetches it again');
        const urls = calls.filter(c => c.path === '/library/sections/1/all').map(c => c.url);
        check(urls[urls.length - 1].indexOf('genre=11%2C12%2C13') > 0, 'every selected genre maps to its tag id');
        return browseBoth();
    }).then(() => {
        check(genres() === 2, 'later reads reuse the library genre list');
        // A cancelled operation must not fail another that shares the list.
        const fresh = createSource({ server: server, token: 'fixture-token', serverId: 'machine' }, host);
        const cancelled = Object.assign({}, host, { http: () => Promise.reject('operation_cancelled') });
        const ignore = fresh.browse(args, cancelled).then(() => check(false, 'the cancelled browse fails'), () => {});
        return Promise.all([ignore, fresh.browseIndex(args, host).catch(error =>
            check(false, 'a concurrent read survives another one being cancelled, got ' + error))]);
    });
}

// Plex's notification socket must be retried after the host refuses to open
// it, as after a drop; signing out cancels the pending retry.
function socketRetry() {
    let attempts = 0;
    const timers = [];
    const sockets = [];
    const host = {
        device: { id: 'contract-device' }, emit: () => {},
        delay: () => new Promise(resolve => timers.push(resolve)),
        http: () => Promise.resolve(box({})),
        socket: () => {
            attempts += 1;
            if (attempts === 1 || attempts === 3)
                throw new Error('socket_denied');
            const socket = { onclose: null, close: () => { if (socket.onclose) socket.onclose(); } };
            sockets.push(socket);
            return socket;
        }
    };
    const fire = () => { timers.splice(0).forEach(resolve => resolve()); return settle(); };
    const source = createSource({ server: server, token: 'fixture-token', serverId: 'machine' }, host);
    check(attempts === 1, 'the account opens its socket at start');
    return fire().then(() => {
        check(attempts === 2 && sockets.length === 1, 'a refused socket is opened again after a delay, got ' + attempts);
        sockets[0].onclose();
        return fire();
    }).then(() => {
        check(attempts === 3, 'a dropped socket is reopened');
        return source.libraries({}, host);
    }).then(() => {
        check(attempts === 3, 'a request does not open a second socket while a retry is pending');
        source.signOut({}, host);
        return fire();
    }).then(() => check(attempts === 3, 'signing out cancels a pending retry, got ' + attempts));
}

function cancelledMenu() {
    let probes = 0;
    const host = { device: {}, capabilities: { itemActions: true }, http: url => {
        if (url === server + '/') ++probes;
        return Promise.resolve(box({ Metadata: [{ ratingKey: '10', type: 'movie' }] }));
    } };
    const source = createSource({ server: server, token: 'fixture', serverId: 'machine' }, host);
    source.itemActions({ itemId: '10' }, { http: () => new Promise(() => {}) });
    const reopened = source.itemActions({ itemId: '10' }, host);
    check(probes === 1, 'a closed menu must not own the shared account policy');
    return reopened.then(result => check(result.actions.length, 'the second menu loads'));
}

export function run() {
    return oneGenreRequest().then(socketRetry).then(cancelledMenu);
}
