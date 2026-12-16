// SPDX-License-Identifier: MPL-2.0
// Plex lists each episode of a multi-episode file (S01E01-E02) as its own
// item. Spool collapses them by `mediaFileId`, an opaque identity of the
// file that must not reveal the server's paths.
import { createSource } from '../logic/provider.mjs';

function check(value, message) { if (!value) throw new Error('multi-episode: ' + message); }

const part = (file, key) => ({ Media: [{ id: 1, Part: [{ id: 2, file: file, key: key }] }] });
const episode = (id, media) => Object.assign({ ratingKey: id, type: 'episode', title: 'Episode ' + id, index: Number(id),
    parentIndex: 1, parentRatingKey: '30', grandparentRatingKey: '31', grandparentTitle: 'Show' }, media);
const shared = '/srv/private/tv/Show - S01E01-E02.mkv';
const rows = [
    episode('1', part(shared, '/library/parts/2/1/file.mkv')),
    episode('2', part(' ' + shared + ' ', '/library/parts/3/1/file.mkv')),
    episode('3', part('/srv/private/tv/Show - S01E03.mkv', '/library/parts/4/1/file.mkv')),
    // A server that withholds paths still names each part.
    episode('4', part(undefined, '/library/parts/5/1/file.mkv')),
    episode('5', part('  ', '/library/parts/5/1/file.mkv')),
    episode('6', {}),
    episode('7', { Media: [{ id: 8, Part: [] }, null] }),
    episode('8', part('/a.mkv'))
];

export function run() {
    const host = {
        device: { id: 'contract-device' }, delay: () => new Promise(() => {}), emit: () => {},
        http: url => Promise.resolve({ status: 200, body: JSON.stringify({ MediaContainer: { totalSize: rows.length,
            size: rows.length, Metadata: url.indexOf('/library/metadata/30/children') > 0 ? rows : [] } }) })
    };
    const source = createSource({ server: 'https://primary.test:32400', token: 'fixture-token', serverId: 'machine' }, host);
    return source.episodes({ seasonId: '30', limit: 20 }, host).then(page => {
        const ids = page.items.map(i => i.mediaFileId);
        check(ids.length === rows.length, 'every episode row is listed');
        check(/^file:[0-9a-f]{32}$/.test(ids[0]) && ids[1] === ids[0],
            'two episodes of one file share one opaque file identity: ' + ids[0] + ' ' + ids[1]);
        check(/^file:[0-9a-f]{32}$/.test(ids[2]) && ids[2] !== ids[0], 'another file has another identity');
        check(/^part:[0-9a-f]{32}$/.test(ids[3]) && ids[4] === ids[3],
            'a part with no file, or a blank one, falls back to its key: ' + ids[3]);
        check(ids[5] === undefined && ids[6] === undefined, 'an item with neither a file nor a part key has none');
        // spool.plex 0.2.4 already shipped these identities and the app stores
        // them with downloads and watched state, so the hash must not change.
        // Values computed with the bundled 0.2.4 logic/items.mjs.
        check(ids[7] === 'file:74f773b9bedc2bfa61c5f59c3d3ed319' && ids[3] === 'part:40444007ea205ee83734ac68aaed0495',
            'identities match the ones 0.2.4 shipped');
    });
}
