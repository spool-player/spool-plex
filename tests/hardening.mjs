// SPDX-License-Identifier: MPL-2.0
import { connections, createSource, customAddress } from '../logic/provider.mjs';
import { connect } from '../logic/events.mjs';
import { decodeQueue } from '../logic/remote-queue.mjs';

const primary = 'https://primary.test:32400';
const backup = 'https://backup.test:32400';
const relay = 'https://relay.test';
const other = 'https://other.test';
const cloud = 'https://plex.tv';
const secret = 'private-fixture-credential';
const root = 'machine';
const machine = id => box({ machineIdentifier: id || root });
const movie = (id, extra) => Object.assign({ type: 'movie', ratingKey: id, title: 'Movie ' + id }, extra);
const episode = (id, extra) => Object.assign({ type: 'episode', ratingKey: id, title: 'Episode ' + id }, extra);
function check(value, message) { if (!value) throw new Error('hardening: ' + message); }
function fails(operation, expected) {
    return Promise.resolve().then(operation).then(() => { throw new Error('expected ' + expected); }, error =>
        check(error.message === expected, 'expected ' + expected + ', got ' + error.message));
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise: promise, resolve: resolve, reject: reject };
}
const json = (value, status) => ({ status: status || 200, body: JSON.stringify(value) });
const box = (value, status) => json({ MediaContainer: value }, status);
function fixture(route, capabilities) {
    const calls = [];
    const events = [];
    const logs = [];
    const host = {
        device: { id: 'contract-device' }, capabilities: capabilities || {},
        delay: () => new Promise(() => {}), emit: (type, value) => events.push([type, value]),
        isLogEnabled: () => true, log: (level, message, fields) => logs.push([level, message, fields]),
        http: (url, options) => {
            const origin = /^https?:\/\/[^/]+/.exec(url)[0];
            const path = url.slice(origin.length).split('?')[0];
            const call = { origin: origin, path: path, url: url, options: options };
            calls.push(call);
            return Promise.resolve(route(call));
        }
    };
    return { host: host, calls: calls, events: events, logs: logs,
        source: extra => createSource(Object.assign({ server: primary, token: secret, serverId: root }, extra), host) };
}

function pinLifecycle() {
    const oldStart = deferred();
    const oldPoll = deferred();
    const posts = [oldStart.promise, json({ id: 11, code: 'LINK' }), json({ id: 12, code: 'NEXT' }), json({ code: 'BAD' })];
    let polls = 0;
    let answer = json({ id: 12, authToken: null });
    const f = fixture(call => {
        if (call.path === '/api/v2/pins') return posts.shift();
        if (call.path === '/api/v2/pins/11') return oldPoll.promise;
        if (call.path === '/api/v2/pins/12') { ++polls; return answer; }
        if (call.path === '/api/v2/user') return json({}, 401);
        throw new Error('unexpected route');
    });
    const source = createSource({}, f.host);
    const start = () => source.pinStart({}, f.host);
    const poll = id => source.pinPoll({ id: id }, f.host);
    const staleStart = start();
    const rejectedStart = fails(() => staleStart, 'cancelled');
    return start().then(result => {
        check(result.id === '11' && result.code === 'LINK', 'PIN start returns only the current public code');
        oldStart.resolve(json({ id: 10, code: 'OLD' }));
        return rejectedStart;
    }).then(() => {
        const stalePoll = poll('11');
        const rejectedPoll = fails(() => stalePoll, 'cancelled');
        return start().then(() => {
            oldPoll.resolve(json({ authToken: secret }));
            return rejectedPoll;
        });
    }).then(() => fails(() => poll('11'), 'cancelled')).then(() => poll('12')).then(result => {
        check(result.pending && f.calls.every(call => call.path !== '/api/v2/user'), 'a superseded link token never starts a user lookup');
        answer = json({ id: 13, authToken: secret });
        return fails(() => poll('12'), 'invalid_pin_response');
    }).then(() => {
        answer = json({ id: 12, authToken: [secret] });
        return fails(() => poll('12'), 'invalid_pin_response');
    }).then(() => [404, 410, 503].reduce((chain, status) => chain.then(() => {
        answer = json({ authToken: secret }, status);
        return fails(() => poll('12'), status === 503 ? 'http_503' : 'pin_expired');
    }), Promise.resolve())).then(() => {
        answer = json({ authToken: secret });
        return fails(() => poll('12'), 'http_401');
    }).then(() => fails(start, 'invalid_pin_response')).then(() => fails(() => poll('12'), 'cancelled')).then(() => {
        check(polls === 7 && f.events.length === 0, 'only the live PIN is polled and no failed link persists credentials');
    });
}

function boundedFallback() {
    const missing = deferred();
    const deadline = deferred();
    const relayReady = deferred();
    const relayProbed = deferred();
    const f = fixture(call => {
        if (call.origin === primary && call.path === '/library/sections') return box({}, 503);
        if (call.origin === backup && call.path === '/') return missing.promise;
        if (call.origin === other && call.path === '/') return machine('different-machine');
        if (call.origin === relay && call.path === '/') { relayProbed.resolve(); return relayReady.promise; }
        if (call.origin === relay && call.path === '/library/sections') return box({ Directory: [{ key: 2, type: 'movie' }] });
        throw new Error('unexpected route');
    });
    f.host.delay = () => deadline.promise;
    const sockets = [];
    f.host.socket = url => {
        const socket = { url: url, closed: false, close: () => { socket.closed = true; } };
        sockets.push(socket);
        return socket;
    };
    const source = f.source({ connections: [{ uri: backup, local: true }, { uri: other }, { uri: relay, relay: '1' }] });
    const pending = source.libraries({}, f.host);
    return relayProbed.promise.then(() => {
        let published = false;
        pending.then(() => { published = true; });
        relayReady.resolve(machine());
        // Let the relay response be parsed before firing the shared deadline.
        return Promise.resolve().then(() => {}).then(() => {}).then(() => {}).then(() => {}).then(() => {
            check(!published, 'a relay gives pending direct addresses until the probe deadline');
            deadline.resolve();
            return pending;
        });
    }).then(result => {
        check(result.items[0].id === 'section:2' && f.events[0][1].server === relay, 'verified relay replaces the failed address');
        check(sockets.length === 2 && sockets[0].closed && sockets[1].url.startsWith('wss://relay.test/'),
            'fallback moves the source notification socket');
        missing.resolve(machine());
        return source.libraries({}, f.host);
    }).then(() => check(f.events.length === 1 && f.calls[f.calls.length - 1].origin === relay,
        'a late direct response cannot overwrite the completed relay choice'));
}

function closeProbeReplies() {
    const now = Date.now;
    let clock = 0;
    const local = deferred();
    const f = fixture(call => {
        if (call.origin === primary) return box({}, 503);
        if (call.path === '/library/sections') return box({ Directory: [{ key: 1, title: call.origin }] });
        if (call.origin === backup) return local.promise;
        return Promise.resolve().then(() => { clock = 101; return machine(); });
    });
    let wait;
    f.host.delay = ms => {
        if (ms === 4000) return new Promise(() => {});
        wait = ms;
        // The local address answers 50 ms after the first reply. A rejected
        // fractional timer closes the race before that response is parsed.
        Promise.resolve().then(() => { clock = 151; local.resolve(machine()); });
        return Number.isInteger(ms) ? new Promise(() => {}) : Promise.reject('invalid_delay');
    };
    const source = f.source({ connections: [{ uri: backup, local: true }, { uri: other }] });
    Date.now = () => clock;
    return source.libraries({}, f.host).then(result => {
        check(result.items[0].title === backup, 'the nearby local reply wins after a 101 ms remote probe');
        check(wait === 101, 'round the 100.5 ms preference window to a whole millisecond');
    }).then(() => { Date.now = now; }, error => { Date.now = now; throw error; });
}

function approvedSetup() {
    const f = fixture(call => {
        if (call.origin === cloud && call.path === '/api/v2/pins/7') return json({ authToken: 'linked' });
        if (call.origin === cloud && call.path === '/api/v2/user') return json({ id: 7 });
        if (call.origin === cloud && call.path === '/api/v2/resources') return json([null, { clientIdentifier: root,
            provides: 'server', accessToken: secret, connections: [{ uri: primary }, { uri: backup }] }]);
        if (call.origin === backup) return machine();
        throw new Error('unexpected route');
    });
    const draft = createSource({}, f.host);
    return draft.pinPoll({ id: '7' }, f.host).then(result => {
        check(result.servers.length === 1 && result.servers[0].connections.length === 2
            && !JSON.stringify(result).includes(secret) && !JSON.stringify(result).includes('linked'),
            'Plex resource and linked credentials remain private during server selection');
        return fails(() => draft.connect({ serverId: root, approved: [] }, f.host), 'origin_denied');
    }).then(() => draft.connect({ serverId: root, approved: [backup, other] }, f.host)).then(result => {
        check(result.account === '7@machine' && f.calls.every(call => call.origin === cloud || call.origin === backup)
            && f.events[0][1].connections.map(row => row.uri).join() === backup,
            'only successfully granted advertised origins are probed or saved');
    });
}

function concurrentFallback() {
    const firstBackup = deferred();
    const probing = deferred();
    let backupRequests = 0;
    const f = fixture(call => {
        if (call.origin === primary) return Promise.reject('network_error');
        if (call.path === '/library/sections') return box({ Directory: [{ key: 1, title: call.origin }] });
        if (call.origin === backup && ++backupRequests === 1) { probing.resolve(); return firstBackup.promise; }
        if (call.origin === backup || backupRequests === 1) return Promise.reject('network_error');
        return machine();
    });
    const source = f.source({ connections: [{ uri: backup }, { uri: other }] });
    const read = () => source.libraries({}, f.host);
    const first = read();
    return probing.promise.then(read).then(result => {
        check(result.items[0].title === other, 'the second read can finish failover independently');
        firstBackup.resolve(machine());
        return first;
    }).then(result => check(result.items[0].title === other && f.events.length === 1,
        'a slower failover cannot overwrite the address set by another read'));
}

function authorizationAndReplay() {
    let status = 401;
    let backupStatus = 200;
    const f = fixture(call => {
        if (call.origin === primary) return box({}, status);
        return box({ machineIdentifier: root }, backupStatus);
    });
    const source = f.source({ connections: [{ uri: backup }] });
    const list = () => source.libraries({}, f.host);
    return [401, 403, 500].reduce((chain, code) => chain.then(() => {
        status = code;
        return fails(list, 'http_' + code);
    }), Promise.resolve()).then(() => {
        check(f.calls.length === 3 && f.calls.every(call => call.origin === primary), 'authorization and application errors do not probe alternate origins');
        status = 502;
        backupStatus = 401;
        return fails(list, 'http_401');
    }).then(() => {
        const before = f.calls.length;
        status = 504;
        return fails(() => source.played({ itemId: '1', value: true }, f.host), 'http_504')
            .then(() => fails(() => source.progress({ itemId: '1', positionTicks: '20000' }, f.host), 'http_504'))
            .then(() => fails(() => source.report({ itemId: '1', event: 'stop', playSessionId: 'old',
                playMethod: 'Transcode', positionTicks: '20000' }, f.host), 'http_504'))
            .then(() => check(f.calls.slice(before).map(call => call.path).join(',')
                === '/:/scrobble,/:/progress,/:/timeline,/video/:/transcode/universal/stop'
                && f.calls.slice(before).every(call => call.origin === primary), 'GET mutations and cleanup are each attempted once'));
    }).then(() => {
        const revoked = fixture(() => json({}, 403));
        const draft = createSource({ setupAccount: { linkedAccountToken: secret } }, revoked.host);
        return draft.setupResume({}, revoked.host).then(result => check(result.relink, 'revoked linked credentials require a fresh code'));
    });
}

function sharedShelves() {
    const reads = [deferred(), deferred(), deferred()];
    let index = 0;
    const f = fixture(() => reads[index++].promise);
    const otherAccount = fixture(() => box({ Metadata: [movie('other', { viewOffset: 10 })] }));
    const source = f.source();
    const detachedHost = { http: () => { throw new Error('unexpected operation host'); } };
    const resume = limit => source.resume({ limit: limit }, detachedHost);
    const next = limit => source.nextUp({ limit: limit }, detachedHost);
    const rejected = Promise.all([fails(() => resume(1), 'http_502'), fails(() => next(1), 'http_502')]);
    reads[0].resolve(box({}, 502));
    return rejected.then(() => {
        check(index === 1, 'both shelves share a rejected fetch');
        const pending = Promise.all([resume(1), next(2), resume(2), otherAccount.source().resume({ limit: 1 }, detachedHost)]);
        reads[1].resolve(box({ Metadata: [null, {}, movie('a', { viewOffset: 1 }), movie('b', { viewOffset: 2 }),
            episode('c'), episode('d'), episode('e')] }));
        return pending;
    }).then(([short, upcoming, long, isolated]) => {
        check(index === 2 && short.items.map(row => row.id).join() === 'a' && long.items.map(row => row.id).join() === 'a,b'
            && upcoming.items.map(row => row.id).join() === 'c,d' && isolated.items[0].id === 'other',
            'a retry shares raw rows within one account and independently applies each shelf limit');
        const pending = resume(5);
        source.signOut();
        reads[2].resolve(box({ Metadata: [movie('late', { viewOffset: 3 })] }));
        return fails(() => pending, 'cancelled').then(() => fails(() => next(5), 'account_locked'));
    });
}

function partialCatalogue() {
    const f = fixture(call => {
        if (call.path === '/library/sections') return box({ Directory: [null, { key: '../escape' }, { key: 1, type: 'movie' }] });
        if (call.path === '/library/sections/1/all') {
            if (call.url.includes('X-Plex-Container-Start=0')) return box({ totalSize: '9', Metadata: [null, {}, movie('1')] });
            if (call.url.includes('X-Plex-Container-Start=3')) return box({ totalSize: '9', Metadata: [movie('2')] });
            return box({ totalSize: '9', Metadata: [] });
        }
        if (call.path === '/hubs/search' || call.path === '/hubs')
            return box({ Hub: [null, { type: 'movie', Metadata: {} }, { type: 'movie', Metadata: [null, {}, movie('2'), movie('3')] }] });
        if (call.path === '/library/metadata/1') return box({ Metadata: [null, movie('2'), movie('1', {
            addedAt: 1e25, Guid: [null, { id: 'imdb://t1' }], Role: [null], Image: [null], Genre: [null, { tag: 'Drama' }],
            Media: [null, {}, { id: 3, videoResolution: 1080, Part: [{ Stream: [null, { streamType: 1, codec: 'h264' }] }] }]
        })] });
        throw new Error('unexpected route');
    }, { suggestions: true });
    const source = f.source();
    const browse = extra => source.browse(Object.assign({ parentId: 'section:1', limit: 3 }, extra), f.host);
    return browse({}).then(page => {
        check(page.cursor === '3' && page.total === 9 && !page.seekable && page.items.length === 1,
            'positional cursor advances by raw rows, with an exact decimal-string total');
        return browse({ cursor: page.cursor });
    }).then(page => {
        check(page.items[0].id === '2' && page.cursor === '4' && !page.seekable, 'short nonterminal page needs continuation');
        return browse({ cursor: page.cursor });
    }).then(page => {
        check(page.exhausted && page.cursor === null && page.items.length === 0 && !page.seekable,
            'empty page terminates and no longer claims a stale positive total is seekable');
        return source.browse({ limit: 2 }, f.host);
    }).then(page => {
        check(page.items.map(row => row.id).join() === '1,2' && page.cursor === '0:4', 'cross-library fill follows the raw cursor');
        const before = f.calls.length;
        return fails(() => browse({ cursor: '9007199254740993' }), 'invalid_cursor')
            .then(() => fails(() => source.browse({ cursor: '0:9007199254740993' }, f.host), 'invalid_cursor'))
            .then(() => check(f.calls.length === before, 'unrepresentable offsets fail before HTTP'));
    }).then(() => Promise.all([source.search({ query: 'movie', limit: 1 }, f.host), source.suggestions({ limit: 1 }, f.host),
        source.details({ itemId: '1' }, f.host)])).then(([search, suggestions, details]) => {
        check(search.items[0].id === '2' && suggestions.items[0].id === '2', 'hubs discard holes before enforcing their limit');
        const result = details.item;
        check(result.id === '1' && result.dateCreated === '' && result.externalIds.Imdb === 't1' && result.genres.join() === 'Drama'
            && result.variants.length === 1 && result.variants[0].id === '3' && result.variants[0].streams[0].codec === 'h264',
            'details use the exact item and normalize partial nested arrays');
    });
}

function playbackAndCleanup() {
    const video = { streamType: '1', index: '0', codec: 'h264', height: 720, DOVIPresent: '0' };
    const part = { id: 4, key: '/library/parts/4/video?download=0&X%2DPlex-Token=' + secret + '&opaque=keep',
        container: 'mp4', indexes: 'sd,hd', duration: 90000, Stream: [null, video,
            { streamType: 2, index: '10000', default: '0', key: '/library/streams/6' },
            { streamType: 3, key: '/library/streams/8.srt?x-plex-token=' + secret, forced: '1', default: '0' },
            { streamType: 3, key: '/library/streams/8/../../secret?X-Plex-Token=' + secret }] };
    const raw = movie('1', { Media: [null, { id: 2, Part: [{ key: '/library/parts/2/file', accessible: '0' }] },
        { id: 3, bitrate: 6000, Part: [part] }], Marker: [null, { type: 'intro', startTimeOffset: 0, endTimeOffset: 1000 },
        { type: 'credits', startTimeOffset: 80000, endTimeOffset: 90000 }, { type: 'credits', startTimeOffset: 9, endTimeOffset: 5 },
        { type: 'commercial', endTimeOffset: 4000 }, { type: 'toString', startTimeOffset: 0, endTimeOffset: 1000 }] });
    const stopping = deferred();
    let decision = 'unknown';
    const f = fixture(call => {
        if (call.path === '/library/metadata/1') return box({ Metadata: [null, raw] });
        if (call.path === '/:/timeline' && call.url.includes('state=stopped')) return stopping.promise;
        if (call.path === '/:/timeline' || call.path.endsWith('/stop')) return box({});
        if (call.path.endsWith('/decision')) return box({ Metadata: [{ Media: [{ bitrate: 2000,
            Part: [{ Stream: [null, Object.assign({}, video, { decision: decision })] }] }] }] });
        throw new Error('unexpected route');
    });
    const source = f.source();
    const resolve = extra => source.resolve(Object.assign({ itemId: '1', videoPreviews: true }, extra), f.host);
    return resolve({}).then(result => {
        const [picture, audio, subtitle] = result.streams;
        check(result.variantId === '3' && result.container === 'mp4' && result.url.endsWith('?download=1&opaque=keep')
            && result.headers['X-Plex-Token'] === secret && result.delivery.runtimeTicks === '900000000', 'automatic playback uses a real available edition and clean media URL');
        check(result.streams.length === 3 && picture.rangeType === 'SDR' && audio.index === 10000 && !audio.external && !audio.default
            && subtitle.index === 10001 && subtitle.forced && !subtitle.default && subtitle.url === primary + '/library/streams/8.srt',
            'valid sidecars keep forced/default flags and cannot collide with an embedded index or carry a token in their URL');
        check(result.segments.map(marker => marker.type).join() === 'Intro,Outro' && result.segments[0].startTicks === '0'
            && result.trickplay.url.endsWith('/4/indexes/hd?interval=10000'), 'valid markers and previews belong to the selected original part');
        return fails(() => resolve({ variantId: '2' }), 'selected_variant_unplayable');
    }).then(() => fails(() => resolve({ forceTranscode: true }), 'transcode_unavailable')).then(() => {
        decision = 'transcode';
        return resolve({ forceTranscode: true, positionTicks: '437000000', restrictVideoCodecs: true, videoCodecs: [' H264 '] });
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.url.includes('mediaIndex=2') && result.timelineOriginTicks === '437000000'
            && result.delivery.bitrate === 2000000 && result.source.bitrate === 6000000 && result.delivery.runtimeTicks === undefined,
            'transcode retains the PMS ordinal and reports separate source and output analysis');
        const report = event => source.report({ event: event, itemId: '1', playSessionId: result.playSessionId,
            positionTicks: '437000000' }, f.host);
        return report('start').then(() => {
            check(f.calls[f.calls.length - 1].url.includes('duration=90000&partID=4'), 'timeline falls back to the known part duration');
            const stopped = Promise.all([report('stop'), report('stop')]);
            stopping.resolve(box({}));
            return stopped;
        });
    }).then(() => {
        check(f.calls.filter(call => call.url.includes('state=stopped')).length === 1 && f.calls.filter(call => call.path.endsWith('/stop')).length === 1,
            'concurrent stop reports send one timeline and one cleanup');
        part.key = '/library/parts/%2e%2e/%2e%2e/secret';
        return fails(() => resolve({ variantId: '3' }), 'selected_variant_unplayable');
    });
}

function reportingQueueIsolation() {
    const ready = deferred();
    const f = fixture(call => {
        if (call.path === '/:/timeline') return box({});
        if (call.path === '/playQueues') return box({ playQueueID: 10 });
        if (call.path === '/playQueues/10') return box({ playQueueID: 10, playQueueTotalCount: 1,
            Metadata: [{ ratingKey: 2, playQueueItemID: 20 }] });
        throw new Error('unexpected route');
    }, { playbackQueueReporting: true });
    f.host.emit = (event, payload) => {
        if (event === 'playbackQueueStatus' && payload.revision === 'current' && payload.state === 'ready') ready.resolve();
    };
    const source = f.source();
    const report = (event, id, session, queue) => source.report({ event: event, itemId: id, playSessionId: session,
        positionTicks: '20000', queue: queue, queueIndex: 0 }, f.host);
    const snapshot = (revision, id) => ({ revision: revision, items: [{ itemId: id, mediaType: 'video' }] });
    return report('start', '1', 'first').then(() => report('start', '2', 'second', snapshot('current', '2')))
        .then(() => ready.promise).then(() => report('progress', '1', 'first', snapshot('old', '1')))
        .then(() => report('stop', '1', 'first')).then(() => report('progress', '2', 'second')).then(() => {
            const timelines = f.calls.filter(call => call.path === '/:/timeline');
            check(timelines.filter(call => call.url.includes('ratingKey=1')).every(call => !call.url.includes('playQueueID'))
                && timelines[timelines.length - 1].url.includes('playQueueID=10&playQueueItemID=20'),
                'late progress and stop from the previous session cannot replace or clear the current queue');
            return report('stop', '2', 'second');
        }).then(() => report('progress', '1', 'first', snapshot('old', '1'))).then(() => {
            check(f.calls.filter(call => call.path.startsWith('/playQueues')).length === 2,
                'late progress after stop cannot restart queue preparation');
        });
}

function oversizedHomeProof() {
    const oversized = 'private-token-' + 'x'.repeat(4096);
    const f = fixture(call => {
        if (call.path === '/api/v2/user') return json({ id: 7 });
        if (call.path === '/api/v2/resources') return json([{ provides: 'server', clientIdentifier: root,
            accessToken: secret, connections: [{ uri: primary }] }]);
        return machine();
    }, { accountActivation: true });
    const source = f.source({ userId: '7', homeFamilyId: '7', activeAccountToken: oversized });
    return fails(() => source.activate({ reason: 'linked', lastUsed: false }, f.host), 'invalid_activation_grant').then(() => {
        check(f.events.length === 0 && !source.describe().artwork && f.calls.every(call => call.origin === cloud),
            'an oversized activation proof fails before accessing PMS or persisting credentials');
    });
}

function safeFailures() {
    let result;
    const f = fixture(() => result());
    const source = f.source();
    const list = () => source.libraries({}, f.host);
    const privateText = primary + '/path?X-Plex-Token=' + secret;
    const cases = [
        [() => { throw new Error(privateText); }, 'request_failed'],
        [() => Promise.reject('network_error at ' + privateText), 'request_failed'],
        [() => ({ status: '200 ' + privateText, body: '' }), 'invalid_response'],
        [() => ({ status: 500, body: privateText }), 'http_500'],
        [() => ({ status: 200, body: '<html>' + privateText }), 'invalid_json'],
        [() => json(null), 'invalid_json']
    ];
    return cases.reduce((chain, [route, expected]) => chain.then(() => { result = route; return fails(list, expected); }),
        Promise.resolve()).then(() => {
        const malformed = fixture(call => {
            if (call.path === '/api/v2/pins/7') return json({ authToken: secret });
            if (call.path === '/api/v2/user') return json({ id: 7 });
            return { status: 200, body: '<MediaContainer><User authenticationToken="' + secret + '"/>' };
        }, { accountActivation: true });
        const draft = createSource({}, malformed.host);
        return fails(() => draft.pinPoll({ id: '7' }, malformed.host), 'invalid_xml').then(() =>
            check(malformed.events.length === 0 && f.logs.length === 0, 'malformed credential-bearing responses expose only bounded error codes'));
    });
}

function addressesAndQueueWindows() {
    const candidates = connections([null, { uri: 'HTTPS://BACKUP.TEST:032400/', local: '0', relay: '0' },
        { uri: primary, local: '1', relay: '0', address: {} }, { uri: relay, local: '1', relay: '1' },
        { uri: 'http://host.test:65536' }, { uri: 'https://host.test\\path' }]);
    check(candidates.map(row => row.uri).join() === [primary, backup, relay].join()
        && !candidates[1].local && !candidates[1].relay && candidates[2].relay, 'address order uses typed flags and safe origins');
    check(!customAddress('https://viewer:password@host.test') && !customAddress('https://host.test/?X-Plex-Token=' + secret),
        'typed addresses cannot include authentication or parameters');
    const read = value => decodeQueue({ MediaContainer: Object.assign({ playQueueID: 7 }, value) }, '7');
    check(read({ size: '0' }).rows.length === 0, 'explicit empty PMS window acknowledges removal of the last entry');
    return [{}, { size: 0, Metadata: [null] }, { playQueueTotalCount: 1, Metadata: [null] }, { playQueueTotalCount: null }]
        .reduce((chain, value) => chain.then(() => fails(() => read(value), 'remote_queue_unavailable')), Promise.resolve());
}

function staleNotifications() {
    const delay = deferred();
    const changes = [];
    const socket = { close: () => {} };
    const host = { socket: () => socket, delay: () => delay.promise, emit: (event, payload) => changes.push([event, payload]) };
    const stop = connect(host, 'wss://primary.test/', {});
    socket.onmessage(JSON.stringify({ NotificationContainer: { type: 'timeline', TimelineEntry: [null, { state: '5' }] } }));
    stop();
    socket.onmessage(JSON.stringify({ NotificationContainer: { type: 'playing', PlaySessionStateNotification: [null,
        { state: 'stopped', ratingKey: '1' }] } }));
    delay.resolve();
    return delay.promise.then(() => check(changes.length === 0, 'closed sockets cannot deliver pending bursts or late playback changes'));
}

export function run() {
    return pinLifecycle().then(approvedSetup).then(boundedFallback).then(closeProbeReplies).then(concurrentFallback)
        .then(authorizationAndReplay).then(sharedShelves)
        .then(partialCatalogue).then(playbackAndCleanup).then(reportingQueueIsolation).then(oversizedHomeProof).then(safeFailures)
        .then(addressesAndQueueWindows).then(staleNotifications);
}
