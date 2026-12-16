// SPDX-License-Identifier: MPL-2.0
// Request sharing and recovery: one genre list per library.
import { createSource } from '../logic/provider.mjs';

const server = 'https://primary.test:32400';
function check(value, message) { if (!value) throw new Error('reliability: ' + message); }
const box = value => ({ status: 200, body: JSON.stringify({ MediaContainer: value }) });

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

export function run() {
    return oneGenreRequest();
}
