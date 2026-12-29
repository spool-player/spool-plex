// SPDX-License-Identifier: MPL-2.0
import { createSource, connections } from '../logic/provider.mjs';
import { maxBitrate, maxHeight, playbackPlan } from '../logic/profile.mjs';
import { item, milliseconds, page, ticks } from '../logic/items.mjs';

function check(value, message) {
    if (!value)
        throw new Error('regression: ' + message);
}
function fails(operation, expected) {
    return Promise.resolve().then(operation).then(() => { throw new Error('expected ' + expected); }, error => {
        check(error.message === expected, 'expected ' + expected + ', got ' + error.message);
    });
}
function response(box, status) {
    return Promise.resolve({ status: status || 200, body: JSON.stringify({ MediaContainer: box }) });
}
function parameter(url, name) {
    const match = new RegExp('[?&]' + name + '=([^&]*)').exec(url);
    return match ? decodeURIComponent(match[1]) : '';
}
const origin = 'https://server.plex.direct:32400';
const media = { id: 2, bitrate: 40000, container: 'mkv', Part: [{ id: 3, key: '/library/parts/3/1/file.mkv',
    size: 8388608, Stream: [{ streamType: 1, codec: 'hevc', index: 0, width: 3840, height: 2160 }] }] };
const movie = { ratingKey: '1', type: 'movie', title: 'Film', duration: 7200000, Media: [media] };
function fixture(handler, capabilities, metadata = movie) {
    const host = { device: { id: 'device' }, capabilities: capabilities, emit: () => {}, delay: () => new Promise(() => {}),
        http: (url, options) => {
            const path = url.slice(url.indexOf('/', 8)).split('?')[0];
            if (path === '/library/metadata/1')
                return response({ Metadata: [metadata] });
            return handler(path, url, options);
        } };
    const source = createSource({ server: origin, token: 'secret', serverId: 'machine',
        connections: [{ uri: origin, local: true }] }, host);
    return { source: source, host: host };
}
function decision(bitrate, height, copied) {
    return response({ generalDecisionCode: 1001, Metadata: [{ Media: [{ bitrate: bitrate, Part: [{
        decision: copied ? 'copy' : 'transcode', Stream: [{ streamType: 1, codec: copied ? 'hevc' : 'h264', index: 0,
            height: height, decision: copied ? 'copy' : 'transcode' }] }] }] }] });
}

export function run() {
    check(maxBitrate({ maxBitrate: 3000000, preferredMaxBitrate: 4000000, measuredBitrate: 5000000,
        unlimitedLocalNetwork: true }, true) === 3000000, 'explicit quality wins on an unlimited LAN');
    check(maxBitrate({ preferredMaxBitrate: 4000000, measuredBitrate: 5000000 }, false) === 4000000,
        'standing quality wins over measurement');
    check(maxBitrate({ measuredBitrate: 5000000 }, false) === 5000000, 'automatic quality uses measured ceiling');
    check(maxBitrate({ preferredMaxBitrate: 4000000, unlimitedLocalNetwork: true }, true) === 1000000000,
        'unlimited LAN bypasses only the standing and automatic ceilings');
    check(maxBitrate({ unlimitedLocalNetwork: true, measuredBitrate: 5000000 }, false) === 5000000,
        'a remote connection cannot claim unlimited LAN quality');
    check(maxHeight({ maxHeight: 720, preferredMaxHeight: 2160 }) === 720, 'explicit height overrides settings');
    check(!playbackPlan(media, { measuredBitrate: 5000000 }, false).direct,
        'measured bandwidth below source bitrate cannot direct play');
    check(!playbackPlan({ Part: media.Part }, { maxBitrate: 5000000 }, false).direct,
        'unknown source bitrate does not bypass quality');
    check(!playbackPlan({ bitrate: 4000, videoCodec: 'h264', Part: [{ Stream: [] }] },
        { maxHeight: 720 }, false).direct, 'unknown height does not bypass a resolution cap');
    check(playbackPlan(media, { unlimitedLocalNetwork: true }, true).direct,
        'an unrestricted local original need not transcode');
    check(page({ MediaContainer: { totalSize: 10, Metadata: [] } }, 0, 10).exhausted,
        'an empty stale Plex page cannot generate an infinite paging loop');
    const peers = Array.from({ length: 12 }, (_, i) => ({ uri: 'https://peer' + i + '.example' }));
    check(connections(peers).every((peer, i) => peer.uri === peers[i].uri), 'keep equally ranked connections in server order');
    check(connections([{ uri: origin + '/', local: true, address: '::1', port: 32400 },
        { uri: origin, local: true }]).map(c => c.uri).join('|') === origin + '|http://[::1]:32400',
        'IPv6 HTTP fallback is valid and normalized addresses are deduplicated');

    const capped = fixture((path, url) => {
        if (path.endsWith('/decision')) {
            check(parameter(url, 'directStream') === '0', 'copying must not bypass a quality cap');
            check(parameter(url, 'maxVideoBitrate') === '5000', 'bitrate is rounded down to Plex kilobits');
            check(parameter(url, 'videoResolution') === '1280x720', 'explicit height reaches Plex');
            return decision(4500, 720, false);
        }
        throw new Error('unexpected request');
    });
    return capped.source.resolve({ itemId: '1', maxBitrate: 5000999, maxHeight: 720,
        preferredMaxHeight: 2160, unlimitedLocalNetwork: true }, capped.host).then(result => {
        check(result.playMethod === 'Transcode' && result.streams[0].codec === 'h264'
            && result.streams[0].height === 720, 'server output replaces original stream metadata');
        return fails(() => capped.source.resolve({ itemId: '1', forceTranscode: true,
            restrictVideoCodecs: true, videoCodecs: ['av1'] }, capped.host), 'unsupported_transcode_codec');
    }).then(() => {
        const excessive = fixture(() => decision(9000, 1080, false));
        return fails(() => excessive.source.resolve({ itemId: '1', maxBitrate: 5000000 }, excessive.host),
            'quality_unavailable');
    }).then(() => {
        const oversized = fixture(() => decision(4500, 1080, false));
        return fails(() => oversized.source.resolve({ itemId: '1', maxHeight: 720 }, oversized.host),
            'quality_unavailable');
    }).then(() => {
        const denied = fixture(() => response({ generalDecisionCode: 2001, transcodeDecisionText: 'Disabled' }));
        return fails(() => denied.source.resolve({ itemId: '1', forceTranscode: true }, denied.host),
            'transcode_unavailable');
    }).then(() => {
        const stopped = [];
        const remux = fixture((path, url) => {
            if (path.endsWith('/decision'))
                return decision(39000, 2160, true);
            if (path === '/:/timeline') {
                check(parameter(url, 'duration') === '7200000', 'timeline includes duration for watched thresholds');
                return response({}, 503);
            }
            if (path.endsWith('/stop')) {
                stopped.push(parameter(url, 'session'));
                return response({});
            }
            throw new Error('unexpected request');
        });
        return remux.source.resolve({ itemId: '1', preferRemux: true }, remux.host).then(result => {
            check(result.playMethod === 'DirectStream', 'a copied video is reported as remux, not transcode');
            check(result.source.bitrate === 40000000 && result.source.sizeBytes === 8388608 && result.delivery.bitrate === 39000000
                && result.delivery.sizeBytes === undefined && result.delivery.runtimeTicks === undefined,
                'remux delivery does not inherit the original file size or movie duration');
            return fails(() => remux.source.report({ event: 'stop', itemId: '1', playSessionId: result.playSessionId,
                playMethod: result.playMethod, positionTicks: '50000000' }, remux.host), 'http_503').then(() => {
                check(stopped.length === 1 && stopped[0] === result.playSessionId,
                    'the remux session is released even when its final timeline fails');
            });
        });
    }).then(authenticate).then(browse).then(probe).then(probeSourceFailures).then(baselineRepairs)
        .then(clearedProgress).then(episodeSimilar).then(resolveMetadata);
}

function resolveMetadata() {
    const cases = [
        ['edition duration wins for source only', '9007199254740993', 120000, 110000,
            '9007199254740993', '1200000000', '1100000000'],
        ['edition duration is not file duration', 4096, 120000, undefined, 4096, '1200000000', undefined],
        ['part duration fills missing edition duration', 4096, undefined, 110000, 4096, '1100000000', '1100000000'],
        ['movie duration never fills missing file analysis', undefined, undefined, undefined, undefined, undefined, undefined],
        ['safe numeric size and maximum tick duration', 9007199254740991, '922337203685477', 922337203685477,
            9007199254740991, '9223372036854770000', '9223372036854770000'],
        ['maximum int64 size and overflowing tick duration', '9223372036854775807', 922337203685478, '922337203685478',
            '9223372036854775807', undefined, undefined],
        ['unsafe numeric quantities stay unknown', 9007199254740992, 9007199254740992, 9007199254740992,
            undefined, undefined, undefined],
        ['invalid edition duration falls back to valid part', 4096, -1, 110000, 4096, '1100000000', '1100000000']
    ];
    for (const invalid of [true, null, 0, -1, 1.5, '-1', '+1', '1.5', '1e3', ' 1', '', '9223372036854775808'])
        cases.push(['invalid quantity ' + JSON.stringify(invalid), invalid, invalid, invalid, undefined, undefined, undefined]);
    return cases.reduce((pending, [name, size, duration, partDuration, expectedSize, sourceRuntime, deliveryRuntime]) =>
        pending.then(() => {
            const selected = Object.assign({}, media, { duration: duration,
                Part: [Object.assign({}, media.Part[0], { size: size, duration: partDuration })] });
            const pms = fixture(() => { throw new Error('direct files need no transcode decision'); }, undefined,
                Object.assign({}, movie, { Media: [selected] }));
            return pms.source.resolve({ itemId: '1' }, pms.host).then(result => {
                check(result.playMethod === 'DirectPlay' && String(result.source.sizeBytes) === String(expectedSize)
                    && result.source.runtimeTicks === sourceRuntime && String(result.delivery.sizeBytes) === String(expectedSize)
                    && result.delivery.runtimeTicks === deliveryRuntime, name);
            });
        }), Promise.resolve()).then(() => {
        const multipart = Object.assign({}, media, { duration: 180000, Part: [
            Object.assign({}, media.Part[0], { duration: 120000 }),
            { id: 5, key: '/library/parts/5/file.mkv', size: 4096, duration: 60000 }] });
        const single = Object.assign({}, media, { id: 4,
            Part: [Object.assign({}, media.Part[0], { size: 8192, duration: 120000 })] });
        const pms = fixture(() => decision(8000, 720, false), undefined,
            Object.assign({}, movie, { Media: [multipart, single] }));
        return pms.source.resolve({ itemId: '1', variantId: '4' }, pms.host).then(result => {
            check(result.variantId === '4' && result.delivery.sizeBytes === 8192 && result.delivery.runtimeTicks === '1200000000',
                'an unselected multipart edition cannot contaminate the selected file metadata');
            return pms.source.resolve({ itemId: '1' }, pms.host);
        }).then(result => {
            check(result.variantId === '4', 'prefer a complete edition');
            check(item({ ratingKey: '1', Media: [multipart, single] }).variants[0].id === '4', 'offer the complete edition first');
            const split = fixture(() => decision(8000, 720, false), undefined,
                Object.assign({}, movie, { Media: [multipart] }));
            return fails(() => split.source.resolve({ itemId: '1', positionTicks: '1500000000' }, split.host),
                'multipart_playback_unsupported').then(() => fails(() =>
                pms.source.resolve({ itemId: '1', variantId: '2', forceTranscode: true }, pms.host),
                'multipart_playback_unsupported'));
        });
    }).then(() => [undefined, 0, -1, 0.0005, 'unknown'].reduce((pending, bitrate) => pending.then(() => {
        const pms = fixture(() => decision(bitrate, 720, false));
        return pms.source.resolve({ itemId: '1', forceTranscode: true }, pms.host).then(result =>
            check(result.playMethod === 'Transcode' && result.source.bitrate === 40000000 && result.delivery === undefined,
                'an absent or invalid negotiated bitrate cannot become an original bitrate or requested ceiling'));
    }), Promise.resolve())).then(() => {
        return [
            [4000, 3840.5, -1, 4000000, 0, 0],
            [4000, 2147483647, 2147483647, 4000000, 2147483647, 2147483647],
            [4000, 2147483648, Number.MAX_VALUE, 4000000, 0, 0],
            [1000000000, 3840, 2160, 1000000000000, 3840, 2160],
            [1000000001, 3840, 2160, 0, 3840, 2160],
            [0.0005, 3840, 2160.5, 0, 3840, 0]
        ].reduce((pending, [bitrate, width, height, expectedBitrate, expectedWidth, expectedHeight]) => pending.then(() => {
            const selected = Object.assign({}, media, { bitrate: bitrate, Part: [Object.assign({}, media.Part[0],
                { Stream: [{ streamType: 1, codec: 'hevc', width: width, height: height }] })] });
            const pms = fixture(() => decision(4000, 720, false), undefined, Object.assign({}, movie, { Media: [selected] }));
            return pms.source.resolve({ itemId: '1', maxBitrate: 1000000000000 }, pms.host).then(result =>
                check(result.source.bitrate === expectedBitrate && result.source.width === expectedWidth
                    && result.source.height === expectedHeight, 'source analysis always satisfies the integer admission contract'));
        }), Promise.resolve());
    }).then(() => {
        const pms = fixture(() => { throw new Error('music resolve does not negotiate output analysis'); }, undefined,
            Object.assign({}, movie, { type: 'track' }));
        return pms.source.resolve({ itemId: '1', forceTranscode: true }, pms.host).then(result =>
            check(result.playMethod === 'Transcode' && result.source.sizeBytes === 8388608 && result.delivery === undefined,
                'music transcoding cannot advertise its original bytes or unconfirmed requested audio bitrate'));
    });
}

function episodeSimilar() {
    const paths = [];
    const host = { device: { id: 'device' }, http: url => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/library/metadata/7/similar')
            return response({}, 404);
        if (path === '/library/metadata/7')
            return response({ Metadata: [{ ratingKey: '7', type: 'episode', grandparentRatingKey: 5 }] });
        if (path === '/library/metadata/5/similar')
            return response({ Metadata: [{ ratingKey: '9', type: 'show', title: 'Another show' }] });
        throw new Error('unexpected request');
    } };
    const source = createSource({ server: origin, token: 'secret', serverId: 'machine' }, host);
    return source.similar({ itemId: '7' }, host).then(result => {
        check(result.items.length === 1 && result.items[0].id === '9' && paths.slice(-1)[0] === '/library/metadata/5/similar',
            'an episode without its own similar titles borrows its show\'s');
    });
}

// Plex ignores a stopped timeline at zero, so clearing a position must reset
// it another way without changing whether the item counts as watched.
function clearedProgress() {
    const run = (viewCount, positionTicks) => {
        const paths = [];
        const host = { device: { id: 'device' }, http: url => {
            const path = new URL(url).pathname;
            paths.push(path);
            return response(path === '/library/metadata/1' ? { Metadata: [Object.assign({}, movie,
                { viewCount: viewCount, viewOffset: 600000 })] } : {});
        } };
        const source = createSource({ server: origin, token: 'secret', serverId: 'machine' }, host);
        return source.progress({ itemId: '1', positionTicks: positionTicks }, host).then(() => paths);
    };
    return run(0, '0').then(paths => {
        check(paths.join() === '/library/metadata/1,/:/unscrobble', 'clearing an unwatched item unscrobbles it');
        return run(2, '0');
    }).then(paths => {
        check(paths.join() === '/library/metadata/1,/:/scrobble', 'clearing a watched item keeps it watched');
        return run(0, '6000000000');
    }).then(paths => check(paths.join() === '/:/progress', 'a real position is still a stopped progress write'));
}

function authenticate() {
    const other = 'https://other.plex.direct:32400';
    let saved;
    const host = { device: { id: 'device' }, delay: () => new Promise(() => {}),
        emit: (event, value) => { if (event === 'configuration') saved = value; },
        http: url => {
            const json = value => Promise.resolve({ status: 200, body: JSON.stringify(value) });
            if (url.indexOf('/api/v2/pins/') >= 0) return json({ authToken: 'linked' });
            if (url.indexOf('/api/v2/user') >= 0) return json({ id: 'u', title: 'User' });
            if (url.indexOf('/api/v2/resources') >= 0) return json([
                { provides: 'server', clientIdentifier: 'machine', accessToken: 'secret',
                    connections: [{ uri: other }, { uri: origin }] }]);
            return response({ machineIdentifier: url.startsWith(other) ? 'wrong-server' : 'machine' });
        } };
    const source = createSource({}, host);
    return source.pinPoll({ id: '7' }, host).then(() => source.connect({ serverId: 'machine' }, host)).then(() => {
        check(saved.server === origin, 'a different Plex server at an old IP is rejected');
        return source.connect({ address: 'plex.example.com/', serverId: 'machine' }, host);
    }).then(() => {
        check(saved.server === 'https://plex.example.com' && saved.connections.length === 3,
            'a typed custom address is tried first as HTTPS and kept beside all advertised ones');
        return source.connect({ address: other, serverId: 'machine' }, host);
    }).then(() => {
        check(saved.server === origin, 'a typed address answering as another server is refused');
        return fails(() => source.connect({ serverId: 'machine' },
            { http: () => response({}, 401), delay: host.delay }), 'http_401');
    });
}

function browse() {
    const libraries = { '1': ['a', 'b', 'c'], '2': ['d', 'e'] };
    const pms = fixture((path, url) => {
        if (path === '/library/sections')
            return response({ Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'movie' }] });
        const key = /\/sections\/(\d+)\/all/.exec(path)[1];
        const first = Number(parameter(url, 'X-Plex-Container-Start'));
        const limit = Number(parameter(url, 'X-Plex-Container-Size'));
        return response({ totalSize: libraries[key].length, Metadata: libraries[key].slice(first, first + limit)
            .map(id => ({ ratingKey: id, type: 'movie', title: id })) });
    });
    const rows = [];
    function next(cursor) {
        return pms.source.browse({ collectionType: 'movies', limit: 2, cursor: cursor }, pms.host).then(result => {
            rows.push(...result.items.map(i => i.id));
            return result.exhausted ? null : next(result.cursor);
        });
    }
    return next(null).then(() => check(rows.join(',') === 'a,b,c,d,e', 'paging across libraries loses no matches'));
}

function probe() {
    let endpoint;
    const pms = fixture(path => {
        if (path === '/library/sections')
            return response({ Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'artist' }] });
        if (path === '/library/sections/1/all')
            return response({ Metadata: [{ Media: [{ Part: [{ key: '/library/parts/tiny/file', size: 4096 },
                { key: '/library/parts/offline/file', size: 8388608, accessible: false }] }] }] });
        if (path === '/library/sections/2/all')
            return response({ Metadata: [movie] });
        throw new Error('a speed test must not create a playback session');
    }, { 'speedTest': true });
    pms.host.speedTest = value => {
        endpoint = value;
        return Promise.resolve({ bitrate: 18000000, parallelRequests: 2 });
    };
    return pms.source.speedTest({}, pms.host).then(() => {
        check(endpoint.range === true && endpoint.url === origin + media.Part[0].key + '?download=1'
            && endpoint.headers['X-Plex-Token'] === 'secret', 'probe skips tiny/offline files and ranges real media natively');
        const empty = fixture(() => response({ Directory: [{ key: '3', type: 'photo' }] }), { 'speedTest': true });
        return fails(() => empty.source.speedTest({}, empty.host), 'speed_test_unavailable');
    });
}

function probeSourceFailures() {
    const parts = ['first', 'first', 'second', 'third', 'fourth'].map(id =>
        ({ key: '/library/parts/' + id + '/file', size: 8388608 }));
    const setup = () => fixture(path => {
        if (path === '/library/sections')
            return response({ Directory: [{ key: '1', type: 'movie' }] });
        if (path === '/library/sections/1/all')
            return response({ Metadata: [{ Media: [{ Part: parts }] }] });
        throw new Error('unexpected probe metadata');
    }, { 'speedTest': true });
    const usable = setup();
    const calls = [];
    usable.host.speedTest = options => {
        calls.push(options.url);
        check(!options.headers.Accept, 'binary downloads must not request JSON');
        return calls.length === 1 ? Promise.reject(new Error('http_500'))
            : Promise.resolve({ bitrate: 18000000, parallelRequests: 2 });
    };
    return usable.source.speedTest({}, usable.host).then(result => {
        check(result.bitrate === 18000000 && calls.length === 2
            && calls[0].indexOf('/first/') >= 0 && calls[1].indexOf('/second/') >= 0,
            'one unreadable part cannot prevent a distinct eligible source from measuring');
        const exhausted = setup();
        let attempts = 0;
        exhausted.host.speedTest = () => { ++attempts; return Promise.reject(new Error('http_500')); };
        return fails(() => exhausted.source.speedTest({}, exhausted.host), 'http_500').then(() =>
            check(attempts === 3, 'source selection never probes more than three distinct parts'));
    }).then(() => ['action_cancelled', 'http_401', 'network_error'].reduce((pending, code) =>
        pending.then(() => {
            const fatal = setup();
            let attempts = 0;
            fatal.host.speedTest = () => { ++attempts; return Promise.reject(new Error(code)); };
            return fails(() => fatal.source.speedTest({}, fatal.host), code).then(() =>
                check(attempts === 1, 'account, transport and cancellation failures do not start another probe'));
        }), Promise.resolve()));
}

function baselineRepairs() {
    const entries = [0, 'opaque/second:entry'].map(entry =>
        item({ ratingKey: '1', type: 'movie', playlistItemID: entry }));
    check(entries[0].id === entries[1].id && entries[0].entryId === '0'
        && entries[1].entryId === 'opaque/second:entry', 'duplicate media keeps distinct playlist occurrence identities');
    check(item({ ratingKey: '1', type: 'movie' }).entryId === undefined, 'ordinary media has no invented entry identity');
    check(milliseconds('9007199254749999') === 900719925474,
        'decimal division floors a value that Number would round across a millisecond boundary');
    check(milliseconds('9223372036854775807') === 922337203685477,
        'int64 upper boundary has a safe integer millisecond quotient');
    check(milliseconds('9999') === 0 && milliseconds('10000') === 1, 'sub-millisecond remainder is floored');
    check(ticks(9007199254741) === '90071992547410000', 'incoming milliseconds become exact decimal ticks too');
    check(ticks(922337203685477) === '9223372036854770000'
        && ticks(922337203685478) === undefined && ticks(Infinity) === undefined,
        'optional durations never exceed the native signed64 tick boundary');
    const calls = [];
    const host = { device: { id: 'device' }, http: (url, options) => {
        calls.push({ url: url, options: options });
        if (url.indexOf('/library/metadata/1?') >= 0)
            return response({ Metadata: [movie] });
        if (url.indexOf('/decision?') >= 0)
            return decision(4000, 720, false);
        return response({});
    } };
    const source = createSource({ server: origin, token: 'secret', serverId: 'machine' }, host);
    const decimal = '9007199254749999';
    return source.resolve({ itemId: '1', forceTranscode: true, positionTicks: decimal }, host).then(result => {
        check(parameter(result.url, 'offset') === '900719925.474'
            && result.timelineOriginTicks === '9007199254740000', 'resolve retains millisecond server offset and exact source origin');
        return ['start', 'progress', 'stop'].reduce((pending, event) => pending.then(() =>
            source.report({ event: event, itemId: '1', positionTicks: decimal }, host).then(() => {
                check(parameter(calls[calls.length - 1].url, 'time') === '900719925474',
                    event + ' reports the floored decimal position, never the rounded Number');
            })), Promise.resolve());
    }).then(() => source.progress({ itemId: '1', positionTicks: '9223372036854775807' }, host)).then(() => {
        check(parameter(calls[calls.length - 1].url, 'time') === '922337203685477',
            'resume writes preserve the largest signed64 tick position');
        const count = calls.length;
        return ['-1', '', '1.5', '1e3', ' 1', '+1', '01', '9223372036854775808', null, 9007199254740992]
            .reduce((pending, invalid) => pending.then(() =>
                fails(() => source.resolve({ itemId: '1', positionTicks: invalid }, host), 'invalid_position')
                    .then(() => fails(() => source.report({ event: 'start', itemId: '1', positionTicks: invalid }, host),
                        'invalid_position'))
                    .then(() => fails(() => source.progress({ itemId: '1', positionTicks: invalid }, host),
                        'invalid_position'))), Promise.resolve()).then(() =>
                check(calls.length === count, 'invalid positions fail before any metadata or playback HTTP'));
    });
}
