// SPDX-License-Identifier: MPL-2.0
// Plex for Spool: one source per Plex user and server.

import { asArray, collectionTypes, container, isRecord, item, itemRows, key as itemKey, milliseconds, page, pageWindow,
    ivaPath, partAvailable, partPath, plexFalse as isFalse, plexFlag as isTrue, records, resourcePath, segments, stream, ticks,
    trickplay } from './items.mjs';
import { http, json, transport } from './http.mjs';
import { connect } from './events.mjs';
import { playbackPlan } from './profile.mjs';
import { createPlayQueueReporter } from './play-queue.mjs';
import { createRemote } from './remote.mjs';
import { createHome } from './home.mjs';
import { createDownloads } from './download.mjs';

const plexTv = 'https://plex.tv';
const library = 'com.plexapp.plugins.library';

// Plex's own item type numbers, for listing one kind within a library.
const sectionTypes = { movies: 1, tvshows: 2, music: 9 };
const sorts = {
    SortName: 'titleSort', Random: 'random', CommunityRating: 'audienceRating', CriticRating: 'rating',
    DateCreated: 'addedAt', DateLastContentAdded: 'updatedAt', OfficialRating: 'contentRating',
    PremiereDate: 'originallyAvailableAt', PlayCount: 'viewCount', Runtime: 'duration', DatePlayed: 'lastViewedAt'
};
const searchTypeMap = {
    Movie: 'movie', Series: 'show', Episode: 'episode',
    MusicArtist: 'artist', MusicAlbum: 'album', Audio: 'track', BoxSet: 'collection'
};

function query(values) {
    return Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '')
        .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&');
}

function segment(value) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..')
        throw new Error('missing_id');
    return encodeURIComponent(value);
}

function start(args) {
    // A seekable listing may be asked for any row instead of continued.
    if (args.offset !== undefined && args.offset !== null && !args.cursor) {
        if (!Number.isSafeInteger(args.offset) || args.offset < 0)
            throw new Error('invalid_cursor');
        return args.offset;
    }
    return cursorOffset(args.cursor ? String(args.cursor) : '0');
}

function cursorOffset(cursor) {
    const offset = Number(cursor);
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(offset))
        throw new Error('invalid_cursor');
    return offset;
}

function section(id) {
    const match = /^section:(\d+)$/.exec(String(id || ''));
    return match ? match[1] : '';
}

function code(error) {
    return String((error && error.message) || error);
}

export function headers(device, token) {
    const result = {
        Accept: 'application/json', 'X-Plex-Product': 'Spool', 'X-Plex-Version': String(device.version || '0'),
        'X-Plex-Client-Identifier': String(device.id || 'spool'), 'X-Plex-Platform': String(device.platform || 'Spool'),
        'X-Plex-Device-Name': String(device.name || 'Spool')
    };
    if (token)
        result['X-Plex-Token'] = token;
    return result;
}

// Only use a reason the server reports as a constraint. Success messages
// can describe the output format or bitrate, and must never reach the UI.
const decisionReasons = [
    [/bitrate|bandwidth/i, 'bitrateLimit'], [/resolution/i, 'resolution'],
    [/video codec/i, 'videoCodec'], [/audio codec/i, 'audioCodec'],
    [/container/i, 'container'], [/burn.*subtitle|subtitle.*burn/i, 'subtitlesBurnedIn']
];

function conversionReasons(limits, decision) {
    const reasons = new Set(limits);
    for (const field of ['directPlayDecisionText', 'mdeDecisionText', 'generalDecisionText', 'transcodeDecisionText']) {
        const text = decision && decision[field];
        if (typeof text !== 'string' || !text.trim())
            continue;
        const constraint = /not (supported|available|enough)|cannot|unsupported|incompatible|exceed|too (high|many)|limit|insufficient|burn/i;
        const matches = constraint.test(text) ? decisionReasons.filter(([pattern]) => pattern.test(text)) : [];
        if (!matches.length)
            reasons.add('other');
        for (const [, name] of matches)
            reasons.add(name);
    }
    return reasons.size ? Array.from(reasons) : undefined;
}

// Local addresses, then ones the owner set up (a custom access URL), then
// plex.direct's remote ones, then Plex's relay. Advertised local addresses
// also get an HTTP fallback when the plex.direct certificate fails.
export function connections(list) {
    const sorted = records(list).filter(c => customAddress(c.uri))
        .map((c, i) => ({ i: i, uri: c.uri, local: isTrue(c.local) && !isTrue(c.relay), relay: isTrue(c.relay), address: c.address, port: c.port }))
        .sort((a, b) => rank(a) - rank(b) || a.i - b.i);
    const result = [];
    const add = (uri, local, relay) => {
        const normalized = customAddress(uri);
        if (!normalized || result.some(c => c.uri === normalized))
            return;
        const connection = { uri: normalized, local: local, label: addressLabel(normalized, local, relay) };
        if (relay)
            connection.relay = true;
        result.push(connection);
    };
    for (const c of sorted) {
        add(c.uri, c.local, c.relay);
        if (c.local && typeof c.address === 'string' && c.address && /^\d+$/.test(String(c.port))) {
            const address = c.address.indexOf(':') >= 0 && c.address[0] !== '[' ? '[' + c.address + ']' : c.address;
            add('http://' + address + ':' + c.port, true, false);
        }
    }
    return result;
}

// plex.direct names carry the server's IP address in their first label, so
// the dashed address is all a person needs to see of them.
function plexDirectAddress(host) {
    const match = /^([0-9a-f-]+)\.[0-9a-f]+\.plex\.direct$/i.exec(host);
    if (!match)
        return '';
    const parts = match[1].split('-');
    return parts.length === 4 ? parts.join('.') : parts.join(':');
}

function rank(c) {
    if (c.relay) return 3;
    if (c.local) return 0;
    const host = String(c.uri || '').replace(/^[a-z]+:\/\/|:\d+$/gi, '');
    return plexDirectAddress(host) || /^[\d.]+$|^\[/.test(host) ? 2 : 1;
}

// What a person can read: "plex.example.com", "Local · 192.168.1.5",
// "Remote · 203.0.113.9" or "Plex Relay", never a plex.direct name.
export function addressLabel(uri, local, relay) {
    if (relay)
        return 'Plex Relay';
    const match = /^(https?):\/\/([^/:]+|\[[^\]]+\])(?::(\d+))?$/i.exec(String(uri || ''));
    if (!match)
        return String(uri || '');
    const direct = plexDirectAddress(match[2]);
    const port = match[3] && ['80', '443', '32400'].indexOf(match[3]) < 0 ? ':' + match[3] : '';
    if (!direct && !/^[\d.]+$|^\[/.test(match[2]))
        return match[2] + port;
    const label = (local ? 'Local · ' : 'Remote · ') + (direct || match[2].replace(/^\[|\]$/g, '')) + port;
    return match[1].toLowerCase() === 'http' ? label + ' (unencrypted)' : label;
}

// An address the viewer typed for their server, such as a custom access URL
// plex.tv does not advertise. A bare host name is taken to mean HTTPS.
export function customAddress(text) {
    if (typeof text !== 'string') return '';
    let value = text.trim().replace(/\/+$/, '');
    if (!value)
        return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value))
        value = 'https://' + value;
    const match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(value);
    if (!match || match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535)) return '';
    return match[1].toLowerCase() + '://' + match[2].toLowerCase() + (match[3] ? ':' + Number(match[3]) : '');
}

export function createSource(configuration, sourceHost) {
    if ((configuration.server || configuration.serverId || configuration.homeFamilyId)
        && (!customAddress(configuration.server)
            || typeof configuration.token !== 'string' || !configuration.token))
        throw new Error('invalid_config');
    const device = sourceHost.device || {};
    let token = configuration.token || '';
    let activeAccountToken = configuration.activeAccountToken || '';
    const serverId = configuration.serverId || '';
    let known = records(configuration.connections).filter(c => customAddress(c.uri))
        .map(c => ({ uri: customAddress(c.uri), local: isTrue(c.local) && !isTrue(c.relay), relay: isTrue(c.relay),
            label: addressLabel(customAddress(c.uri), isTrue(c.local) && !isTrue(c.relay), isTrue(c.relay)) }));
    let server = customAddress(configuration.server);
    let owned = configuration.owned;
    const sessions = new Map();
    // Stopped plays, which can go on: Plex keeps no place from a timeline without a duration.
    const endedPlays = new Map();
    // Titles played to their end, with their view count from before.
    const finished = new Map();
    const pings = new Map();
    let reportingSession;
    let disconnect = null;
    const declared = ["search", "searchItemTypes", "browserDownload", "userState", "reporting", "segments", "streamQuality", "trickplay", "downloads", "downloadTranscode", "speedTest", "suggestions", "itemActions", "collectionEditing", "playbackQueueReporting", "remoteTargets", "httpMetadata", "originGrants", "accountActivation"];
    const negotiated = {};
    for (const id of declared) {
        if (sourceHost.capabilities && sourceHost.capabilities[id] === true)
            negotiated[id] = true;
    }
    if (!negotiated['httpMetadata'] || !negotiated['originGrants'])
        delete negotiated['remoteTargets'];
    const capabilities = Object.freeze(negotiated);
    if (configuration.homeProtected === true && !capabilities['accountActivation'])
        throw new Error('activation_host_required');
    if (configuration.homeFamilyId && !configuration.userId
        || configuration.homeProtected === true && !configuration.homeFamilyId)
        throw new Error('invalid_config');
    let active = !configuration.server || !capabilities['accountActivation'];
    let stopped = false;
    const denied = new Set();
    let policy = null;
    let setupLinked = null;
    let setupUser = null;
    let setupServers = [];
    let setupGeneration = 0;
    let setupPin = null;

    function checkSetup(generation) {
        if (stopped || generation !== setupGeneration) throw new Error('cancelled');
    }

    function setupResult(result, generation) {
        checkSetup(generation);
        setupUser = result.user;
        setupServers = result.servers || [];
        if (result.homeUsers) setupLinked = result.user;
        const publicUser = value => ({
            id: value.id, name: value.name, homeProtected: value.homeProtected === true,
            homeManaged: value.homeManaged === true, homeFamilyId: value.homeFamilyId || ''
        });
        const answer = {
            user: publicUser(result.user),
            servers: setupServers.map(value => ({ id: value.id, name: value.name, connections: value.connections,
                owned: isTrue(value.owned), owner: value.owner || '' }))
        };
        if (result.homeUsers) answer.homeUsers = result.homeUsers.map(publicUser);
        return answer;
    }

    function requireCapability(id) {
        if (capabilities[id] !== true)
            throw new Error('unsupported_capability');
    }

    function tv(host, method, path, parameters, userToken) {
        const suffix = query(parameters || {});
        return http(host, plexTv + path + (suffix ? '?' + suffix : ''), { method: method,
            headers: headers(device, userToken) }).then(json);
    }

    // Four probes at most share one four-second deadline. The address that
    // proves the server fastest wins; ones that answer nearly as fast go by
    // preference instead (local, then the owner's own address, plex.direct,
    // and earlier in the list), and the relay only when nothing else answers.
    // Once one answers, a slower address cannot win, so waiting stops soon after.
    function reach(host, candidates, accessToken, expectedId) {
        let settled = false;
        let next = 0;
        const results = [];
        let settle = null;
        const done = new Promise(resolve => { settle = resolve; });
        const near = fastest => fastest * 1.5 + 50;
        const deadlineMs = 4000;
        host.delay(deadlineMs).then(() => settle(), () => settle());
        function worker() {
            if (settled || stopped || next >= candidates.length) return Promise.resolve();
            const index = next++;
            const began = Date.now();
            return http(host, candidates[index].uri + '/', { headers: headers(device, accessToken) })
                .then(json).then(result => expectedId && container(result).machineIdentifier === expectedId
                    ? 'ok' : 'home_server_identity_mismatch', error => code(error))
                .then(result => {
                    if (settled) return null;
                    const ms = Math.max(0, Date.now() - began);
                    const first = result === 'ok' && !candidates[index].relay
                        && !results.some((r, i) => r && r.result === 'ok' && !candidates[i].relay);
                    results[index] = { result: result, ms: ms };
                    if (first) {
                        const wait = Math.min(deadlineMs, Math.round(near(ms) - ms));
                        host.delay(wait).then(() => settle(), () => settle());
                    }
                    return worker();
                });
        }
        Promise.all(candidates.slice(0, 4).map(() => worker())).then(() => settle(), () => settle());
        return done.then(() => {
            settled = true;
            if (stopped) throw new Error('cancelled');
            const answered = candidates.map((c, i) => ({ c: c, i: i, r: results[i] })).filter(x => x.r && x.r.result === 'ok');
            const direct = answered.filter(x => !x.c.relay);
            const pool = direct.length ? direct : answered;
            if (pool.length) {
                const fastest = Math.min.apply(null, pool.map(x => x.r.ms));
                return pool.filter(x => x.r.ms <= near(fastest)).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)[0].c;
            }
            const codes = results.map(r => r && r.result);
            for (const failure of ['operation_cancelled', 'action_cancelled', 'cancelled', 'http_401', 'http_403']) {
                if (codes.includes(failure)) throw new Error(failure);
            }
            if (codes.indexOf('home_server_identity_mismatch') >= 0) throw new Error('home_server_identity_mismatch');
            if (codes.includes('origin_denied') || codes.includes('request_denied')) throw new Error('origin_denied');
            const responseError = codes.find(value => value === 'invalid_json' || value === 'invalid_response'
                || value === 'request_failed' || /^http_[1-5]\d\d$/.test(value));
            if (responseError) throw new Error(responseError);
            throw new Error('network_error');
        });
    }

    // The address that last answered first, with what plex.tv said of it.
    function savedCandidates() {
        const candidates = [Object.assign({}, known.find(c => c.uri === server) || {}, { uri: server })];
        for (const c of known) {
            if (c.uri && !candidates.some(seen => seen.uri === c.uri))
                candidates.push(c);
        }
        return candidates;
    }

    function labelOf(uri) {
        const saved = known.find(c => c.uri === uri);
        return saved && saved.label || addressLabel(uri, Boolean(saved && saved.local), Boolean(saved && saved.relay));
    }

    function closeSocket() {
        if (!disconnect) return;
        disconnect();
        disconnect = null;
    }

    function useServer(base) {
        if (server === base)
            return;
        server = base;
        sourceHost.emit('configuration', { server: base, serverAddress: labelOf(base) });
        if (disconnect) {
            closeSocket();
            openSocket();
        }
    }

    // A server that stops answering at one address is looked for at the others
    // it was signed in with, and the one that answers is remembered. Only reads
    // are repeated; a mutation may already have been applied. `address` asks a
    // transcode decision, which is never repeated, at the address it was planned for.
    function request(host, method, path, parameters, address) {
        if (!active || stopped) throw new Error('account_locked');
        openSocket();
        const suffix = query(parameters || {});
        const original = address || server;
        const credential = token;
        function checkCurrent() {
            if (stopped || credential !== token) throw new Error('cancelled');
        }
        // Some PMS writes use GET. Neither the transport nor address failover
        // may repeat a timeline, watched event or conversion request.
        const retry = method === 'GET' && !path.startsWith('/:/') && path !== '/security/token'
            && !/\/(decision|stop|ping)$/.test(path);
        const send = base => http(host, base + path + (suffix ? '?' + suffix : ''),
            { method: method, headers: headers(device, credential), retry: retry }).then(result => {
            checkCurrent();
            return json(result);
        });
        return send(original).catch(error => {
            checkCurrent();
            if (!retry
                || !['network_error', 'http_502', 'http_503', 'http_504', 'origin_denied'].includes(code(error))
                || known.length === 0 || !serverId)
                throw error;
            if (server !== original) return send(server);
            const others = savedCandidates().filter(c => c.uri !== original);
            return reach(host, others, credential, serverId).then(chosen => {
                checkCurrent();
                if (server === original) useServer(chosen.uri);
                return send(server);
            }, failure => {
                checkCurrent();
                if (server !== original) return send(server);
                if (['http_401', 'operation_cancelled', 'action_cancelled', 'cancelled'].includes(code(failure))) throw failure;
                throw error;
            });
        });
    }

    // Another read can move the account to a different address at any await, so
    // a plan, its decision and its URLs all use the one address it was made for.
    function isLocal(address) {
        return known.some(c => c.uri === address && c.local);
    }

    function isRelay(address) {
        return known.some(c => c.uri === address && c.relay);
    }

    // The direct address to download from. Plex does not allow downloads over its
    // relay. The relay may have been chosen a while ago, so look for a direct
    // address again before refusing.
    function directServer(host) {
        if (!isRelay(server)) return Promise.resolve(server);
        const credential = token;
        function checkCurrent() {
            if (stopped || credential !== token) throw new Error('cancelled');
        }
        return reach(host, savedCandidates().filter(c => !c.relay), credential, serverId).then(chosen => {
            checkCurrent();
            if (isRelay(server)) useServer(chosen.uri);
            return server;
        }, failure => {
            checkCurrent();
            if (['operation_cancelled', 'action_cancelled', 'cancelled'].includes(code(failure))) throw failure;
            // Another read or download may have found a direct address meanwhile.
            if (!isRelay(server)) return server;
            // Even a 401 is only this address's answer: the account was just
            // read through the relay, so it must not ask for a new sign-in.
            if (host.isLogEnabled('debug')) host.log('debug', 'Plex download refused: only the relay answers', {});
            throw new Error('download_over_relay');
        });
    }

    function validateSavedServer(host) {
        if (!server || !serverId || !token) throw new Error('invalid_config');
        return reach(host, savedCandidates(), token, serverId).then(chosen => useServer(chosen.uri));
    }

    // Plex's raw-file route is a download endpoint. Without this switch some
    // servers return 500 even though the authenticated part is accessible.
    function partUrl(key, address) {
        const resource = partPath(key);
        if (!resource) throw new Error('selected_part_unavailable');
        const path = /[?&]download=/.test(resource) ? resource.replace(/([?&])download=[^&]*/, '$1download=1')
            : resource + (resource.indexOf('?') < 0 ? '?' : '&') + 'download=1';
        return address + path;
    }
    const metadata = id => '/library/metadata/' + segment(id);
    const downloads = createDownloads({ request: request, policy: accountPolicy, metadata: id => metadata(id),
        browserPart: (host, key, address) => {
            const url = partUrl(key, address);
            return request(host, 'GET', '/security/token', { type: 'delegation', scope: 'all' }, address).catch(error => {
                // No ticket for this user is not an expired sign-in: a bare 401 would sign the account out.
                if (/^http_(400|401|403|404|405|501)$/.test(code(error))) throw new Error('download_unavailable');
                throw error;
            }).then(answer => {
                const ticket = container(answer).token;
                if (!ticket || typeof ticket !== 'string' || [token, activeAccountToken, configuration.linkedAccountToken].includes(ticket))
                    throw new Error('download_unavailable');
                // The ticket opens everything this user may see, for up to 48 hours or until the server restarts.
                return { url: url + '&' + query({ 'X-Plex-Token': ticket }), signedIn: true };
            });
        },
        partUrl: partUrl, query: query, directServer: directServer, headers: () => headers(device, token),
        deviceId: String(device.id || 'spool'), local: isLocal });

    const queueReporter = createPlayQueueReporter({ host: sourceHost,
        request: (method, path, parameters) => request(sourceHost, method, path, parameters),
        baseUrlLength: () => server.length });
    const makeRemote = () => createRemote({ host: sourceHost, capabilities: capabilities, request: request, tv: tv,
        server: () => server, serverId: serverId, token: token,
        activeAccountToken: activeAccountToken,
        linkedAccountToken: configuration.linkedAccountToken || '' });
    let remote = makeRemote();
    // A part's tracks beside their raw records, numbered as resolve and report
    // name them. A subtitle file has no index in the part and gets one of its own.
    function tracks(part, address) {
        const rows = records(part.Stream).map(raw => ({ raw: raw, value: stream(raw) }));
        const embedded = new Set(rows.filter(row => !row.value.external).map(row => row.value.index));
        let sidecarIndex = 10000;
        return rows.filter(({ raw, value }) => {
            if (!value.external) return value.type;
            const path = resourcePath(raw.key, /^\/library\/streams\/\d+(?:\.[a-z0-9]{1,12})?$/i);
            if (!path) return false;
            while (embedded.has(sidecarIndex)) ++sidecarIndex;
            value.index = sidecarIndex++;
            value.url = address + path;
            return true;
        });
    }

    function serverResources(resources) {
        const seen = new Set();
        if (!Array.isArray(resources)) throw new Error('invalid_response');
        return records(resources)
            .filter(r => {
                if (!r || typeof r.clientIdentifier !== 'string' || !r.clientIdentifier || seen.has(r.clientIdentifier)
                        || !String(r.provides || '').split(',').map(value => value.trim()).includes('server')
                        || typeof r.accessToken !== 'string' || !r.accessToken) return false;
                seen.add(r.clientIdentifier);
                return true;
            })
            .map(r => ({ id: r.clientIdentifier, name: r.name || '', token: r.accessToken,
                connections: connections(r.connections), owned: r.owned,
                owner: typeof r.sourceTitle === 'string' ? r.sourceTitle : '' }));
    }
    function openSocket() {
        if (server && token && sourceHost.socket && !disconnect && !stopped)
            disconnect = connect(sourceHost, server.replace(/^http/i, 'ws') + '/:/websockets/notifications',
                headers(device, token));
    }
    const home = createHome({ configuration: configuration, capabilities: capabilities, tv: tv,
        headers: value => headers(device, value), servers: serverResources, activeAccountToken: () => activeAccountToken,
        emit: (event, value) => sourceHost.emit(event, value),
        refreshServer: (host, target, activeToken) => {
            // Resource refresh does not silently grant newly advertised origins,
            // and keeps the ones already approved even when plex.tv does not
            // list them, such as a typed custom access URL. The address that
            // last answered goes first, then plex.tv's local, remote, relay order.
            const approved = savedCandidates();
            const candidates = approved.slice(0, 1);
            for (const c of target.connections.concat(approved)) {
                if (approved.some(seen => seen.uri === c.uri) && !candidates.some(seen => seen.uri === c.uri))
                    candidates.push(c);
            }
            return reach(host, candidates, target.token, serverId).then(chosen => {
                if (server !== chosen.uri || token !== target.token) closeSocket();
                server = chosen.uri;
                token = target.token;
                known = candidates;
                activeAccountToken = activeToken;
                owned = target.owned;
                policy = null;
                denied.clear();
                sourceHost.emit('configuration', { server: server, serverAddress: labelOf(server), connections: known,
                    token: token, activeAccountToken: activeToken, owned: target.owned });
            });
        } });

    function list(host, path, args, parameters, readPage = page) {
        const first = start(args);
        const limit = Math.min(Math.max(args.limit || 72, 1), 100);
        return request(host, 'GET', path, Object.assign({ includeGuids: 1 }, parameters || {},
            { 'X-Plex-Container-Start': first, 'X-Plex-Container-Size': limit }))
            .then(result => readPage(result, first, limit));
    }

    function playableMedia(media, allowIva) {
        return isRecord(media) && itemKey(media.id) !== undefined
            && asArray(media.Part).length === 1 && partAvailable(media.Part[0], allowIva);
    }

    function all(host, path, parameters) {
        return request(host, 'GET', path, parameters).then(result => page(result, 0, Number.MAX_SAFE_INTEGER));
    }

    let pendingDeck = null;
    function onDeck() {
        if (!active || stopped) throw new Error('account_locked');
        if (!pendingDeck)
            pendingDeck = all(sourceHost, '/library/onDeck').then(result => {
                pendingDeck = null;
                return result;
            }, error => {
                pendingDeck = null;
                throw error;
            });
        return pendingDeck;
    }

    const uri = id => 'server://' + serverId + '/' + library + '/library/metadata/' + id;

    function accountPolicy(host) {
        if (!policy)
            policy = request(sourceHost.http ? sourceHost : host, 'GET', '/').then(container).catch(error => {
                policy = null;
                throw error;
            });
        return policy;
    }

    function writable(raw) {
        return !isTrue(raw.smart) && !isTrue(raw.radio) && !isTrue(raw.readOnly) && !isFalse(raw.canEdit)
            && !isFalse(raw.canEditItems);
    }

    function mutation(host, method, path, parameters, permissionKey) {
        if (denied.has(permissionKey))
            throw new Error('permission_denied');
        return request(host, method, path, parameters).catch(error => {
            if (code(error) === 'http_403') {
                policy = null;
                denied.add(permissionKey);
                throw new Error('permission_denied');
            }
            throw error;
        });
    }

    function rawItem(host, id) {
        return request(host, 'GET', metadata(id)).catch(error => {
            if (code(error) !== 'http_404')
                throw error;
            return request(host, 'GET', '/playlists/' + segment(id));
        }).then(result => {
            const raw = records(itemRows(result)).find(row => itemKey(row.ratingKey) === id);
            if (!raw)
                throw new Error('http_404');
            return raw;
        });
    }

    function metadataRow(result, id) {
        return records(container(result).Metadata).find(row => itemKey(row.ratingKey) === id);
    }

    function directories(result) {
        return records(container(result).Directory).filter(row => /^\d+$/.test(itemKey(row.key) || ''));
    }

    function collectionState(host, id) {
        return rawItem(host, id).then(raw => {
            if (raw.type !== 'playlist' && raw.type !== 'collection')
                throw new Error('collection_unavailable');
            const playlist = raw.type === 'playlist';
            const editable = writable(raw) && !denied.has('edit:' + id)
                && (playlist || !isFalse(owned));
            const ordered = playlist || Number(raw.collectionSort) === 2;
            return { raw: raw, path: playlist ? '/playlists/' + segment(id)
                : '/library/collections/' + segment(id), playlist: playlist,
            info: { ordered: ordered, removable: editable, moveMode: editable && ordered ? 'after' : 'none' } };
        });
    }

    function ensureEditable(state) {
        if (!state.info.removable)
            throw new Error('permission_denied');
    }

    const collectionItemTypes = { movie: 1, show: 2, season: 3, episode: 4, artist: 8, album: 9, track: 10 };

    function actionPolicy(host, args) {
        return Promise.all([rawItem(host, args.itemId), accountPolicy(host)]).then(([raw, account]) => {
            const collection = raw.type === 'collection';
            const playlist = raw.type === 'playlist';
            const manageCollections = !isFalse(owned);
            const deleteAllowed = !isFalse(raw.canDelete) && !isTrue(raw.readOnly) && !isTrue(raw.smart) && !isTrue(raw.radio)
                && (playlist || !isFalse(owned) && !isFalse(account.allowMediaDeletion));
            const actions = [];
            if (['movie', 'episode', 'track', 'album', 'clip'].indexOf(raw.type) >= 0
                && !denied.has('playlist'))
                actions.push({ id: 'playlist', label: 'Add to playlist', icon: 'playlist_add' });
            if (capabilities['itemActions'] === true && manageCollections) {
                if (collectionItemTypes[raw.type] && raw.librarySectionID !== undefined && !denied.has('collection'))
                    actions.push({ id: 'collection', label: 'Add to collection', icon: 'library_add' });
                if (collection && raw.librarySectionID !== undefined && writable(raw) && !denied.has('edit:' + args.itemId)) {
                    actions.push({ id: 'renameCollection', label: 'Rename collection', icon: 'edit' });
                    actions.push({ id: 'collectionSort', label: 'Collection order', icon: 'sort' });
                }
            }
            if (deleteAllowed && !denied.has('delete:' + args.itemId))
                actions.push({ id: 'delete', label: 'Delete from server', icon: 'delete' });
            return { actions: actions, raw: raw };
        });
    }

    // Genres filter by tag id, which is per library. Every genre of every
    // concurrent read shares one request per library, made on the source's
    // host so that one cancelled operation cannot fail the others; a failure
    // is dropped so the next read asks again. The list is kept after that:
    // routine library activity does not change it.
    const genreLists = {};
    function genreId(key, name) {
        if (!genreLists[key])
            genreLists[key] = request(sourceHost, 'GET', '/library/sections/' + key + '/genre').then(
                result => records(container(result).Directory), error => {
                    delete genreLists[key];
                    throw error;
                });
        return genreLists[key].then(genres => {
            const found = genres.find(g => String(g.title).toLowerCase() === String(name).toLowerCase());
            return found ? found.key : undefined;
        });
    }

    function sectionParameters(key, args) {
        const filters = args.filters || {};
        const status = filters.filters || [];
        const parameters = {
            type: sectionTypes[args.collectionType],
            sort: (sorts[args.sortBy] || 'titleSort') + (args.sortOrder === 'Descending' ? ':desc' : ''),
            studio: args.studio, year: (filters.years || []).join(','),
            contentRating: (filters.officialRatings || []).join(','),
            unwatched: status.indexOf('IsUnplayed') >= 0 ? 1 : status.indexOf('IsPlayed') >= 0 ? 0 : undefined,
            inProgress: status.indexOf('IsResumable') >= 0 ? 1 : undefined,
            resolution: filters.is4K ? '4k' : undefined,
            hdr: filters.isHdr ? 1 : undefined
        };
        const genres = (filters.genres || []).concat(args.genre ? [args.genre] : []);
        if (genres.length === 0)
            return Promise.resolve(parameters);
        return Promise.all(genres.map(name => genreId(key, name))).then(ids => {
            // A genre this library does not have matches nothing in it.
            parameters.genre = ids.every(Boolean) ? ids.join(',') : '-1';
            return parameters;
        });
    }

    if (active) openSocket();

    const source = {
        describe: () => {
            const description = { capabilities: capabilities };
            if (home.activation) description.activation = home.activation;
            if (active && server && token)
                description.artwork = server + '/photo/:/transcode?width={width}&height=4320&minSize=0&upscale=0&url={tag}&X-Plex-Token='
                    + encodeURIComponent(token);
            return description;
        },
        activate: (args, host) => home.activate(args, host)
            .then(result => !result.pick && !home.activation
                ? validateSavedServer(host).then(() => result) : result).then(result => {
            if (!result.pick) {
                if (stopped) throw new Error('cancelled');
                active = true;
                remote.stop();
                remote = makeRemote();
            }
            return result;
        }).catch(error => {
            if (['home_identity_mismatch', 'home_server_identity_mismatch'].includes(code(error)))
                throw new Error('auth_required');
            throw error;
        }),
        homeSelect: (args, host) => {
            if (!setupLinked) throw new Error('home_relink_required');
            const generation = ++setupGeneration;
            setupUser = null;
            setupServers = [];
            return home.select({ user: setupLinked, userId: args.userId, pin: args.pin }, host).then(result => {
                const answer = setupResult(result, generation);
                // Asked with the PIN: skip it when Spool next starts as this user.
                setupUser.rememberPin = args.remember === true && setupUser.homeProtected && !setupUser.homeManaged;
                return answer;
            });
        },
        homeSettings: home.settings,
        homeAutomaticSignIn: home.setAutomatic,
        remoteTargets: (args, host) => remote.remoteTargets(args, host),
        remoteConnect: (args, host) => remote.remoteConnect(args, host),
        remoteState: (args, host) => remote.remoteState(args, host),
        remoteQueue: (args, host) => remote.remoteQueue(args, host),
        remoteCommand: (args, host) => remote.remoteCommand(args, host),
        remoteControls: (args, host) => remote.remoteControls(args, host),
        remoteControl: (args, host) => remote.remoteControl(args, host),

        // Sign-in: a code linked at plex.tv/link, then one of the account's
        // servers. These run before the account exists.
        setupCancel: () => {
            ++setupGeneration;
            setupPin = '';
            return {};
        },
        // Adding a profile or another server reuses the plex.tv sign-in of an
        // account already in Spool, as a Plex app lists the account's other
        // servers without asking for a new link code.
        setupResume: (args, host) => {
            const saved = configuration.setupAccount;
            if (!saved || !saved.linkedAccountToken)
                return { relink: true };
            const generation = ++setupGeneration;
            setupPin = '';
            setupLinked = null;
            setupUser = null;
            setupServers = [];
            return tv(host, 'GET', '/api/v2/user', {}, saved.linkedAccountToken)
                .then(profile => {
                    checkSetup(generation);
                    return home.linked(host, profile, saved.linkedAccountToken);
                })
                .then(result => {
                    if (saved.homeFamilyId && result.user.homeFamilyId !== saved.homeFamilyId)
                        throw new Error('home_identity_mismatch');
                    return setupResult(result, generation);
                }, error => {
                    // A revoked sign-in is not an error to show; link again.
                    checkSetup(generation);
                    if (['http_401', 'http_403'].includes(code(error))) return { relink: true };
                    throw error;
                });
        },
        pinStart: (args, host) => {
            const generation = ++setupGeneration;
            setupPin = '';
            setupLinked = null;
            setupUser = null;
            setupServers = [];
            return tv(host, 'POST', '/api/v2/pins', { strong: false })
                .then(pin => {
                    checkSetup(generation);
                    const id = itemKey(pin.id);
                    if (!id || !/^\d+$/.test(id) || typeof pin.code !== 'string' || !/^[a-z0-9]{1,16}$/i.test(pin.code))
                        throw new Error('invalid_pin_response');
                    setupPin = id;
                    return { id: id, code: pin.code };
                }, error => {
                    checkSetup(generation);
                    throw error;
                });
        },
        pinPoll: (args, host) => {
            const generation = setupGeneration;
            const id = itemKey(args.id);
            if (!id || !/^\d+$/.test(id)) throw new Error('invalid_pin');
            if (setupPin !== null && setupPin !== id) throw new Error('cancelled');
            return tv(host, 'GET', '/api/v2/pins/' + id).then(pin => {
                checkSetup(generation);
                if (!isRecord(pin) || pin.id !== undefined && itemKey(pin.id) !== id)
                    throw new Error('invalid_pin_response');
                if (pin.authToken === undefined || pin.authToken === null || pin.authToken === '') return { pending: true };
                if (typeof pin.authToken !== 'string') throw new Error('invalid_pin_response');
                return tv(host, 'GET', '/api/v2/user', {}, pin.authToken)
                    .then(user => {
                        checkSetup(generation);
                        return home.linked(host, user, pin.authToken);
                    })
                    .then(result => setupResult(result, generation));
            }, error => {
                checkSetup(generation);
                if (['http_404', 'http_410'].includes(code(error))) throw new Error('pin_expired');
                throw error;
            });
        },
        // Which server answers at a typed address. Plex serves its identity
        // without a token, so this names the server before trusting it.
        identify: (args, host) => {
            const address = customAddress(args.address);
            if (!address)
                throw new Error('invalid_address');
            return http(host, address + '/identity', { headers: headers(device) }).then(json)
                .then(result => {
                    const id = container(result).machineIdentifier;
                    if (typeof id !== 'string' || !id) throw new Error('address_unreachable');
                    return { address: address, id: id };
                });
        },
        // The authenticated root both verifies the token and checks that an
        // advertised address still belongs to the selected server.
        connect: (args, host) => {
            const target = setupServers.find(value => value.id === args.serverId);
            const user = setupUser;
            if (!target || !user) throw new Error('invalid_config');
            const previous = configuration.setupAccount;
            if (configuration.setupContext && configuration.setupContext.purpose === 'reconnect'
                    && previous && (user.id !== String(previous.userId) || target.id !== previous.serverId))
                throw new Error('account_mismatch');
            const generation = setupGeneration;
            // A typed address is tried first and kept with the advertised ones;
            // like them, it must prove it is the chosen server below.
            const typed = customAddress(args.address);
            if (args.address && !typed) throw new Error('invalid_address');
            const candidates = (typed ? [{ uri: typed, local: false, label: addressLabel(typed, false, false) }] : [])
                .concat(target.connections.filter(c => c.uri !== typed && (!Array.isArray(args.approved) || args.approved.includes(c.uri))));
            if (!candidates.length && target.connections.length) throw new Error('origin_denied');
            return reach(host, candidates, target.token, target.id).then(chosen => {
                checkSetup(generation);
                sourceHost.emit('configuration', Object.assign(user.rememberPin ? { homeAutomaticSignIn: true } : {}, {
                    server: chosen.uri, serverAddress: chosen.label || addressLabel(chosen.uri, chosen.local, chosen.relay),
                    connections: candidates, token: target.token,
                    serverId: target.id, serverName: target.name || '', userId: user.id, userName: user.name || '',
                    owned: target.owned, activeAccountToken: user.activeAccountToken || '',
                    linkedAccountToken: user.linkedAccountToken || '',
                    homeFamilyId: user.homeFamilyId || '', homeProtected: user.homeProtected === true,
                    homeManaged: user.homeManaged === true
                }));
                return { account: user.id + '@' + target.id, group: target.id,
                    label: user.name || '', detail: target.name || '' };
            }).catch(error => {
                if (['http_401', 'http_403', 'origin_denied', 'cancelled', 'operation_cancelled', 'action_cancelled']
                    .includes(code(error))) throw error;
                throw new Error('server_unreachable');
            });
        },

        libraries: (args, host) => request(host, 'GET', '/library/sections').then(result => ({
            items: directories(result).map(d => ({ id: 'section:' + d.key, title: d.title || '',
                collectionType: collectionTypes[d.type] || '' }))
        })),
        browse: (args, host) => {
            if (args.parentType === 'Playlist')
                return list(host, '/playlists/' + segment(args.parentId) + '/items', args);
            const key = section(args.parentId);
            if (args.parentId && !key)
                return list(host, metadata(args.parentId) + '/children', args);
            // One section is positional: Spool may fetch only the rows on screen.
            if (key)
                return sectionParameters(key, args)
                    .then(parameters => list(host, '/library/sections/' + key + '/all', args, parameters,
                        (result, first, limit) => page(result, first, limit, true)));
            // Continue across section boundaries instead of dropping every item
            // after the first page of each library.
            const match = /^(\d+):(\d+)$/.exec(String(args.cursor || '0:0'));
            if (!match)
                throw new Error('invalid_cursor');
            const sectionIndex = cursorOffset(match[1]);
            const offset = cursorOffset(match[2]);
            return request(host, 'GET', '/library/sections').then(result => {
                const wanted = directories(result)
                    .filter(d => !args.collectionType || collectionTypes[d.type] === args.collectionType);
                const limit = Math.min(Math.max(args.limit || 72, 1), 100);
                const rows = [];
                function collect(index, offset) {
                    if (index >= wanted.length)
                        return { items: rows, cursor: null, exhausted: true };
                    return sectionParameters(String(wanted[index].key), args).then(parameters =>
                        list(host, '/library/sections/' + wanted[index].key + '/all',
                            { cursor: String(offset), limit: limit - rows.length }, parameters)).then(p => {
                        for (const row of p.items) rows.push(row);
                        const nextIndex = p.exhausted ? index + 1 : index;
                        const nextOffset = p.exhausted ? 0 : Number(p.cursor);
                        if (rows.length >= limit || !p.exhausted && p.items.length === 0)
                            return { items: rows, cursor: nextIndex < wanted.length ? nextIndex + ':' + nextOffset : null,
                                exhausted: nextIndex >= wanted.length };
                        return collect(nextIndex, nextOffset);
                    });
                }
                return collect(sectionIndex, offset);
            });
        },
        // Plex counts a section's titles by first character itself, honouring
        // the same filters, which makes the letter rail exact in one request.
        browseIndex: (args, host) => {
            const key = section(args.parentId);
            if (!key)
                return { entries: [] };
            return sectionParameters(key, args).then(parameters => {
                delete parameters.sort;
                return request(host, 'GET', '/library/sections/' + key + '/firstCharacter', parameters);
            }).then(result => ({
                entries: records(container(result).Directory).map(d => ({ label: String(d.title || d.key || ''),
                    count: Number(d.size) || 0 })).filter(entry => entry.label && entry.count > 0)
            }));
        },
        items: (args, host) => (args.ids || []).length === 0 ? { items: [], cursor: null, exhausted: true }
            : all(host, '/library/metadata/' + args.ids.map(id => segment(String(id))).join(',')),
        search: (args, host) => {
            const limit = Math.min(Math.max(args.limit || 40, 1), 301);
            const types = Object.keys(searchTypeMap).filter(type =>
                (!args.includeItemTypes || args.includeItemTypes.includes(type)) && !(args.excludeItemTypes || []).includes(type));
            if (!types.length || !args.query) return Promise.resolve({ items: [], cursor: null, exhausted: true });
            // The operation owns its HTTP request so typing on cancels it, even when the same text is typed again.
            return request(host, 'GET', '/hubs/search',
                { query: args.query, limit: limit, includeCollections: 1, includeGuids: 1 }).then(result => {
                const hubs = records(container(result).Hub)
                    .filter(hub => types.some(type => searchTypeMap[type] === hub.type))
                    .map(hub => records(hub.Metadata).filter(raw => itemKey(raw.ratingKey)));
                const items = [];
                if (hubs.reduce((count, rows) => count + rows.length, 0) <= limit) {
                    for (const rows of hubs)
                        for (const raw of rows) items.push(item(raw));
                } else {
                    for (let i = 0; items.length < limit; ++i)
                        for (const rows of hubs)
                            if (i < rows.length && items.length < limit) items.push(item(rows[i]));
                }
                return { items: items, cursor: null, exhausted: true };
            });
        },
        suggestions: (args, host) => {
            requireCapability('suggestions');
            const limit = Math.min(Math.max(args.limit || 40, 1), 60);
            return request(host, 'GET', '/hubs', { count: limit }).then(result => {
                const rows = [];
                const seen = new Set();
                for (const hub of records(container(result).Hub)) {
                    const identity = String(hub.hubIdentifier || '') + ' ' + String(hub.key || '');
                    if (!['movie', 'show'].includes(hub.type)
                        || /continue|on.?deck|in.?progress|recently.?viewed/i.test(identity))
                        continue;
                    for (const raw of records(hub.Metadata)) {
                        const id = itemKey(raw.ratingKey);
                        if (!['movie', 'show'].includes(raw.type) || !id || seen.has(id)
                            || isFalse(raw.accessible) || isTrue(raw.unavailable) || isTrue(raw.deleted)
                            || raw.source && raw.source !== library
                            || raw.machineIdentifier && raw.machineIdentifier !== serverId
                            || raw.key && !/^\/library\/metadata\//.test(raw.key))
                            continue;
                        seen.add(id);
                        rows.push(item(raw));
                        if (rows.length === limit)
                            return { items: rows, cursor: null, exhausted: true };
                    }
                }
                return { items: rows, cursor: null, exhausted: true };
            });
        },
        itemActions: (args, host) => {
            requireCapability('itemActions');
            return actionPolicy(host, args).then(result => ({ actions: result.actions }));
        },
        collectionInfo: (args, host) => {
            requireCapability('collectionEditing');
            return collectionState(host, args.containerId).then(state => state.info);
        },
        collectionEntries: (args, host) => {
            requireCapability('collectionEditing');
            return collectionState(host, args.containerId).then(state =>
                list(host, state.path + (state.playlist ? '/items' : '/children'), args).then(result => {
                    for (const row of result.items) {
                        if (!state.playlist)
                            row.entryId = row.id;
                        if (!row.entryId)
                            throw new Error('invalid_collection_entry');
                    }
                    return result;
                }));
        },
        collectionRemove: (args, host) => {
            requireCapability('collectionEditing');
            return collectionState(host, args.containerId).then(state => {
                ensureEditable(state);
                return mutation(host, 'DELETE', state.path + '/items/' + segment(args.entryId), {},
                    'edit:' + args.containerId).then(() => ({}));
            });
        },
        collectionMove: (args, host) => {
            requireCapability('collectionEditing');
            if (!Number.isSafeInteger(args.index) || args.index < 0
                || (args.index === 0 ? args.afterEntryId !== null
                    : typeof args.afterEntryId !== 'string' || !args.afterEntryId)
                || args.afterEntryId === args.entryId)
                throw new Error('invalid_move');
            return collectionState(host, args.containerId).then(state => {
                ensureEditable(state);
                if (state.info.moveMode !== 'after')
                    throw new Error('collection_order_unavailable');
                return mutation(host, 'PUT', state.path + '/items/' + segment(args.entryId) + '/move',
                    { after: args.afterEntryId }, 'edit:' + args.containerId).then(() => ({}));
            });
        },
        details: (args, host) => request(host, 'GET', metadata(args.itemId), { includeMarkers: 1, includeGuids: 1 })
            .then(result => {
                const raw = metadataRow(result, args.itemId);
                if (!raw)
                    throw new Error('http_404');
                return { item: item(raw) };
            }),
        seasons: (args, host) => list(host, metadata(args.seriesId) + '/children', args),
        episodes: (args, host) => args.seasonId ? list(host, metadata(args.seasonId) + '/children', args)
            : list(host, metadata(args.seriesId) + '/allLeaves', args),
        // On Deck holds both what is half watched and what comes next.
        resume: (args, host) => onDeck().then(p => ({
            items: p.items.filter(i => Number(i.resumeTicks) > 0).slice(0, args.limit), cursor: null, exhausted: true
        })),
        nextUp: (args, host) => onDeck().then(p => ({
            items: p.items.filter(i => i.type === 'Episode' && !(Number(i.resumeTicks) > 0)).slice(0, args.limit),
            cursor: null, exhausted: true
        })),
        latest: (args, host) => {
            const key = section(args.parentId);
            return list(host, key ? '/library/sections/' + key + '/recentlyAdded' : '/library/recentlyAdded', args);
        },
        // Plex keeps similar titles on movies and shows only and answers 404
        // for an episode or season, which borrows its show's instead.
        similar: (args, host) => list(host, metadata(args.itemId) + '/similar', args).catch(error => {
            if (code(error) !== 'http_404')
                throw error;
            return request(host, 'GET', metadata(args.itemId)).then(result => {
                const raw = metadataRow(result, args.itemId) || {};
                const show = raw.type === 'episode' ? raw.grandparentRatingKey
                    : raw.type === 'season' ? raw.parentRatingKey : '';
                return show ? list(host, metadata(String(show)) + '/similar', args)
                    : { items: [], cursor: null, exhausted: true };
            });
        }),
        relatedMedia: (args, host) => list(host, metadata(args.itemId) + '/extras', args, {},
            (result, first, limit) => {
                // Plex pages the mixed list. Only its cursor and exhaustion survive filtering.
                const window = pageWindow(result, first, limit);
                const items = window.rows.filter(row => (row.type === 'clip' || row.type === 'extra')
                    && (row.Media == null || asArray(row.Media).some(media => playableMedia(media, true))))
                    .map(item).filter(entry => entry.type === (args.kind === 'trailers' ? 'Trailer' : 'Video'));
                return { items, cursor: window.cursor, exhausted: window.exhausted };
            }).catch(error => {
                if (code(error) !== 'http_404')
                    throw error;
                return { items: [], cursor: null, exhausted: true };
            }),
        personItems: (args, host) => {
            const match = /^(\d+)\/(actor|director|writer)\/(\d+)$/.exec(String(args.personId || ''));
            if (!match)
                throw new Error('missing_id');
            return list(host, '/library/sections/' + match[1] + '/all', args,
                { [match[2]]: match[3], sort: 'originallyAvailableAt:desc' });
        },
        filterOptions: (args, host) => {
            const key = section(args.parentId);
            if (!key)
                return {};
            const titles = path => request(host, 'GET', '/library/sections/' + key + path)
                .then(result => records(container(result).Directory).map(d => d.title).filter(title => typeof title === 'string'), error => {
                    if (code(error) !== 'http_404') throw error;
                    return [];
                });
            // The filters Plex answers; Spool offers only these. Resolution and
            // HDR belong to a movie's media, not to a show as a whole.
            const supported = ['filters:IsPlayed', 'filters:IsUnplayed', 'filters:IsResumable', 'genres', 'years',
                'officialRatings'].concat(args.collectionType === 'movies' ? ['is4K', 'isHdr'] : []);
            return Promise.all([titles('/genre'), titles('/year'), titles('/contentRating')])
                .then(([genres, years, ratings]) => ({ genres: genres, years: years.map(Number).filter(Number.isInteger),
                    officialRatings: ratings, supported: supported }));
        },

        browserDownload: (args, host) => downloads.download(Object.assign({}, args, { mode: 'original' }), host, true),
        download: (args, host) => downloads.download(args, host),
        downloadRelease: (args, host) => downloads.downloadRelease(args, host),
        resolve: (args, host) => {
            const positionMs = milliseconds(args.positionTicks);
            return request(host, 'GET', metadata(args.itemId), { includeMarkers: 1,
                includeIndexes: args.videoPreviews ? 1 : undefined }).then(result => {
                const raw = metadataRow(result, args.itemId);
                if (!raw)
                    throw new Error('playback_unavailable');
                const media = asArray(raw.Media);
                const allowIva = raw.type === 'clip' || raw.type === 'extra';
                const identified = value => isRecord(value) && itemKey(value.id) !== undefined;
                let index = args.variantId ? media.findIndex(value => identified(value) && itemKey(value.id) === args.variantId)
                    : media.findIndex(value => playableMedia(value, allowIva));
                if (index < 0 && !args.variantId) index = media.findIndex(identified);
                if (index < 0)
                    throw new Error('selected_variant_unavailable');
                const selected = media[index];
                const parts = asArray(selected.Part);
                if (parts.length > 1)
                    throw new Error('multipart_playback_unsupported');
                const part = parts[0];
                if (!partAvailable(part, allowIva))
                    throw new Error('selected_variant_unplayable');
                const address = server;
                const plan = playbackPlan(selected, args, isLocal(address), raw.type !== 'track', isRelay(address));
                if (plan.bitrateKbps < 1)
                    throw new Error('quality_unavailable');
                const session = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
                const kind = raw.type === 'track' ? 'music' : 'video';
                const endpoint = '/' + kind + '/:/transcode/universal/';
                const parameters = {
                    path: metadata(args.itemId), mediaIndex: index, partIndex: 0, protocol: 'hls',
                    hasMDE: 1, fastSeek: 1, directPlay: 0, directStream: plan.directStream,
                    directStreamAudio: plan.directStream, videoQuality: 100, maxVideoBitrate: plan.bitrateKbps,
                    musicBitrate: kind === 'music' ? Math.min(320, plan.bitrateKbps) : undefined,
                    videoResolution: plan.resolution, offset: positionMs / 1000,
                    session: session, location: isLocal(address) ? 'lan' : 'wan',
                    'X-Plex-Session-Identifier': session, 'X-Plex-Client-Identifier': String(device.id || 'spool'),
                    'X-Plex-Product': 'Spool', 'X-Plex-Platform': 'Generic', 'X-Plex-Client-Profile-Name': 'Chrome'
                };
                // The profile named above says nothing of music.
                if (kind === 'music')
                    parameters['X-Plex-Client-Profile-Extra'] = 'add-transcode-target(type=musicProfile'
                        + '&context=streaming&protocol=hls&container=mpegts&audioCodec=aac)';
                else if (plan.height)
                    parameters['X-Plex-Client-Profile-Extra'] =
                        'add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.height&value='
                        + plan.height + '&isRequired=true)';
                const service = allowIva && ivaPath(part.key);
                const sourceTracks = tracks(part, address);
                function resolved(outputPart, method, outputBitrate, sent = {}, decision) {
                    const bitrate = Number(outputBitrate) * 1000;
                    const delivery = method === 'DirectPlay' ? plan.delivery
                        : Number.isInteger(bitrate) && bitrate > 0 && bitrate <= 1000000000000 ? { bitrate: bitrate } : undefined;
                    const duration = [raw.duration, selected.duration, part.duration]
                        .find(value => ticks(value) !== undefined && Number(value) > 0);
                    sessions.set(session, { itemId: args.itemId, method: method, views: Number(raw.viewCount) || 0,
                        duration: duration, partId: itemKey(part.id), endpoint: endpoint });
                    return {
                        url: method === 'DirectPlay' ? (service ? address + service : partUrl(part.key, address))
                            : address + endpoint + 'start.m3u8?' + query(parameters),
                        headers: { 'X-Plex-Token': token, 'X-Plex-Client-Identifier': String(device.id || 'spool'),
                            'X-Plex-Session-Identifier': session },
                        variantId: String(selected.id), playSessionId: session, playMethod: method,
                        audioStreamIndex: sent.audio, subtitleStreamIndex: sent.subtitle,
                        conversionReasons: method === 'DirectPlay' ? undefined : conversionReasons(plan.reasons, decision),
                        source: plan.source, delivery: delivery,
                        timelineOriginTicks: method === 'DirectPlay' || positionMs === 0 ? '0' : String(positionMs) + '0000',
                        container: method === 'DirectPlay' ? selected.container || part.container || '' : 'mpegts',
                        // The server picks one audio track for a converted stream. The file's
                        // own tracks are listed, so another one can be asked for.
                        streams: (outputPart === part ? sourceTracks : tracks(outputPart, address)
                            .filter(track => track.value.type === 'Video')
                            .concat(sourceTracks.filter(track => track.value.type !== 'Video')))
                            .map(track => track.value),
                        segments: segments(raw),
                        trickplay: args.videoPreviews && kind === 'video' ? trickplay(part, address, { 'X-Plex-Token': token }) : undefined
                    };
                }
                if (plan.direct)
                    return resolved(part, 'DirectPlay');
                if (kind === 'music')
                    return resolved({ Stream: [] }, 'Transcode');
                const wanted = (type, number) => Number.isInteger(number) && number >= 0
                    ? sourceTracks.find(track => track.value.type === type && track.value.index === number) : undefined;
                const audio = wanted('Audio', args.audioStreamIndex);
                const subtitle = wanted('Subtitle', args.subtitleStreamIndex);
                // Sidecar subtitles play separately. The server draws embedded subtitles into the picture.
                const burned = subtitle && !subtitle.value.external ? subtitle : undefined;
                // A remux may still fall back to the original. Play it directly before changing a saved selection.
                if (plan.directStream && (burned || audio && !isTrue(audio.raw.selected)))
                    return resolved(part, 'DirectPlay');
                if (args.subtitleStreamIndex !== undefined)
                    parameters.subtitles = burned ? 'burn' : 'none';
                // PMS stores the user's selection on the part. Never ask it to burn an unidentified track.
                const selection = {};
                const partId = itemKey(part.id);
                const select = (parameter, track) => {
                    if (!track || isTrue(track.raw.selected)) return;
                    const id = itemKey(track.raw.id);
                    if (/^[1-9]\d*$/.test(partId) && /^[1-9]\d*$/.test(id)) selection[parameter] = id;
                    else if (track === burned) parameters.subtitles = 'none';
                };
                select('audioStreamID', audio);
                select('subtitleStreamID', burned);
                const selecting = !Object.keys(selection).length ? Promise.resolve()
                    : request(host, 'PUT', '/library/parts/' + partId, selection, address).catch(error => {
                        if (!/^http_(400|403|404|405|5\d\d)$/.test(code(error))) throw error;
                        if (selection.subtitleStreamID !== undefined)
                            parameters.subtitles = 'none';
                    });
                // What the server says it sends: the source's own track IDs, and what it draws.
                const sentTracks = outputPart => {
                    const output = records(outputPart.Stream);
                    const kind = number => output.filter(s => Number(s.streamType) === number);
                    const source = (type, raw) => raw && itemKey(raw.id) !== undefined
                        ? sourceTracks.find(track => track.value.type === type && itemKey(track.raw.id) === itemKey(raw.id)) : undefined;
                    const audio = kind(2), subtitles = kind(3);
                    const burned = subtitles.filter(s => s.decision === 'burn' || isTrue(s.burn));
                    const sound = audio.length === 1 ? source('Audio', audio[0]) : undefined;
                    const drawn = burned.length === 1 ? source('Subtitle', burned[0]) : undefined;
                    return { audio: sound && sound.value.index >= 0 ? sound.value.index : undefined,
                        subtitle: drawn && drawn.value.index >= 0 ? drawn.value.index
                            : !subtitles.length && parameters.subtitles !== 'burn' ? -1 : undefined };
                };
                // Ask the server before returning a URL: disabled transcoding,
                // insufficient permissions and rejected quality must surface here.
                return selecting.then(() => request(host, 'GET', endpoint + 'decision', parameters, address)).then(decision => {
                    const box = container(decision);
                    if (['generalDecisionCode', 'mdeDecisionCode', 'transcodeDecisionCode']
                        .some(key => Number(box[key]) >= 2000))
                        throw new Error('transcode_unavailable');
                    const output = asArray((asArray(box.Metadata)[0] || {}).Media)[0];
                    const outputPart = output && asArray(output.Part)[0];
                    if (!outputPart)
                        throw new Error('transcode_unavailable');
                    const outputVideo = records(outputPart.Stream).find(s => s.streamType === 1 || s.streamType === '1');
                    const videoDecision = outputVideo && (outputVideo.decision || outputPart.decision);
                    const copied = videoDecision === 'copy';
                    // Remuxing is a preference, not permission to lose original
                    // quality. The Chrome profile can re-encode a compatible
                    // HEVC source even when copying was permitted; keep the
                    // original that already satisfies the actual device limits.
                    if (plan.directStream && videoDecision === 'transcode')
                        return resolved(part, 'DirectPlay');
                    if (!['copy', 'transcode'].includes(videoDecision) || outputPart.decision === 'directplay')
                        throw new Error('transcode_unavailable');
                    if (Number(output.bitrate) * 1000 > plan.outputCeiling || plan.height
                        && Number((outputVideo && outputVideo.height) || output.height) > plan.height)
                        throw new Error('quality_unavailable');
                    if (!plan.directStream && copied)
                        throw new Error('quality_unavailable');
                    if (args.restrictVideoCodecs && outputVideo && (args.videoCodecs || [])
                        .map(c => String(c).trim().toLowerCase()).indexOf(String(outputVideo.codec || '').toLowerCase()) < 0)
                        throw new Error('unsupported_transcode_codec');
                    return resolved(outputPart, copied ? 'DirectStream' : 'Transcode', output.bitrate, sentTracks(outputPart), box);
                });
            });
        },
        speedTest: (args, host) => {
            if (capabilities['speedTest'] !== true)
                throw new Error('unsupported_capability');
            const seen = new Set();
            let probes = 0;
            let failure = null;
            return request(host, 'GET', '/library/sections').then(result => {
                const types = { movie: 1, show: 4, artist: 10 };
                const libraries = directories(result).filter(d => Object.prototype.hasOwnProperty.call(types, d.type)).slice(0, 8);
                function find(index) {
                    if (index >= libraries.length || probes >= 3)
                        throw failure || new Error('speed_test_unavailable');
                    const library = libraries[index];
                    return request(host, 'GET', '/library/sections/' + segment(String(library.key)) + '/all',
                        { type: types[library.type], 'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': 32 }).then(result => {
                        const candidates = [];
                        for (const row of records(container(result).Metadata)) {
                            for (const media of records(row.Media)) {
                                for (const part of records(media.Part)) {
                                    const path = partPath(part.key);
                                    if (partAvailable(part) && Number(part.size) >= 4 * 1024 * 1024 && !seen.has(path)) {
                                        seen.add(path);
                                        candidates.push(path);
                                    }
                                }
                            }
                        }
                        function probe(candidate) {
                            if (candidate >= candidates.length)
                                return find(index + 1);
                            if (probes >= 3)
                                throw failure || new Error('speed_test_unavailable');
                            ++probes;
                            const probeHeaders = headers(device, token);
                            delete probeHeaders.Accept;
                            return transport(() => host.speedTest({ url: partUrl(candidates[candidate], server), headers: probeHeaders,
                                range: true })).catch(error => {
                                // A different part can be usable when one file is missing,
                                // denied, or cannot supply a valid range. Never retry a URL,
                                // account denial, transport failure, or cancelled operation.
                                if (!/^http_(403|404|416|500)$/.test(code(error)) && code(error) !== 'invalid_sample')
                                    throw error;
                                failure = error;
                                return probe(candidate + 1);
                            });
                        }
                        return probe(0);
                    });
                }
                return find(0);
            });
        },
        segments: (args, host) => request(host, 'GET', metadata(args.itemId), { includeMarkers: 1 })
            .then(result => ({ segments: segments(metadataRow(result, args.itemId)) })),
        report: (args, host) => {
            if (!['start', 'progress', 'stop'].includes(args.event))
                throw new Error('invalid_report');
            const state = args.event === 'stop' ? 'stopped'
                : args.event === 'progress' && args.buffering ? 'buffering'
                    : args.event === 'progress' && args.paused ? 'paused' : 'playing';
            const playback = sessions.get(args.playSessionId) || endedPlays.get(args.playSessionId) || {};
            if (playback.itemId && playback.itemId !== args.itemId)
                throw new Error('invalid_report');
            if (endedPlays.delete(args.playSessionId))
                sessions.set(args.playSessionId, playback);
            const positionMs = milliseconds(args.positionTicks);
            const transcode = (playback.method || args.playMethod) === 'Transcode'
                || (playback.method || args.playMethod) === 'DirectStream';
            if (args.event === 'start') {
                reportingSession = args.playSessionId;
                finished.delete(args.itemId);
            }
            const managesQueue = reportingSession === undefined || reportingSession === args.playSessionId;
            if (args.event !== 'stop' && managesQueue)
                queueReporter.update(args.queue, args.queueIndex);
            // Concurrent reports share cleanup. Neither operation owns its requests.
            if (args.event === 'stop' && playback.stopping) return playback.stopping;
            if (args.event === 'stop' && sourceHost.http) host = sourceHost;
            const timelineReply = result => {
                if (args.event === 'stop') return {};
                const code = Number(container(result).terminationCode);
                return Number.isInteger(code) && code > 0 ? { ended: { code: 'playback_terminated',
                    severity: 'error', summary: 'The server ended this playback.' } } : {};
            };
            const timeline = args.event === 'stop' && playback.timelineStopped ? Promise.resolve({})
                : request(host, 'GET', '/:/timeline', Object.assign({ ratingKey: args.itemId,
                    key: metadata(args.itemId), state: state, time: positionMs,
                    duration: playback.duration, partID: playback.partId,
                    continuing: args.event === 'stop' && args.transition === 'advance' ? 1 : undefined,
                    'X-Plex-Session-Identifier': args.playSessionId }, managesQueue ? queueReporter.timeline(args.itemId) : {})).then(result => {
                    if (args.event === 'start')
                        playback.started = true;
                    if (args.event === 'stop') {
                        playback.timelineStopped = true;
                        if (playback.duration > 0 && positionMs >= playback.duration * 0.9)
                            finished.set(args.itemId, playback.views);
                        if (finished.size > 64) finished.delete(finished.keys().next().value);
                    }
                    return timelineReply(result);
                });
            if (args.event !== 'stop') {
                if (args.event !== 'progress' || state !== 'paused' || !transcode || !args.deviceAt)
                    return timeline;
                return timeline.then(reply => {
                    const now = Date.now(), last = pings.get(args.playSessionId);
                    if (reply.ended || (last !== undefined && now - last < 30000))
                        return reply;
                    pings.delete(args.playSessionId);
                    pings.set(args.playSessionId, now);
                    if (pings.size > 64) pings.delete(pings.keys().next().value);
                    return request(host, 'GET', (playback.endpoint || '/video/:/transcode/universal/') + 'ping',
                        { session: args.playSessionId, 'X-Plex-Session-Identifier': args.playSessionId })
                        .then(() => reply, () => reply);
                });
            }
            if (managesQueue) {
                queueReporter.stop();
                reportingSession = null;
            }
            pings.delete(args.playSessionId);
            const stop = () => {
                if (!transcode || playback.transcodeStopped)
                    return Promise.resolve({});
                return request(host, 'GET', (playback.endpoint || '/video/:/transcode/universal/') + 'stop',
                    { session: args.playSessionId, 'X-Plex-Session-Identifier': args.playSessionId }).then(() => {
                    playback.transcodeStopped = true;
                }, error => {
                    // PMS also releases a transcoder when its reader unloads.
                    // A 404 completes cleanup only for this known, acknowledged
                    // playback session, never for an unknown/wrong session ID.
                    if (code(error) !== 'http_404' || !playback.itemId || !playback.started)
                        throw error;
                    playback.transcodeStopped = true;
                });
            };
            playback.stopping = timeline.then(() => stop().then(() => {
                if (sessions.delete(args.playSessionId))
                    endedPlays.set(args.playSessionId, { itemId: playback.itemId, method: playback.method, views: playback.views,
                        duration: playback.duration, partId: playback.partId, endpoint: playback.endpoint });
                if (endedPlays.size > 64) endedPlays.delete(endedPlays.keys().next().value);
                return {};
            }), error => stop().then(() => { throw error; }, () => { throw error; })).then(result => result, error => {
                playback.stopping = null;
                throw error;
            });
            return playback.stopping;
        },

        favorite: (args, host) => request(host, 'PUT', '/:/rate', { key: args.itemId, identifier: library,
            rating: args.value ? 10 : -1 }).then(() => ({})),
        // The server counts most plays that reach their end by itself, and
        // counts every scrobble as another one.
        played: (args, host) => {
            const counted = args.value && finished.has(args.itemId)
                ? request(host, 'GET', metadata(args.itemId)).then(result =>
                    Number((metadataRow(result, args.itemId) || {}).viewCount) > finished.get(args.itemId))
                : Promise.resolve(false);
            return counted.then(done => done || request(host, 'GET', args.value ? '/:/scrobble' : '/:/unscrobble',
                { key: args.itemId, identifier: library })).then(() => {
                finished.delete(args.itemId);
                return {};
            });
        },
        // Plex ignores a stopped timeline at zero, so a cleared position stayed
        // in Continue Watching on the server, and removeFromContinueWatching
        // only hides the hub entry. Scrobbling and unscrobbling both reset the
        // position; use the one that leaves the item's watched state as it is.
        progress: (args, host) => {
            const time = milliseconds(args.positionTicks);
            if (time > 0)
                return request(host, 'GET', '/:/progress', { key: args.itemId, identifier: library, time: time,
                    state: 'stopped' }).then(() => ({}));
            return request(host, 'GET', metadata(args.itemId)).then(result => {
                const raw = metadataRow(result, args.itemId);
                if (!raw) throw new Error('http_404');
                return request(host, 'GET', Number(raw.viewCount) > 0 ? '/:/scrobble' : '/:/unscrobble',
                    { key: args.itemId, identifier: library });
            }).then(() => ({}));
        },

        // Item menu actions from manifest.json; `pick` shows ui/Picker.qml.
        runItemAction: (args, host) => {
            if (['collection', 'renameCollection', 'collectionSort'].includes(args.action))
                requireCapability('itemActions');
            return actionPolicy(host, args).then(({ actions, raw }) => {
                if (!actions.some(action => action.id === args.action))
                    throw new Error('permission_denied');
                const kind = ['track', 'album', 'artist'].includes(raw.type) ? 'audio' : 'video';
                const name = String(args.newName || '').trim();
                switch (args.action) {
                case 'playlist':
                    if (!args.targetId && !name)
                        return { pick: { kind: 'playlist', itemId: args.itemId, playlistType: kind } };
                    if (name)
                        return mutation(host, 'POST', '/playlists', { type: kind, title: name, smart: 0,
                            uri: uri(args.itemId) }, 'playlist').then(() => ({ message: 'Added to ' + name }));
                    return collectionState(host, args.targetId).then(state => {
                        ensureEditable(state);
                        if (!state.playlist || state.raw.playlistType !== kind)
                            throw new Error('invalid_collection_target');
                        return mutation(host, 'PUT', state.path + '/items', { uri: uri(args.itemId) },
                            'edit:' + args.targetId).then(() => ({ message: 'Added to playlist' }));
                    });
                case 'collection':
                    if (!args.targetId && !name)
                        return { pick: { kind: 'collection', itemId: args.itemId } };
                    if (name)
                        return mutation(host, 'POST', '/library/collections', { type: collectionItemTypes[raw.type],
                            title: name, smart: 0, sectionId: raw.librarySectionID, uri: uri(args.itemId) },
                        'collection').then(() => ({ message: 'Added to ' + name }));
                    return collectionState(host, args.targetId).then(state => {
                        ensureEditable(state);
                        if (state.playlist || String(state.raw.librarySectionID) !== String(raw.librarySectionID)
                            || state.raw.subtype && state.raw.subtype !== raw.type)
                            throw new Error('invalid_collection_target');
                        return mutation(host, 'PUT', state.path + '/items', { uri: uri(args.itemId) },
                            'edit:' + args.targetId).then(() => ({ message: 'Added to collection' }));
                    });
                case 'renameCollection':
                    if (!name)
                        return { pick: { kind: 'renameCollection', itemId: args.itemId, title: raw.title || '' } };
                    return mutation(host, 'PUT', '/library/sections/' + segment(String(raw.librarySectionID)) + '/all',
                        { type: 18, id: args.itemId, 'title.value': name, 'title.locked': 1 },
                    'edit:' + args.itemId).then(() => ({ changed: true }));
                case 'collectionSort':
                    if (args.sort === undefined)
                        return { pick: { kind: 'collectionSort', itemId: args.itemId } };
                    if (![0, 1, 2].includes(args.sort))
                        throw new Error('invalid_sort');
                    return mutation(host, 'PUT', metadata(args.itemId) + '/prefs',
                        { collectionSort: args.sort }, 'edit:' + args.itemId).then(() => ({ changed: true }));
                case 'delete':
                    if (!args.confirmed)
                        return { pick: { kind: 'confirm', itemId: args.itemId } };
                    return mutation(host, 'DELETE', raw.type === 'playlist' ? '/playlists/' + segment(args.itemId)
                        : raw.type === 'collection' ? '/library/collections/' + segment(args.itemId) : metadata(args.itemId),
                    {}, 'delete:' + args.itemId).then(() => ({ changed: true, message: 'Deleted' }));
                default:
                    throw new Error('unsupported_action');
                }
            });
        },
        // Paged, permission-filtered destinations; opening this picker is the first policy read.
        targets: (args, host) => {
            const collections = args.kind === 'collection';
            if (collections)
                requireCapability('itemActions');
            return actionPolicy(host, args).then(({ actions, raw }) => {
                if (!actions.some(action => action.id === (collections ? 'collection' : 'playlist')))
                    throw new Error('permission_denied');
                const first = start(args);
                const limit = 100;
                return request(host, 'GET', collections
                    ? '/library/sections/' + segment(String(raw.librarySectionID)) + '/collections' : '/playlists',
                { playlistType: collections ? undefined : args.playlistType || 'video', smart: 0,
                    'X-Plex-Container-Start': first, 'X-Plex-Container-Size': limit }).then(result => {
                    const window = pageWindow(result, first, limit);
                    return { items: window.rows.filter(row => writable(row) && !denied.has('edit:' + row.ratingKey)
                        && (!collections || !row.subtype || row.subtype === raw.type))
                        .map(row => ({ id: String(row.ratingKey), title: row.title || '' })),
                    cursor: window.cursor, exhausted: window.exhausted };
                });
            });
        },

        signOut: () => {
            stopped = true;
            active = false;
            ++setupGeneration;
            setupLinked = null;
            setupUser = null;
            setupServers = [];
            home.stop();
            queueReporter.stop();
            remote.stop();
            sessions.clear();
            pings.clear();
            closeSocket();
            return {};
        }
    };
    for (const name of ['setupCancel', 'setupResume', 'pinStart', 'pinPoll', 'homeSelect', 'identify', 'connect']) {
        const operation = source[name];
        source[name] = (args, host) => {
            if (configuration.server || stopped) throw new Error('action_unavailable');
            return operation(args, host);
        };
    }
    // Defense in depth: even custom baseline operations cannot use saved
    // credentials while a prepared Home source is private/locked.
    const utilities = ['describe', 'activate', 'signOut', 'setupCancel', 'setupResume', 'pinStart', 'pinPoll', 'homeSelect',
        'identify', 'connect'];
    for (const name of Object.keys(source)) {
        if (utilities.includes(name)) continue;
        const operation = source[name];
        source[name] = (args, host) => {
            if (!active || stopped) throw new Error('account_locked');
            return operation(args, host);
        };
    }
    return source;
}
