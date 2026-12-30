// SPDX-License-Identifier: MPL-2.0
// The provider against a scripted Plex Media Server and plex.tv, in Qt's own
// JS engine (sdk/provider-contract-runner). Covers what Spool relies on:
// headers and tokens, the link-code sign-in, choosing a reachable address and
// failing over, paging, filters, items, direct play and transcoding, markers,
// reporting, item actions and notifications.

import { connections, createSource } from '../logic/provider.mjs';
import { translate } from '../logic/events.mjs';
import { item } from '../logic/items.mjs';
import { run as regressions } from './regressions.mjs';
import { run as catalogue } from './catalogue.mjs';
import { run as playQueue } from './play-queue.mjs';
import { run as remoteContracts } from './remote.mjs';
import { run as home } from './home.mjs';
import { run as downloadContracts } from './download.mjs';
import { run as hardening } from './hardening.mjs';
import { run as relay } from './relay.mjs';
import { run as multiEpisode } from './multi-episode.mjs';
import { run as reliability } from './reliability.mjs';
import { run as watchState } from './watch-state.mjs';
import { run as music } from './music.mjs';

let step = 'start';
function check(value, message) {
    if (!value)
        throw new Error('contract: ' + step + ': ' + message);
}
function respond(value, status) {
    return Promise.resolve({ status: status || 200, body: value === undefined ? '' : JSON.stringify(value) });
}
function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => check(false, 'expected ' + code), error => check(error.message === code,
        'expected ' + code + ', got ' + error.message));
}

const device = { id: 'device-1', name: 'Living Room', app: 'Spool', version: '1.0', platform: 'test', locale: 'en' };

// Routes keyed by "METHOD origin/path"; origins listed in `down` refuse to
// connect, as an unreachable address does.
function server(routes, down) {
    const calls = [];
    const events = [];
    return {
        calls: calls,
        events: events,
        host: {
            device: device, delay: () => new Promise(() => {}), emit: (type, payload) => events.push([type, payload]),
            http: (url, options) => {
                const method = (options && options.method) || 'GET';
                const origin = url.replace(/^(https?:\/\/[^/]+).*$/, '$1');
                const path = url.slice(origin.length).split('?')[0];
                calls.push({ method: method, url: url, origin: origin, path: path, options: options });
                if ((down || []).indexOf(origin) >= 0)
                    return Promise.reject('network_error');
                const route = routes[method + ' ' + origin + path];
                if (route === undefined)
                    return respond({}, 404);
                return typeof route === 'function' ? route(calls[calls.length - 1]) : respond(route);
            }
        }
    };
}

const local = 'https://10-0-0-2.abc.plex.direct:32400';
const remote = 'https://203-0-113-9.abc.plex.direct:32400';
const film = { ratingKey: '10', key: '/library/metadata/10', type: 'movie', title: 'Film', titleSort: 'Film', year: 2020,
    duration: 7200000, viewOffset: 60000, viewCount: 0, userRating: 10, audienceRating: '8.5', librarySectionID: 1,
    Guid: [{ id: 'imdb://tt1' }, { id: 'tmdb://42' }], Genre: [{ tag: 'Drama' }], Role: [{ id: 7, tag: 'Ann', role: 'Lead' }],
    Marker: [{ type: 'intro', startTimeOffset: 1000, endTimeOffset: 31000 }, { type: 'credits', startTimeOffset: 7000000,
        endTimeOffset: 7200000 }, { type: 'unknown' }],
    Media: [{ id: 100, duration: 7100000, videoResolution: '4k', bitrate: 40000, container: 'mkv',
        Part: [{ id: 1000, duration: 7000000, indexes: 'sd',
        key: '/library/parts/1000/1/file.mkv', file: '/srv/private/Film.mkv', size: 9007199254740993, Stream: [
            { streamType: 1, index: 0, codec: 'hevc', height: 2160, frameRate: '23.976', DOVIPresent: true },
            { streamType: 2, index: 1, codec: 'eac3', channels: 6, languageCode: 'eng' },
            { streamType: 3, codec: 'srt', key: '/library/streams/9' }] }] },
    { id: 101, duration: 6500000, videoResolution: '1080', bitrate: 8000, container: 'mp4',
        Part: [{ id: 1001, duration: 6400000, indexes: 'sd,hd',
        key: '/library/parts/1001/1/file.mp4', file: 'D:\\media\\Film.mp4', size: '9007199254740993', Stream: [
            { streamType: 1, index: 0, codec: 'h264', height: 1080, frameRate: '23.976' },
            { streamType: 3, codec: 'srt', key: '/library/streams/12', languageTag: 'en' }] }] }] };
const episode = { ratingKey: '20', type: 'episode', title: 'Pilot', index: 1, parentIndex: 0, parentRatingKey: '19',
    grandparentRatingKey: '18', grandparentTitle: 'Show', thumb: '/still', grandparentThumb: '/poster', leafCount: 0 };

function account(down) {
    const pms = server({
        ['GET ' + local + '/']: { MediaContainer: { machineIdentifier: 'machine' } },
        ['GET ' + remote + '/']: { MediaContainer: { machineIdentifier: 'machine' } },
        ['GET ' + local + '/library/sections/1/all']: { MediaContainer: { totalSize: 3, Metadata: [film] } },
        ['GET ' + remote + '/library/sections/1/all']: { MediaContainer: { totalSize: 3, Metadata: [film] } },
        ['GET ' + local + '/library/sections/1/genre']: { MediaContainer: { Directory: [{ key: '55', title: 'Drama' }] } },
        ['GET ' + local + '/library/sections/1/firstCharacter']: { MediaContainer: { Directory: [
            { key: '#', title: '#', size: 1 }, { key: 'F', title: 'F', size: 2 }, { key: 'Q', title: 'Q', size: 0 }] } },
        ['GET ' + local + '/library/sections']: { MediaContainer: { Directory: [{ key: '1', title: 'Films', type: 'movie' },
            { key: '2', title: 'Shows', type: 'show' }] } },
        ['GET ' + local + '/library/metadata/10']: { MediaContainer: { Metadata: [film] } },
        ['GET ' + local + '/library/onDeck']: { MediaContainer: { Metadata: [
            film, Object.assign({}, film, { ratingKey: '11' }), episode,
            Object.assign({}, episode, { ratingKey: '21' })] } },
        ['GET ' + local + '/hubs/search']: call => {
            const includeGuids = /[?&]includeGuids=1(?:&|$)/.test(call.url);
            const searchFilm = Object.assign({}, film, { Guid: includeGuids ? film.Guid : undefined });
            const legacyFilm = { ratingKey: 'legacy-film', type: 'movie', title: 'Legacy film',
                guid: 'com.plexapp.agents.imdb://tt1234567?lang=en' };
            const legacyShow = { ratingKey: 'legacy-show', type: 'show', title: 'Legacy show',
                guid: 'com.plexapp.agents.thetvdb://456?lang=en' };
            const legacyEpisode = Object.assign({}, episode,
                { guid: 'com.plexapp.agents.thetvdb://456/0/1?lang=en' });
            return respond({ MediaContainer: { Hub: [
                { type: 'movie', Metadata: [searchFilm, legacyFilm] },
                { type: 'show', Metadata: [legacyShow] },
                { type: 'place', Metadata: [{ ratingKey: 'x', type: 'place' }] },
                { type: 'episode', Metadata: [legacyEpisode] }
            ] } });
        },
        ['GET ' + local + '/video/:/transcode/universal/decision']: { MediaContainer: {
            generalDecisionCode: 1001, transcodeDecisionCode: 1001, Metadata: [{ Media: [{ bitrate: 18000, duration: 7100000,
                Part: [{ decision: 'transcode', size: '9007199254740993', duration: 7000000, Stream: [
                    { streamType: 1, index: 0, codec: 'h264', height: 1080, decision: 'transcode' },
                    { streamType: 2, index: 1, codec: 'aac' }] }] }] }] } },
        ['GET ' + local + '/:/timeline']: {},
        ['GET ' + local + '/video/:/transcode/universal/stop']: {},
        ['GET ' + local + '/playlists']: call => respond({ MediaContainer:
            /[?&]X-Plex-Container-Start=2(?:&|$)/.test(call.url)
                ? { totalSize: 4, Metadata: [{ ratingKey: 'locked', title: 'Locked', canEdit: false }] }
                : { totalSize: 3, Metadata: /[?&]X-Plex-Container-Start=1(?:&|$)/.test(call.url) ? []
                    : [{ ratingKey: 'weekend', title: 'Weekend', canEdit: true }] } }),
        ['POST ' + local + '/playlists']: {},
        ['DELETE ' + local + '/library/metadata/10']: {}
    }, down);
    const source = createSource({ server: local, token: 'server-token', serverId: 'machine',
        connections: [{ uri: local, local: true }, { uri: remote, local: false }] },
        { device: device, emit: pms.host.emit, http: pms.host.http, delay: pms.host.delay });
    return { pms: pms, source: source };
}

function capabilityAvailability() {
    step = 'optional speed extension';
    const legacy = account();
    const current = createSource({}, { device: device, capabilities: { 'speedTest': true, 'future.feature': 1 } });
    const wrong = createSource({}, { device: device, capabilities: { 'speedTest': 2 } });
    const stringVersion = createSource({}, { device: device, capabilities: { 'speedTest': '1' } });
    check(Object.keys(legacy.source.describe().capabilities).length === 0, 'absent declarations disable optional operations');
    check(current.describe().capabilities.speedTest === true
        && !current.describe().capabilities['future.feature'], 'only known boolean declarations are offered');
    check(Object.keys(wrong.describe().capabilities).length === 0
        && Object.keys(stringVersion.describe().capabilities).length === 0, 'numbers and strings cannot enable capabilities');
    let probes = 0;
    legacy.pms.host.speedTest = () => { ++probes; return Promise.resolve({}); };
    return fails(() => legacy.source.speedTest({}, legacy.pms.host), 'unsupported_capability')
        .then(() => fails(() => wrong.speedTest({}, legacy.pms.host), 'unsupported_capability'))
        .then(() => fails(() => stringVersion.speedTest({}, legacy.pms.host), 'unsupported_capability'))
        .then(() => check(legacy.pms.calls.length === 0 && probes === 0,
            'unsupported calls cannot inspect libraries or start native probes'));
}

function relatedContracts() {
    step = 'Plex trailers and extras';
    const media = { id: 1, container: 'mp4', bitrate: 8000,
        Part: [{ id: 2, key: '/library/parts/2/file.mp4', Stream: [{ streamType: 1, codec: 'h264', height: 720 }] }] };
    const trailer = { ratingKey: '31', type: 'clip', subtype: 'trailer', extraType: '1', Media: [media] };
    const feature = { ratingKey: '32', type: 'clip', subtype: 'behindTheScenes', extraType: 3, Media: [media] };
    const online = { ratingKey: '33', type: 'extra', extraType: 1, Media: [{ id: 3, Part: [{ key: 'online' }] }] };
    const sparse = { ratingKey: '34', type: 'clip', subtype: 'trailer' };
    const service = Object.assign({}, media, { Part: [{ key: '/services/iva/assets/123/video.mp4?quality=hd' }] });
    const full = Object.assign({}, sparse, { Media: [service] });
    const alternate = { ratingKey: '35', type: 'extra', extraType: 1, Media: [service] };
    const route = 'GET ' + local + '/library/metadata/';
    const fixture = server({
        [route + '10/extras']: call => {
            check(call.url.includes('X-Plex-Container-Size=2'), 'requested page size');
            const more = call.url.includes('X-Plex-Container-Start=2');
            return respond({ MediaContainer: { totalSize: 3, Metadata: more ? [feature] : [online, trailer] } });
        },
        ['GET ' + local + '/library/sections/1/all']: { MediaContainer: {
            totalSize: 3, Metadata: [{ ratingKey: '14', type: 'movie' }] } },
        [route + '14/extras']: call => {
            const more = call.url.includes('X-Plex-Container-Start=1');
            return respond({ MediaContainer: { totalSize: 3, Metadata: more ? [null, trailer] : [feature] } });
        },
        [route + '13/extras']: { MediaContainer: { Metadata: [sparse, alternate], totalSize: 2 } },
        [route + '34']: { MediaContainer: { Metadata: [full] } },
        [route + '36']: { MediaContainer: { Metadata: [{ ratingKey: '36', type: 'clip' }] } },
        [route + '11/extras']: { MediaContainer: { Metadata: [] } },
        [route + '32']: { MediaContainer: { Metadata: [feature] } },
        [route + '31']: { MediaContainer: { Metadata: [] } }
    });
    const source = createSource({ server: local, token: 'preview-token', serverId: 'machine' }, { device: device });
    const related = (itemId, kind, cursor) => source.relatedMedia({ itemId, kind, cursor, limit: 2 }, fixture.host);
    const empty = page => check(!page.items.length && page.exhausted && page.cursor === null, 'empty related page');
    return source.browse({ parentId: 'section:1', limit: 2 }, fixture.host).then(page => {
        check(page.seekable === false && page.cursor === '1', 'a short section page requires sequential continuation');
        return related(page.items[0].id, 'trailers');
    }).then(page => {
        check(!page.items.length && !page.seekable && !page.exhausted && page.cursor === '1',
            'a short page of unrelated extras keeps the raw cursor');
        return related('14', 'trailers', page.cursor);
    }).then(page => {
        check(page.items.length === 1 && page.items[0].id === '31' && page.exhausted && !page.seekable,
            'a malformed extra counts towards the final offset, never towards a seekable total');
        return related('10', 'trailers');
    }).then(page => {
        check(page.items.length === 1 && page.items[0].id === '31' && page.items[0].type === 'Trailer',
            'only a playable trailer');
        return related('10', 'extras');
    }).then(page => {
        check(!page.items.length && !page.exhausted && page.cursor === '2' && page.total == null,
            'mixed paging advances past filtered rows without claiming a filtered total');
        return related('10', 'extras', page.cursor);
    }).then(page => {
        check(page.items.length === 1 && page.items[0].type === 'Video' && page.exhausted, 'featurette on last page');
        return source.details({ itemId: page.items[0].id }, fixture.host);
    }).then(result => {
        check(result.item.type === 'Video', 'extra details stay playable');
        return source.resolve({ itemId: result.item.id, positionTicks: '0' }, fixture.host);
    }).then(result => check(result.playMethod === 'DirectPlay', 'extra resolves directly'))
        .then(() => related('13', 'trailers')).then(page => {
            check(page.items.map(entry => entry.id).join() === '34,35', 'sparse clip and service extra');
            return source.details({ itemId: '34' }, fixture.host);
        }).then(result => {
            check(result.item.type === 'Trailer', 'subtype alone identifies a trailer');
            return source.resolve({ itemId: result.item.id, positionTicks: '0' }, fixture.host);
        }).then(result => check(result.playMethod === 'DirectPlay' && result.url === local + service.Part[0].key,
            'resolve uses the advertised IVA resource'))
        .then(() => source.details({ itemId: '36' }, fixture.host))
        .then(result => check(result.item.type === 'Video', 'ordinary clip stays video'))
        .then(() => related('11', 'extras')).then(empty)
        .then(() => related('12', 'trailers')).then(empty)
        .then(() => fails(() => source.resolve({ itemId: '31', positionTicks: '0' }, fixture.host), 'playback_unavailable'));
}

function previewContracts() {
    step = 'Plex advertised index boundaries';
    let indexes;
    const raw = { ratingKey: 'preview', type: 'movie', Media: [{ id: 1, container: 'mp4', bitrate: 8000,
        Part: [{ id: 2, key: '/library/parts/2/file.mp4', Stream: [{ streamType: 1, codec: 'h264', height: 720 }] }] }] };
    const fixture = server({
        ['GET ' + local + '/library/metadata/preview']: () => {
            raw.Media[0].Part[0].indexes = indexes;
            return respond({ MediaContainer: { Metadata: [raw] } });
        }
    });
    const source = createSource({ server: local, token: 'preview-token', serverId: 'machine' }, { device: device });
    let pending = Promise.resolve();
    for (const value of [undefined, '', 'unsupported', 'sds', ['sd']]) {
        pending = pending.then(() => {
            indexes = value;
            return source.resolve({ itemId: 'preview', positionTicks: '0', videoPreviews: true }, fixture.host);
        }).then(result => check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'missing, malformed, or unknown advertised indexes do not invent BIF availability'));
    }
    for (const [value, expected] of [['23.976', 23.976], ['Infinity', 0], ['NaN', 0], [null, 0], [-1, 0]]) {
        pending = pending.then(() => {
            raw.Media[0].Part[0].Stream[0].frameRate = value;
            return source.resolve({ itemId: 'preview', positionTicks: '0' }, fixture.host);
        }).then(result => check(result.streams[0].frameRate === expected,
            'optional malformed frame-rate analysis remains unknown, never a nonfinite bridge result'));
    }
    return pending.then(() => {
        indexes = 'hd';
        return source.resolve({ itemId: 'preview', positionTicks: '0', videoPreviews: false }, fixture.host);
    }).then(result => check(result.trickplay === undefined
        && fixture.calls[fixture.calls.length - 1].url.indexOf('includeIndexes') < 0,
        'disabled previews skip index request and omit BIF even if metadata advertises it'));
}

function playbackFollowupContracts() {
    step = 'original summary and acknowledged cleanup';
    const raw = { ratingKey: 'quality', type: 'movie', duration: 100000,
        Media: [{ id: 1, videoResolution: '4k', bitrate: 5935, width: 3840, height: 1608, videoCodec: 'hevc',
            Part: [{ id: 2, key: '/library/parts/2/file.mkv?opaque=value&download=0', size: 8388608 }] }] };
    let reason;
    let timelineStatus = 200;
    let stopStatus = 404;
    let timelines = 0;
    let stops = 0;
    const fixture = server({
        ['GET ' + local + '/library/metadata/quality']: () => {
            return respond({ MediaContainer: { Metadata: [raw] } });
        },
        ['GET ' + local + '/video/:/transcode/universal/decision']: () => respond({ MediaContainer: {
            directPlayDecisionText: reason, Metadata: [{ Media: [{ bitrate: 4000, Part: [{ decision: 'transcode',
                Stream: [{ streamType: 1, codec: 'h264', height: 720, decision: 'transcode' }] }] }] }] } }),
        ['GET ' + local + '/:/timeline']: () => { ++timelines; return respond({}, timelineStatus); },
        ['GET ' + local + '/video/:/transcode/universal/stop']: () => { ++stops; return respond({}, stopStatus); }
    });
    const source = createSource({ server: local, token: 'token', serverId: 'machine' }, { device: device });
    let session;
    const report = event => source.report({ event: event, itemId: 'quality', playSessionId: session.playSessionId,
        playMethod: session.playMethod, positionTicks: '437000000' }, fixture.host);
    return source.details({ itemId: 'quality' }, fixture.host).then(result => {
        const video = result.item.variants[0].streams.find(s => s.type === 'Video');
        check(video.width === 3840 && video.height === 1608 && video.codec === 'hevc',
            'library media analysis survives absent detailed streams for quality menus');
        return source.resolve({ itemId: 'quality', positionTicks: '0', maxBitrate: 1000000000, maxHeight: 4320,
            preferredMaxBitrate: 1000000, preferredMaxHeight: 480, measuredBitrate: 2000000, preferRemux: true }, fixture.host);
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && result.timelineOriginTicks === undefined
            && result.url === local + '/library/parts/2/file.mkv?opaque=value&download=1',
            'Original overrides automatic/settings limits and remux preference without dropping part query parameters');
        return source.resolve({ itemId: 'quality', positionTicks: '0', preferRemux: true }, fixture.host);
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && result.source.bitrate === 5935000
            && result.source.width === 3840 && result.source.height === 1608,
            'a remux preference must not accept a lossy server profile or replace the fresh original analysis');
        return source.resolve({ itemId: 'quality', positionTicks: '437000000', forceTranscode: true }, fixture.host);
    }).then(result => {
        check(result.conversionReasons === undefined, 'forced playback alone supplies no reason');
        reason = 'Audio codec dts is not supported';
        return source.resolve({ itemId: 'quality', forceTranscode: true }, fixture.host);
    }).then(result => {
        check(String(result.conversionReasons) === 'audioCodec', 'normalize the server decision');
        reason = 'Not enough bandwidth';
        return source.resolve({ itemId: 'quality', forceTranscode: true }, fixture.host);
    }).then(result => {
        check(String(result.conversionReasons) === 'bitrateLimit', 'bandwidth decision');
        reason = 'Cannot play video codec hevc';
        return source.resolve({ itemId: 'quality', forceTranscode: true }, fixture.host);
    }).then(result => {
        check(String(result.conversionReasons) === 'videoCodec', 'cannot play decision');
        reason = 'Unrecognized detail';
        return source.resolve({ itemId: 'quality', positionTicks: '437000000', forceTranscode: true }, fixture.host);
    }).then(result => {
        check(String(result.conversionReasons) === 'other', 'never return unknown server text');
        session = result;
        check(session.timelineOriginTicks === undefined && session.url.indexOf('offset=0&') > 0,
            'a resumed conversion is asked for from the beginning: Plex lists the whole film and leaves the pieces before an offset empty');
        return fails(() => report('stop'), 'http_404');
    }).then(() => report('start')).then(() => report('stop')).then(() => {
        check(stops === 2, 'only an acknowledged, known playback accepts an already-released transcoder');
        return fails(() => report('stop'), 'http_404');
    }).then(() => source.resolve({ itemId: 'quality', positionTicks: '437000000', forceTranscode: true }, fixture.host))
        .then(result => {
            session = result;
            stopStatus = 200;
            timelineStatus = 503;
            return fails(() => report('stop'), 'http_503');
        }).then(() => {
            const previousStops = stops;
            timelineStatus = 200;
            return report('stop').then(() => check(stops === previousStops,
                'retrying a failed final timeline does not release the successful cleanup twice'));
        }).then(() => source.resolve({ itemId: 'quality', positionTicks: '437000000', forceTranscode: true }, fixture.host))
        .then(result => {
            session = result;
            stopStatus = 503;
            return fails(() => report('stop'), 'http_503');
        }).then(() => {
            const previousTimelines = timelines;
            stopStatus = 200;
            return report('stop').then(() => check(timelines === previousTimelines,
                'retrying failed cleanup does not repeat an acknowledged stopped timeline'));
        });
}

// A paused play gives way to another device with a stop, and starts again when
// the viewer goes on. Plex keeps no place from a timeline without a duration.
function playedOnAfterStop() {
    step = 'played on after a stop';
    const fixture = server({
        ['GET ' + local + '/library/metadata/film']: { MediaContainer: { Metadata: [{ ratingKey: 'film', type: 'movie',
            duration: 100000, Media: [{ id: 1, bitrate: 5000, width: 1920, height: 1080, videoCodec: 'h264',
                Part: [{ id: 2, key: '/library/parts/2/file.mkv' }] }] }] } },
        ['GET ' + local + '/video/:/transcode/universal/decision']: { MediaContainer: { Metadata: [{ Media: [{ bitrate: 4000,
            Part: [{ decision: 'transcode', Stream: [{ streamType: 1, codec: 'h264', decision: 'transcode' }] }] }] }] } },
        ['GET ' + local + '/video/:/transcode/universal/stop']: {},
        ['GET ' + local + '/:/timeline']: {}
    });
    const source = createSource({ server: local, token: 'token', serverId: 'machine' }, { device: device });
    const last = () => fixture.calls.filter(call => call.path === '/:/timeline').pop().url;
    const run = forceTranscode => source.resolve({ itemId: 'film', positionTicks: '0', forceTranscode: forceTranscode },
        fixture.host).then(play => {
        const report = (event, seconds, transition) => source.report({ event: event, itemId: 'film',
            playSessionId: play.playSessionId, playMethod: play.playMethod, positionTicks: String(seconds * 10000000),
            transition: transition }, fixture.host);
        const dated = message => check(/[?&]duration=100000(&|$)/.test(last()) && /[?&]partID=2(&|$)/.test(last()), message);
        // Twice, as the other device can take over again.
        return [0, 1].reduce(done => done.then(() => report('stop', 45)).then(() => report('start', 12, 'restart')).then(() => {
            dated('the start after a stop carries the duration');
            return report('progress', 13);
        }).then(() => dated('so does its progress')), report('start', 0)).then(() => report('stop', 14)).then(() => {
            dated('and the last stop');
            check(last().indexOf('state=stopped') > 0 && last().indexOf('time=14000') > 0, 'which is sent again');
            return play;
        }).then(play => ({ play: play, report: report }));
    });
    return run(false).then(first => run(true).then(() => {
        // Only the latest plays are remembered.
        let later = Promise.resolve();
        for (let i = 0; i < 70; ++i)
            later = later.then(() => source.resolve({ itemId: 'film', positionTicks: '0' }, fixture.host)).then(play =>
                source.report({ event: 'stop', itemId: 'film', playSessionId: play.playSessionId, positionTicks: '0' }, fixture.host));
        return later.then(() => first.report('progress', 20)).then(() =>
            check(last().indexOf('duration=') < 0, 'old plays are forgotten'));
    }));
}

// The transcoder sends one audio track and draws embedded subtitles into the
// picture: the ones selected on the part, as Plex's own clients leave them.
function chosenTracks() {
    step = 'chosen tracks';
    const part = { id: 2, key: '/library/parts/2/file.mkv', Stream: [
        { id: 20, streamType: 1, index: 0, codec: 'hevc', height: 2160 },
        { id: 21, streamType: 2, index: 1, codec: 'eac3', languageCode: 'eng', selected: true, default: true },
        { id: 22, streamType: 2, index: 2, codec: 'ac3', languageCode: 'fre' },
        { id: 23, streamType: 3, index: 3, codec: 'pgs', languageCode: 'eng' },
        { id: 24, streamType: 3, key: '/library/streams/24', codec: 'srt', languageCode: 'fre' }] };
    let putStatus = 200;
    let videos = ['transcode']; // one for each decision, the last one for the rest
    let chosen = { audio: 21 };
    // The server takes a choice from the part, and says what it sends.
    const converted = call => {
        const video = videos.length > 1 ? videos.shift() : videos[0];
        const burns = /[?&]subtitles=burn(&|$)/.test(call.url);
        return respond({ MediaContainer: { Metadata: [{ Media: [{ bitrate: 4000, Part: [{ decision: 'transcode', Stream: [
            { streamType: 1, index: 0, codec: 'h264', height: 720, decision: video },
            { id: chosen.audio, streamType: 2, index: 1, codec: 'aac', decision: 'transcode' }]
            .concat(burns ? [{ id: chosen.subtitle, streamType: 3, decision: 'burn' }] : []) }] }] }] } });
    };
    const fixture = server({
        ['GET ' + local + '/library/metadata/film']: { MediaContainer: { Metadata: [{ ratingKey: 'film', type: 'movie',
            duration: 100000, Media: [{ id: 1, bitrate: 40000, height: 2160, Part: [part] }] }] } },
        ['PUT ' + local + '/library/parts/2']: call => {
            const id = name => Number((new RegExp('[?&]' + name + '=(\\d+)').exec(call.url) || [])[1]) || undefined;
            if (putStatus === 200)
                chosen = { audio: id('audioStreamID') || chosen.audio, subtitle: id('subtitleStreamID') };
            return respond({}, putStatus);
        },
        ['GET ' + local + '/video/:/transcode/universal/decision']: converted
    });
    const source = createSource({ server: local, token: 'token', serverId: 'machine' }, { device: device });
    const resolve = choice => {
        fixture.calls.length = 0;
        chosen = { audio: 21 };
        return source.resolve(Object.assign({ itemId: 'film', positionTicks: '0', maxBitrate: 4000000 }, choice), fixture.host);
    };
    const puts = () => fixture.calls.filter(call => call.method === 'PUT');
    const asked = name => {
        const decision = fixture.calls.find(call => call.path.endsWith('/decision'));
        const match = new RegExp('[?&]' + name + '=([^&]*)').exec(decision.url);
        return match ? match[1] : undefined;
    };
    return resolve({}).then(result => {
        check(!puts().length && asked('subtitles') === undefined, 'without a choice the server keeps its own');
        check(result.playMethod === 'Transcode' && result.streams.map(track => track.index).join() === '0,1,2,3,10000'
            && result.streams[0].codec === 'h264' && result.streams[2].language === 'fre',
            'a converted stream lists every track of the file, and the picture as converted');
        check(result.audioStreamIndex === 1 && result.subtitleStreamIndex === -1, 'and says which of them it has');
        check(result.streams[4].url === local + '/library/streams/24', 'the original sidecar keeps a usable address');
        return resolve({ audioStreamIndex: 2, subtitleStreamIndex: 3 });
    }).then(result => {
        check(puts().length === 1 && /[?&]audioStreamID=22(&|$)/.test(puts()[0].url)
            && /[?&]subtitleStreamID=23(&|$)/.test(puts()[0].url)
            && fixture.calls.indexOf(puts()[0]) < fixture.calls.findIndex(call => call.path.endsWith('/decision')),
            'the chosen tracks are selected on the part before the server decides');
        check(result.audioStreamIndex === 2 && result.subtitleStreamIndex === 3, 'and confirmed by what it decides');
        check(asked('subtitles') === 'burn' && result.url.indexOf('subtitles=burn') > 0, 'an embedded subtitle is drawn into the picture');
        return resolve({ audioStreamIndex: 1, subtitleStreamIndex: -1 });
    }).then(result => {
        check(!puts().length && asked('subtitles') === 'none' && result.url.indexOf('subtitles=none') > 0,
            'the track already selected and subtitles Off change nothing on the server');
        return resolve({ subtitleStreamIndex: 10000 });
    }).then(() => {
        check(!puts().length && asked('subtitles') === 'none', 'a subtitle file plays beside the stream, not in it');
        return resolve({ audioStreamIndex: 7 });
    }).then(() => {
        check(!puts().length, 'a track the file does not have is not asked for');
        return resolve({ audioStreamIndex: 2, maxBitrate: 1000000000 });
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && fixture.calls.length === 1, 'direct play selects nothing on the server');
        check(result.audioStreamIndex === undefined, 'or claims a track');
        // Copying the picture is preferred, but whether it is copied can change
        // from one decision to the next, and then the original plays.
        videos = ['copy', 'transcode'];
        return resolve({ audioStreamIndex: 2, maxBitrate: 100000000, preferRemux: true });
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && !puts().length,
            'a track is never selected on the server while the original may still play');
        videos = ['copy'];
        return resolve({ subtitleStreamIndex: 3, maxBitrate: 100000000, preferRemux: true });
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && !puts().length, 'nor for a subtitle the player draws itself');
        return resolve({ audioStreamIndex: 1, subtitleStreamIndex: -1, maxBitrate: 100000000, preferRemux: true });
    }).then(result => {
        check(result.playMethod === 'DirectStream' && !puts().length && result.audioStreamIndex === 1,
            'the track the server has selected already is still remuxed');
        videos = ['transcode'];
        delete part.Stream[3].id;
        return resolve({ subtitleStreamIndex: 3 });
    }).then(result => {
        check(!puts().length && asked('subtitles') === 'none', 'never burn a different subtitle when its ID is missing');
        part.Stream[3].id = 23;
        putStatus = 401;
        return fails(() => resolve({ audioStreamIndex: 2 }), 'http_401');
    }).then(() => {
        putStatus = 500;
        return resolve({ audioStreamIndex: 2, subtitleStreamIndex: 3 });
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.audioStreamIndex === 1 && result.subtitleStreamIndex === -1
            && result.url.indexOf('subtitles=none') > 0, 'a choice the server does not store never stops the film');
    });
}

// Which saved address a validated account settles on, when `slow` takes a
// third of a second to answer and the others answer at once.
function settles(server, list, slow) {
    const events = [];
    const now = Date.now;
    let clock = 0;
    Date.now = () => clock;
    const host = { device: device, capabilities: { accountActivation: true }, delay: () => new Promise(() => {}),
        emit: (type, payload) => events.push([type, payload]),
        http: url => {
            if (slow && url.indexOf(slow) === 0) clock += 300;
            return respond({ MediaContainer: { machineIdentifier: 'machine' } });
        } };
    const source = createSource({ server: server, serverId: 'machine', token: 'server-token', connections: connections(list) }, host);
    return source.activate({ reason: 'startup', lastUsed: true }, host).then(() => {
        const moved = events.filter(e => e[0] === 'configuration').pop();
        source.signOut();
        return moved ? moved[1] : { server: server };
    }).then(result => { Date.now = now; return result; }, error => { Date.now = now; throw error; });
}

function addressChoice() {
    const own = 'https://plex.example.com:443';
    const list = [{ uri: local, local: true }, { uri: remote, local: false }, { uri: own, local: false }];
    return settles(own, list, '').then(chosen => {
        check(chosen.server === local && chosen.serverAddress === 'Local · 10.0.0.2', 'a local address that answers as fast wins');
        return settles(local, list, local);
    }).then(chosen => {
        check(chosen.server === own && chosen.serverAddress === 'plex.example.com',
            "a slow local address (a VPN, say) loses to the owner's own address");
        return settles(remote, list.slice(1), '');
    }).then(chosen => check(chosen.server === own, "as fast as plex.direct, the owner's own address wins"));
}

function containerWatchedContracts() {
    step = 'container watched state and unplayed counts';
    const partial = item({ ratingKey: 's1', type: 'show', childCount: 3, leafCount: 40, viewedLeafCount: 28 });
    check(!partial.played && partial.unplayedCount === 12 && partial.childCount === 3,
        'show derives unplayedCount from leaf counts without altering childCount');
    const stringCounts = item({ ratingKey: 's2', type: 'show', leafCount: '10', viewedLeafCount: '4' });
    check(!stringCounts.played && stringCounts.unplayedCount === 6, 'string leaf counts are accepted');
    const done = item({ ratingKey: 's3', type: 'season', leafCount: 10, viewedLeafCount: 10 });
    check(done.played && done.unplayedCount === 0, 'fully watched season keeps tick and zero unplayedCount');
    const over = item({ ratingKey: 's4', type: 'show', leafCount: 10, viewedLeafCount: 12 });
    check(over.played && over.unplayedCount === 0, 'over-counted viewedLeafCount clamps unplayedCount at zero');
    const box = item({ ratingKey: 'c1', type: 'collection', leafCount: 5, viewedLeafCount: 2 });
    check(!box.played && box.unplayedCount === 3, 'collection with leaf counts reports unplayedCount');
    for (const type of ['show', 'season', 'collection', 'playlist', 'album', 'artist']) {
        const empty = item({ ratingKey: 'e-' + type, type: type, leafCount: 0, viewedLeafCount: 0, viewCount: 5 });
        check(!empty.played && empty.unplayedCount === undefined,
            'empty ' + type + ' never falls back to viewCount and omits unplayedCount');
        const missing = item({ ratingKey: 'm-' + type, type: type, viewCount: 5 });
        check(!missing.played && missing.unplayedCount === undefined,
            type + ' without leafCount never falls back to viewCount and omits unplayedCount');
    }
    for (const bad of [undefined, null, '', -1, 1.5, true]) {
        const unknown = item({ ratingKey: 'u1', type: 'show', leafCount: 10, viewedLeafCount: bad, viewCount: 3 });
        check(!unknown.played && unknown.unplayedCount === undefined,
            'missing or malformed viewedLeafCount leaves container unplayed and omits unplayedCount');
    }
    for (const type of ['movie', 'episode', 'clip', 'track']) {
        const watched = item({ ratingKey: 'l-' + type, type: type, viewCount: 1, leafCount: 0 });
        check(watched.played && watched.unplayedCount === undefined,
            type + ' keeps viewCount fallback and never emits unplayedCount');
        const unwatched = item({ ratingKey: 'lu-' + type, type: type, viewCount: 0 });
        check(!unwatched.played && unwatched.unplayedCount === undefined, type + ' with zero views stays unplayed');
    }
}

function abandonedStop() {
    const { pms, source } = account();
    return source.resolve({ itemId: '10', variantId: '100', positionTicks: '600000000', maxBitrate: 20000000,
        maxHeight: 1080, videoCodecs: ['h264'], restrictVideoCodecs: true }, pms.host).then(play => {
        const cancelled = Object.assign({}, pms.host, { http: () => new Promise(() => {}) });
        const stop = host => source.report({ event: 'stop', itemId: '10', playSessionId: play.playSessionId,
            playMethod: play.playMethod, positionTicks: '600000000' }, host);
        const timeout = Array.from({ length: 100 }).reduce(p => p.then(() => {}), Promise.resolve());
        return Promise.race([Promise.all([stop(cancelled), stop(pms.host)]),
            timeout.then(() => { throw new Error('stop still waits on the cancelled operation'); })]).then(() => {
            check(pms.calls.filter(call => call.path === '/:/timeline').length === 1, 'acknowledged timeline stays stopped');
            check(pms.calls.filter(call => call.path.endsWith('/universal/stop')).length === 1, 'retry cleans up the conversion');
            check(pms.calls.filter(call => call.path === '/:/timeline' || call.path.endsWith('/universal/stop'))
                .every(call => call.options.retry === false), 'shared stop requests forbid transport replay');
        });
    });
}

export function run() {
    step = 'connections';
    const ordered = connections([
        { uri: 'https://relay.plex.direct:8443', relay: true },
        { uri: remote, local: false },
        { uri: local, local: true, address: '10.0.0.2', port: 32400 }
    ]);
    check(ordered.map(c => c.uri).join(' ') === [local, 'http://10.0.0.2:32400', remote, 'https://relay.plex.direct:8443']
        .join(' '), 'local first, plain HTTP as a local fallback, relay last');
    check(ordered.map(c => c.label).join(' | ') === 'Local · 10.0.0.2 | Local · 10.0.0.2 (unencrypted) | Remote · 203.0.113.9 | Plex Relay',
        'plex.direct names read as the address they stand for');
    const owned = connections([{ uri: remote, local: false }, { uri: 'https://plex.example.com:443', local: false }]);
    check(owned[0].uri === 'https://plex.example.com:443' && owned[0].label === 'plex.example.com',
        "the owner's own address goes before plex.direct's");

    const { pms, source } = account();
    check(source.describe().artwork.indexOf(local + '/photo/:/transcode?width={width}') === 0
        && source.describe().artwork.indexOf('X-Plex-Token=server-token') > 0, 'artwork template');

    step = 'address choice';
    return addressChoice().then(() => {
        step = 'search';
        return source.search({ query: 'film', limit: 10 }, pms.host);
    }).then(page => {
        check(page.items.length === 4 && page.items[0].id === '10' && page.items[3].type === 'Episode',
            'hubs of media, in order; others dropped');
        const headers = pms.calls[0].options.headers;
        check(headers['X-Plex-Token'] === 'server-token' && headers['X-Plex-Client-Identifier'] === 'device-1'
            && headers.Accept === 'application/json', 'headers');
        const found = page.items[0];
        check(found.resumeTicks === '600000000' && found.runtimeTicks === '72000000000', 'milliseconds become ticks');
        check(found.favorite && !found.played && found.externalIds.Imdb === 'tt1' && found.externalIds.Tmdb === '42',
            'user state and external ids');
        check(page.items[1].externalIds.Imdb === 'tt1234567' && page.items[2].externalIds.Tvdb === '456',
            'legacy movie and show agent GUIDs retain database identities');
        const show = page.items[3];
        check(!show.externalIds.Tvdb, 'a legacy episode path never masquerades as its parent TVDb show');
        check(show.seriesId === '18' && show.seasonId === '19' && show.season === 0 && show.episode === 1
            && show.seriesPosterTag === '/poster' && show.thumbTag === '/still', 'episode shape, season zero kept');
        check(found.communityRating === 8.5 && found.variants[0].streams[0].frameRate === 23.976,
            'Plex decimal strings become finite numeric metadata at the source boundary');
        step = 'browse';
        return source.browse({ parentId: 'section:1', collectionType: 'movies', limit: 1, sortBy: 'DateCreated',
            sortOrder: 'Descending', filters: { genres: ['Drama'], filters: ['IsUnplayed'], years: ['2020'],
                is4K: true, isHdr: true } }, pms.host);
    }).then(page => {
        const url = pms.calls[pms.calls.length - 1].url;
        check(page.total === 3 && page.cursor === '1' && !page.exhausted, 'paging from totalSize');
        check(url.indexOf('genre=55') > 0 && url.indexOf('unwatched=1') > 0 && url.indexOf('year=2020') > 0
            && url.indexOf('sort=addedAt%3Adesc') > 0 && url.indexOf('type=1') > 0, 'filters and sort');
        check(url.indexOf('resolution=4k') > 0 && url.indexOf('hdr=1') > 0, '4K and HDR filters reach Plex');
        check(url.indexOf('X-Plex-Container-Start=0') > 0 && url.indexOf('X-Plex-Container-Size=1') > 0, 'page window');
        check(page.seekable === true, 'a section listing with a total is seekable');
        return source.browse({ parentId: 'section:1', limit: 1, offset: 2 }, pms.host);
    }).then(page => {
        const url = pms.calls[pms.calls.length - 1].url;
        check(url.indexOf('X-Plex-Container-Start=2') > 0 && page.exhausted, 'offset starts the page at that row');
        return fails(() => source.browse({ parentId: 'section:1', limit: 1, offset: -1 }, pms.host), 'invalid_cursor');
    }).then(() => source.browseIndex({ parentId: 'section:1', collectionType: 'movies',
        filters: { filters: ['IsUnplayed'] } }, pms.host)).then(index => {
        const url = pms.calls[pms.calls.length - 1].url;
        check(index.entries.length === 2 && index.entries[0].label === '#' && index.entries[1].count === 2,
            'first-character counts, empty letters dropped');
        check(url.indexOf('unwatched=1') > 0 && url.indexOf('type=1') > 0 && url.indexOf('sort=') < 0,
            'the index honours filters and ignores sort');
        return source.browse({ parentId: 'section:1', limit: 5, filters: { genres: ['Western'] } }, pms.host);
    }).then(() => {
        check(pms.calls[pms.calls.length - 1].url.indexOf('genre=-1') > 0, 'a genre the library lacks matches nothing');
        return source.libraries({}, pms.host);
    }).then(result => {
        check(result.items.length === 2 && result.items[0].id === 'section:1' && result.items[1].collectionType === 'tvshows',
            'libraries');
        const cancelledHost = Object.assign({}, pms.host, {
            http: () => Promise.reject(new Error('operation_cancelled'))
        });
        return Promise.all([source.resume({ limit: 1 }, cancelledHost), source.nextUp({ limit: 1 }, pms.host)]);
    }).then(([resume, next]) => {
        check(pms.calls.filter(c => c.path === '/library/onDeck').length === 1,
            'one pending deck request feeds both Home shelves');
        check(resume.items.length === 1 && resume.items[0].id === '10', 'resume is what is half watched');
        check(next.items.length === 1 && next.items[0].id === '20', 'next up is the next episode');
        return source.resume({ limit: 1 }, pms.host).then(() => {
            check(pms.calls.filter(c => c.path === '/library/onDeck').length === 2,
                'a later Home refresh fetches fresh deck data');
            step = 'details';
            return source.details({ itemId: '10' }, pms.host);
        });
    }).then(result => {
        const variants = result.item.variants;
        check(variants.length === 2 && variants[0].filename === 'Film.mkv' && variants[1].filename === 'Film.mp4',
            'only file names leave the server');
        check(JSON.stringify(result).indexOf('private') < 0 && variants[0].sizeBytes === undefined, 'no paths, no unsafe sizes');
        check(variants[1].sizeBytes === '9007199254740993', 'exact decimal file sizes survive beyond JS safe integers');
        check(variants[0].streams[0].rangeType === 'DOVI' && variants[0].streams[2].external, 'streams');
        check(result.item.people[0].id === '1/actor/7' && result.item.people[0].role === 'Lead', 'people');
        return fails(() => source.details({ itemId: '' }, pms.host), 'missing_id');
    }).then(() => {
        step = 'resolve';
        return source.resolve({ itemId: '10', variantId: '101', positionTicks: '0', maxBitrate: 0,
            videoPreviews: true, videoCodecs: ['h264'], restrictVideoCodecs: true }, pms.host);
    }).then(result => {
        check(result.playMethod === 'DirectPlay' && result.url === local + '/library/parts/1001/1/file.mp4?download=1'
            && result.variantId === '101', 'the edition asked for plays directly');
        check(result.streams[0].frameRate === 23.976, 'direct playback uses normalized numeric stream analysis');
        check(result.source.bitrate === 8000000 && result.source.height === 1080
            && result.source.sizeBytes === '9007199254740993' && result.source.runtimeTicks === '65000000000',
            'source demand belongs to the selected edition, not the first edition or movie');
        check(result.delivery.bitrate === 8000000 && result.delivery.sizeBytes === '9007199254740993'
            && result.delivery.runtimeTicks === '64000000000', 'direct delivery uses the resolved file part duration');
        const sidecar = result.streams.find(s => s.external);
        check(sidecar && sidecar.url === local + '/library/streams/12' && sidecar.index >= 10000,
            'a sidecar subtitle comes with its file on the server and an index of its own');
        check(result.headers['X-Plex-Token'] === 'server-token' && result.url.indexOf('server-token') < 0,
            'the token travels in a header');
        check(result.trickplay.format === 'bif'
            && result.trickplay.url === local + '/library/parts/1001/indexes/hd?interval=10000'
            && result.trickplay.headers['X-Plex-Token'] === 'server-token', 'the selected part prefers its advertised HD BIF');
        check(result.segments.length === 2 && result.segments[0].type === 'Intro' && result.segments[0].startTicks === '10000000'
            && result.segments[1].type === 'Outro', 'intro and credits markers');
        return source.resolve({ itemId: '10', variantId: '100', positionTicks: '600000000', maxBitrate: 20000000,
            videoPreviews: true, maxHeight: 1080, videoCodecs: ['h264'], restrictVideoCodecs: true }, pms.host);
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.url.indexOf(local + '/video/:/transcode/universal/start.m3u8?') === 0,
            'what this device cannot play is transcoded');
        check(String(result.conversionReasons) === 'bitrateLimit,resolution,videoCodec',
            'all known limits explain conversion');
        check(result.source.bitrate === 40000000 && result.source.height === 2160
            && result.source.sizeBytes === undefined && result.source.runtimeTicks === '71000000000',
            'transcoding retains selected original demand and omits its unsafe numeric file size');
        check(result.delivery.bitrate === 18000000 && result.delivery.sizeBytes === undefined
            && result.delivery.runtimeTicks === undefined, 'HLS uses negotiated bitrate without trusting original sizes or durations');
        check(result.url.indexOf('mediaIndex=0') > 0 && result.url.indexOf('offset=0&') > 0
            && result.url.indexOf('maxVideoBitrate=20000') > 0 && result.url.indexOf('videoResolution=1920x1080') > 0,
            'from the right edition and ceiling');
        check(result.timelineOriginTicks === undefined, 'HLS media zero is the beginning of the film');
        check(result.trickplay.format === 'bif'
            && result.trickplay.url === local + '/library/parts/1000/indexes/sd?interval=10000',
            'transcoding retains the selected original part index, not an output-part index');
        return fails(() => source.resolve({ itemId: '10', variantId: '999', positionTicks: '0' }, pms.host),
            'selected_variant_unavailable');
    }).then(() => {
        step = 'report';
        return source.report({ event: 'stop', itemId: '10', playSessionId: 's1', playMethod: 'Transcode',
            positionTicks: '600000000' }, pms.host);
    }).then(() => {
        const timeline = pms.calls.filter(c => c.path === '/:/timeline').pop();
        check(timeline.url.indexOf('state=stopped') > 0 && timeline.url.indexOf('time=60000') > 0, 'timeline');
        check(pms.calls[pms.calls.length - 1].path === '/video/:/transcode/universal/stop', 'the transcode stops');
        return fails(() => source.report({ event: 'bogus', itemId: '10' }, pms.host), 'invalid_report');
    }).then(() => {
        step = 'item actions';
        return source.runItemAction({ action: 'playlist', itemId: '10', itemType: 'Movie' }, pms.host);
    }).then(result => {
        check(result.pick && result.pick.playlistType === 'video', 'adding asks where first');
        return source.runItemAction({ action: 'playlist', itemId: '10', itemType: 'Movie', newName: 'Weekend' }, pms.host);
    }).then(result => {
        check(result.message === 'Added to Weekend' && decodeURIComponent(pms.calls[pms.calls.length - 1].url)
            .indexOf('uri=server://machine/com.plexapp.plugins.library/library/metadata/10') > 0, 'a new playlist');
        return source.targets({ kind: 'playlist', itemId: '10', playlistType: 'video' }, pms.host);
    }).then(page => {
        check(page.items.length === 1 && page.items[0].id === 'weekend' && !page.exhausted && page.cursor === '1',
            'authorized destination pages advance by their raw row count');
        return source.targets({ kind: 'playlist', itemId: '10', playlistType: 'video', cursor: page.cursor }, pms.host);
    }).then(page => {
        check(page.items.length === 0 && page.exhausted && page.cursor === null,
            'empty destination pages terminate even when the reported total is stale');
        return source.targets({ kind: 'playlist', itemId: '10', playlistType: 'video', cursor: '2' }, pms.host);
    }).then(page => {
        check(page.items.length === 0 && !page.exhausted && page.cursor === '3',
            'permission-filtered nonempty destination pages keep advancing');
        return source.runItemAction({ action: 'delete', itemId: '10' }, pms.host);
    }).then(result => {
        check(result.pick && result.pick.kind === 'confirm' && !pms.calls.some(c => c.method === 'DELETE'),
            'deleting asks first');
        return source.runItemAction({ action: 'delete', itemId: '10', confirmed: true }, pms.host);
    }).then(result => {
        check(result.changed, 'a confirmed delete reports a change');
        step = 'failover';
        const down = account([local]);
        return down.source.browse({ parentId: 'section:1', limit: 1 }, down.pms.host).then(page => {
            check(page.items.length === 1, 'an unreachable address falls back to the next');
            check(down.pms.events.some(e => e[0] === 'configuration' && e[1].server === remote), 'and remembers it');
            return down.source.browse({ parentId: 'section:1', limit: 1 }, down.pms.host);
        }).then(() => check(down.pms.calls[down.pms.calls.length - 1].origin === remote, 'and keeps using it'));
    }).then(() => {
        step = 'errors';
        return fails(() => source.libraries({}, { device: device, http: () => respond({}, 401) }), 'http_401');
    }).then(() => {
        step = 'sign in';
        const tv = server({
            'POST https://plex.tv/api/v2/pins': { id: 77, code: 'ABCD' },
            'GET https://plex.tv/api/v2/pins/77': { id: 77, authToken: 'user-token' },
            'GET https://plex.tv/api/v2/user': { id: 5, username: 'ann', title: 'Ann' },
            'GET https://plex.tv/api/v2/resources': [
                { name: 'Player', provides: 'player', clientIdentifier: 'p' },
                { name: 'Home', provides: 'server,player', clientIdentifier: 'machine', accessToken: 'server-token',
                    owned: true, connections: [{ uri: remote, local: false }, { uri: local, local: true }] },
                { name: 'Friend', provides: 'server', clientIdentifier: 'friend', accessToken: 'friend-token',
                    owned: false, sourceTitle: 'Bob', connections: [{ uri: 'https://friend.example:32400', local: false }] }],
            ['GET ' + remote + '/']: { MediaContainer: { machineIdentifier: 'machine' } },
            'GET https://friend.example:32400/': { MediaContainer: { machineIdentifier: 'friend' } }
        }, [local]);
        const login = createSource({}, { device: device, emit: tv.host.emit });
        return login.pinStart({}, tv.host).then(pin => {
            check(pin.id === '77' && pin.code === 'ABCD', 'a link code');
            return login.pinPoll({ id: pin.id }, tv.host);
        }).then(result => {
            check(result.user.id === '5' && result.user.name === 'Ann', 'the Plex user');
            check(result.servers.length === 2 && !('token' in result.servers[0])
                && result.servers[0].connections[0].uri === local, 'servers only, local address first, no credential in UI');
            check(result.servers[0].owned === true && result.servers[1].owned === false
                && result.servers[1].owner === 'Bob', 'whose server each one is, as a Plex app shows it');
            const resources = tv.calls.filter(c => c.path === '/api/v2/resources').pop();
            check(resources.options.headers['X-Plex-Token'] === 'user-token', 'plex.tv is asked with the user token');
            return login.connect({ serverId: result.servers[0].id }, tv.host);
        }).then(result => {
            check(result.account === '5@machine' && result.group === 'machine' && result.label === 'Ann'
                && result.detail === 'Home', 'account identity');
            const saved = tv.events.filter(event => event[0] === 'configuration').pop()[1];
            check(!('configuration' in result) && saved.server === remote && saved.token === 'server-token',
                'the address and resource credential that answered persist only through the private host event');
            // Another server from the same Plex sign-in, as a Plex app offers
            // it: no new link code, the account's servers straight away.
            const pins = tv.calls.filter(c => c.path.indexOf('/api/v2/pins') === 0).length;
            const more = createSource({ setupAccount: saved, setupContext: { purpose: 'addServer' } },
                { device: device, emit: tv.host.emit });
            return more.setupResume({}, tv.host).then(resumed => {
                check(!resumed.relink && resumed.servers.length === 2 && resumed.user.id === '5'
                    && tv.calls.filter(c => c.path.indexOf('/api/v2/pins') === 0).length === pins,
                    'an ordinary Plex account lists its servers again without a new code');
                return more.connect({ serverId: 'friend' }, tv.host);
            }).then(added => {
                check(added.account === '5@friend' && added.detail === 'Friend', 'the second server is its own account');
                const revoked = createSource({ setupAccount: saved }, {
                    device: device, emit: () => {} });
                return revoked.setupResume({}, { device: device, http: () => respond({}, 401) });
            }).then(revoked => check(revoked.relink === true, 'a revoked sign-in asks for a new code, not an error'));
        });
    }).then(() => {
        step = 'notifications';
        const events = [];
        let later = 0;
        const emit = (type, payload) => events.push([type, payload]);
        translate({ NotificationContainer: { type: 'timeline', TimelineEntry: [{ state: 1 }, { state: 5 }] } }, emit,
            () => later++);
        translate({ NotificationContainer: { type: 'timeline', TimelineEntry: [{ state: 1 }] } }, emit, () => later++);
        translate({ NotificationContainer: { type: 'playing', PlaySessionStateNotification: [
            { state: 'stopped', ratingKey: '10' }, { state: 'playing', ratingKey: '11' }] } }, emit, () => later++);
        check(later === 1, 'finished scans become one later change');
        check(events.length === 1 && events[0][1].itemId === '10', 'playback stopped elsewhere changes that item');
    }).then(previewContracts).then(chosenTracks).then(playbackFollowupContracts).then(downloadContracts).then(containerWatchedContracts).then(regressions)
        .then(capabilityAvailability).then(catalogue).then(relatedContracts).then(playQueue).then(remoteContracts).then(home).then(hardening).then(relay)
        .then(multiEpisode).then(reliability).then(watchState).then(music).then(abandonedStop).then(playedOnAfterStop);
}
