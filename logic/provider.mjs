// SPDX-License-Identifier: MPL-2.0
// Plex for Spool: one source per Plex user and server.

import { collectionTypes, container, item, milliseconds, page, segments, stream, trickplay } from './items.mjs';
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
const searchTypes = ['movie', 'show', 'episode', 'artist', 'album', 'track', 'collection'];

function query(values) {
    return Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '')
        .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&');
}

function segment(value) {
    if (typeof value !== 'string' || !value)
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
    const cursor = args.cursor ? String(args.cursor) : '0';
    if (!/^\d+$/.test(cursor))
        throw new Error('invalid_cursor');
    return Number(cursor);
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

function parse(response) {
    if (response.status < 200 || response.status >= 300)
        throw new Error('http_' + response.status);
    return response.body ? JSON.parse(response.body) : {};
}

// Local addresses, then ones the owner set up (a custom access URL), then
// plex.direct's remote ones, then Plex's relay. Advertised local addresses
// also get an HTTP fallback when the plex.direct certificate fails.
export function connections(list) {
    const sorted = (Array.isArray(list) ? list : []).filter(c => c && customAddress(c.uri))
        .map(c => ({ uri: c.uri, local: Boolean(c.local) && !c.relay, relay: Boolean(c.relay), address: c.address, port: c.port }))
        .sort((a, b) => rank(a) - rank(b));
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
        if (c.local && c.address && c.port) {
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
    let value = String(text || '').trim().replace(/\/+$/, '');
    if (!value)
        return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value))
        value = 'https://' + value;
    return /^https?:\/\/[^\s/?#@]+$/i.test(value) ? value : '';
}

export function createSource(configuration, sourceHost) {
    if ((configuration.server || configuration.serverId || configuration.homeFamilyId)
        && (typeof configuration.server !== 'string' || !configuration.server
            || typeof configuration.token !== 'string' || !configuration.token))
        throw new Error('invalid_config');
    const device = sourceHost.device || {};
    let token = configuration.token || '';
    let activeAccountToken = configuration.activeAccountToken || '';
    const serverId = configuration.serverId || '';
    let known = configuration.connections || [];
    let server = configuration.server || '';
    const sessions = {};
    let disconnect = null;
    const declared = ["search", "userState", "reporting", "segments", "streamQuality", "trickplay", "downloads", "downloadTranscode", "speedTest", "suggestions", "itemActions", "collectionEditing", "playbackQueueReporting", "remoteTargets", "httpMetadata", "originGrants", "accountActivation"];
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

    function setupResult(result, generation) {
        if (stopped || generation !== setupGeneration) throw new Error('cancelled');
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
                owned: value.owned === true || value.owned === 1 || value.owned === '1', owner: value.owner || '' }))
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
        return host.http(plexTv + path + (suffix ? '?' + suffix : ''), { method: method,
            headers: headers(device, userToken) }).then(parse);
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
        host.delay(4000).then(() => settle());
        function worker() {
            if (settled || stopped || next >= candidates.length) return Promise.resolve();
            const index = next++;
            const began = Date.now();
            return host.http(candidates[index].uri + '/', { headers: headers(device, accessToken) })
                .then(parse).then(result => container(result).machineIdentifier === expectedId
                    ? 'ok' : 'home_server_identity_mismatch', error => code(error))
                .then(result => {
                    if (settled) return null;
                    const ms = Date.now() - began;
                    const first = result === 'ok' && !candidates[index].relay
                        && !results.some((r, i) => r && r.result === 'ok' && !candidates[i].relay);
                    results[index] = { result: result, ms: ms };
                    if (first) host.delay(near(ms) - ms).then(() => settle());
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
            if (codes.indexOf('origin_denied') >= 0) throw new Error('origin_denied');
            if (codes.some(result => result === 'http_401' || result === 'http_403')) throw new Error('http_401');
            if (codes.indexOf('home_server_identity_mismatch') >= 0) throw new Error('home_server_identity_mismatch');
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

    function useServer(base) {
        if (server === base)
            return;
        server = base;
        sourceHost.emit('configuration', { server: base, serverAddress: labelOf(base) });
        if (disconnect) {
            disconnect();
            disconnect = null;
            openSocket();
        }
    }

    // A server that stops answering at one address is looked for at the others
    // it was signed in with, and the one that answers is remembered. Only reads
    // are repeated; a mutation may already have been applied.
    function request(host, method, path, parameters) {
        if (!active || stopped) throw new Error('account_locked');
        openSocket();
        const suffix = query(parameters || {});
        const send = base => host.http(base + path + (suffix ? '?' + suffix : ''),
            { method: method, headers: headers(device, token) }).then(parse);
        return send(server).catch(error => {
            if (method !== 'GET' || code(error) !== 'network_error' || known.length === 0)
                throw error;
            const others = savedCandidates().filter(c => c.uri !== server);
            return reach(host, others, token, serverId).then(chosen => {
                useServer(chosen.uri);
                return send(chosen.uri);
            }, () => { throw error; });
        });
    }

    function validateSavedServer(host) {
        if (!server || !serverId || !token) throw new Error('invalid_config');
        return reach(host, savedCandidates(), token, serverId).then(chosen => useServer(chosen.uri));
    }

    // Plex's raw-file route is a download endpoint. Without this switch some
    // servers return 500 even though the authenticated part is accessible.
    function partUrl(key) {
        const path = /[?&]download=/.test(key) ? key.replace(/([?&])download=[^&]*/, '$1download=1')
            : key + (key.indexOf('?') < 0 ? '?' : '&') + 'download=1';
        return server + path;
    }
    const metadata = id => '/library/metadata/' + segment(id);
    const downloads = createDownloads({ request: request, policy: accountPolicy, metadata: id => metadata(id),
        partUrl: partUrl, query: query, server: () => server, headers: () => headers(device, token),
        deviceId: String(device.id || 'spool'), local: () => known.some(c => c.uri === server && c.local) });

    const queueReporter = createPlayQueueReporter({ host: sourceHost,
        request: (method, path, parameters) => request(sourceHost, method, path, parameters),
        baseUrlLength: () => server.length });
    const makeRemote = () => createRemote({ host: sourceHost, capabilities: capabilities, request: request, tv: tv,
        server: () => server, serverId: serverId, token: token,
        activeAccountToken: activeAccountToken,
        linkedAccountToken: configuration.linkedAccountToken || '' });
    let remote = makeRemote();
    function serverResources(resources) {
        const seen = new Set();
        return (Array.isArray(resources) ? resources : [])
            .filter(r => {
                if (!r || typeof r.clientIdentifier !== 'string' || !r.clientIdentifier || seen.has(r.clientIdentifier)
                        || String(r.provides || '').split(',').indexOf('server') < 0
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
        headers: value => headers(device, value), servers: serverResources,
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
                server = chosen.uri;
                token = target.token;
                known = candidates;
                activeAccountToken = activeToken;
                sourceHost.emit('configuration', { server: server, serverAddress: labelOf(server), connections: known,
                    token: token, activeAccountToken: activeToken, owned: target.owned });
            });
        } });

    function list(host, path, args, parameters) {
        const first = start(args);
        const limit = Math.min(Math.max(args.limit || 72, 1), 100);
        return request(host, 'GET', path, Object.assign({ includeGuids: 1 }, parameters || {},
            { 'X-Plex-Container-Start': first, 'X-Plex-Container-Size': limit }))
            .then(result => page(result, first, limit));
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
            policy = request(host, 'GET', '/').then(result => container(result), error => {
                policy = null;
                throw error;
            });
        return policy;
    }

    function isFalse(value) {
        return value === false || value === 0 || value === '0';
    }

    function isTrue(value) {
        return value === true || value === 1 || value === '1';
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
            const raw = (container(result).Metadata || container(result).Directory || [])[0];
            if (!raw)
                throw new Error('http_404');
            return raw;
        });
    }

    function collectionState(host, id) {
        return rawItem(host, id).then(raw => {
            if (raw.type !== 'playlist' && raw.type !== 'collection')
                throw new Error('collection_unavailable');
            const playlist = raw.type === 'playlist';
            const editable = writable(raw) && !denied.has('edit:' + id)
                && (playlist || !isFalse(configuration.owned));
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
            const manageCollections = !isFalse(configuration.owned);
            const deleteAllowed = !isFalse(raw.canDelete) && !isTrue(raw.readOnly) && !isTrue(raw.smart) && !isTrue(raw.radio)
                && (playlist || !isFalse(configuration.owned) && !isFalse(account.allowMediaDeletion));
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

    // Genres filter by tag id, which is per library.
    const genreIds = {};
    function genreId(host, key, name) {
        const cached = genreIds[key] ? Promise.resolve(genreIds[key])
            : request(host, 'GET', '/library/sections/' + key + '/genre').then(result => {
                genreIds[key] = container(result).Directory || [];
                return genreIds[key];
            });
        return cached.then(genres => {
            const found = genres.find(g => String(g.title).toLowerCase() === String(name).toLowerCase());
            return found ? found.key : undefined;
        });
    }

    function sectionParameters(host, key, args) {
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
        return Promise.all(genres.map(name => genreId(host, key, name))).then(ids => {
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
            return tv(host, 'GET', '/api/v2/user', {}, saved.linkedAccountToken)
                .then(profile => home.linked(host, profile, saved.linkedAccountToken))
                .then(result => {
                    if (saved.homeFamilyId && result.user.homeFamilyId !== saved.homeFamilyId)
                        throw new Error('home_identity_mismatch');
                    return setupResult(result, generation);
                }, error => {
                    // A revoked sign-in is not an error to show; link again.
                    if (code(error) === 'http_401') return { relink: true };
                    throw error;
                });
        },
        pinStart: (args, host) => {
            ++setupGeneration;
            setupLinked = null;
            setupUser = null;
            setupServers = [];
            return tv(host, 'POST', '/api/v2/pins', { strong: false })
                .then(pin => ({ id: String(pin.id), code: pin.code }));
        },
        pinPoll: (args, host) => {
            const generation = setupGeneration;
            return tv(host, 'GET', '/api/v2/pins/' + segment(String(args.id || ''))).then(pin => {
                if (!pin.authToken) return { pending: true };
                return tv(host, 'GET', '/api/v2/user', {}, pin.authToken)
                    .then(user => home.linked(host, user, pin.authToken))
                    .then(result => setupResult(result, generation));
            });
        },
        // Which server answers at a typed address. Plex serves its identity
        // without a token, so this names the server before trusting it.
        identify: (args, host) => {
            const address = customAddress(args.address);
            if (!address)
                throw new Error('invalid_address');
            return host.http(address + '/identity', { headers: headers(device) }).then(parse)
                .then(result => ({ address: address, id: String(container(result).machineIdentifier || '') }));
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
            const candidates = (typed ? [{ uri: typed, local: false, label: addressLabel(typed, false, false) }] : [])
                .concat((target.connections || []).filter(c => c.uri !== typed));
            return reach(host, candidates, target.token, target.id).then(chosen => {
                if (stopped || generation !== setupGeneration) throw new Error('cancelled');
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
                if (['http_401', 'origin_denied', 'cancelled'].includes(code(error))) throw error;
                throw new Error('server_unreachable');
            });
        },

        libraries: (args, host) => request(host, 'GET', '/library/sections').then(result => ({
            items: (container(result).Directory || []).map(d => ({ id: 'section:' + d.key, title: d.title || '',
                collectionType: collectionTypes[d.type] || '' }))
        })),
        browse: (args, host) => {
            const key = section(args.parentId);
            if (args.parentId && !key)
                return list(host, metadata(args.parentId) + '/children', args);
            // One section is positional: Spool may fetch only the rows on screen.
            if (key)
                return sectionParameters(host, key, args)
                    .then(parameters => list(host, '/library/sections/' + key + '/all', args, parameters))
                    .then(p => Object.assign(p, { seekable: p.total !== null }));
            // Continue across section boundaries instead of dropping every item
            // after the first page of each library.
            const match = /^(\d+):(\d+)$/.exec(String(args.cursor || '0:0'));
            if (!match)
                throw new Error('invalid_cursor');
            return request(host, 'GET', '/library/sections').then(result => {
                const wanted = (container(result).Directory || [])
                    .filter(d => !args.collectionType || collectionTypes[d.type] === args.collectionType);
                const limit = Math.min(Math.max(args.limit || 72, 1), 100);
                const rows = [];
                function collect(index, offset) {
                    if (index >= wanted.length)
                        return { items: rows, cursor: null, exhausted: true };
                    return sectionParameters(host, String(wanted[index].key), args).then(parameters =>
                        list(host, '/library/sections/' + wanted[index].key + '/all',
                            { cursor: String(offset), limit: limit - rows.length }, parameters)).then(p => {
                        rows.push(...p.items);
                        const nextIndex = p.exhausted ? index + 1 : index;
                        const nextOffset = p.exhausted ? 0 : Number(p.cursor);
                        if (rows.length >= limit)
                            return { items: rows, cursor: nextIndex < wanted.length ? nextIndex + ':' + nextOffset : null,
                                exhausted: nextIndex >= wanted.length };
                        return collect(nextIndex, nextOffset);
                    });
                }
                return collect(Number(match[1]), Number(match[2]));
            });
        },
        // Plex counts a section's titles by first character itself, honouring
        // the same filters, which makes the letter rail exact in one request.
        browseIndex: (args, host) => {
            const key = section(args.parentId);
            if (!key)
                return { entries: [] };
            return sectionParameters(host, key, args).then(parameters => {
                delete parameters.sort;
                return request(host, 'GET', '/library/sections/' + key + '/firstCharacter', parameters);
            }).then(result => ({
                entries: (container(result).Directory || []).map(d => ({ label: String(d.title || d.key || ''),
                    count: Number(d.size) || 0 })).filter(entry => entry.label && entry.count > 0)
            }));
        },
        items: (args, host) => (args.ids || []).length === 0 ? { items: [], cursor: null, exhausted: true }
            : all(host, '/library/metadata/' + args.ids.map(id => segment(String(id))).join(',')),
        search: (args, host) => {
            const limit = Math.min(Math.max(args.limit || 40, 1), 100);
            return request(host, 'GET', '/hubs/search',
                { query: args.query, limit: limit, includeCollections: 1, includeGuids: 1 })
                .then(result => {
                    const rows = [];
                    for (const hub of container(result).Hub || []) {
                        if (searchTypes.indexOf(hub.type) >= 0)
                            rows.push(...(hub.Metadata || []));
                    }
                    return { items: rows.slice(0, limit).map(item), cursor: null, exhausted: true };
                });
        },
        suggestions: (args, host) => {
            requireCapability('suggestions');
            const limit = Math.min(Math.max(args.limit || 40, 1), 60);
            return request(host, 'GET', '/hubs', { count: limit }).then(result => {
                const rows = [];
                const seen = new Set();
                for (const hub of container(result).Hub || []) {
                    const identity = String(hub.hubIdentifier || '') + ' ' + String(hub.key || '');
                    if (!['movie', 'show'].includes(hub.type)
                        || /continue|on.?deck|in.?progress|recently.?viewed/i.test(identity))
                        continue;
                    for (const raw of hub.Metadata || []) {
                        if (!['movie', 'show'].includes(raw.type) || !raw.ratingKey || seen.has(String(raw.ratingKey))
                            || isFalse(raw.accessible) || isTrue(raw.unavailable) || isTrue(raw.deleted)
                            || raw.source && raw.source !== library
                            || raw.machineIdentifier && raw.machineIdentifier !== serverId
                            || raw.key && !/^\/library\/metadata\//.test(raw.key))
                            continue;
                        seen.add(String(raw.ratingKey));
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
                const raw = (container(result).Metadata || [])[0];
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
                const raw = (container(result).Metadata || [])[0] || {};
                const show = raw.type === 'episode' ? raw.grandparentRatingKey
                    : raw.type === 'season' ? raw.parentRatingKey : '';
                return show ? list(host, metadata(String(show)) + '/similar', args)
                    : { items: [], cursor: null, exhausted: true };
            });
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
                .then(result => (container(result).Directory || []).map(d => String(d.title)), () => []);
            // The filters Plex answers; Spool offers only these. Resolution and
            // HDR belong to a movie's media, not to a show as a whole.
            const supported = ['filters:IsPlayed', 'filters:IsUnplayed', 'filters:IsResumable', 'genres', 'years',
                'officialRatings'].concat(args.collectionType === 'movies' ? ['is4K', 'isHdr'] : []);
            return Promise.all([titles('/genre'), titles('/year'), titles('/contentRating')])
                .then(([genres, years, ratings]) => ({ genres: genres, years: years.map(Number).filter(Number.isInteger),
                    officialRatings: ratings, supported: supported }));
        },

        download: (args, host) => downloads.download(args, host),
        downloadRelease: (args, host) => downloads.downloadRelease(args, host),
        resolve: (args, host) => {
            const positionMs = milliseconds(args.positionTicks);
            return request(host, 'GET', metadata(args.itemId), { includeMarkers: 1,
                includeIndexes: args.videoPreviews ? 1 : undefined }).then(result => {
                const raw = (container(result).Metadata || [])[0];
                if (!raw)
                    throw new Error('playback_unavailable');
                const media = raw.Media || [];
                const index = args.variantId ? media.findIndex(m => String(m.id) === args.variantId) : 0;
                if (index < 0 || !media[index])
                    throw new Error('selected_variant_unavailable');
                const selected = media[index];
                const parts = selected.Part || [];
                if (parts.length > 1)
                    throw new Error('multipart_playback_unsupported');
                const part = parts[0];
                if (!part || !/^\/library\/parts\//.test(part.key || '') || part.exists === false || part.accessible === false)
                    throw new Error('selected_variant_unplayable');
                const plan = playbackPlan(selected, args, known.some(c => c.uri === server && c.local), raw.type !== 'track');
                if (plan.bitrateKbps < 1)
                    throw new Error('quality_unavailable');
                const session = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
                const kind = raw.type === 'track' ? 'music' : 'video';
                const endpoint = '/' + kind + '/:/transcode/universal/';
                const parameters = {
                    path: metadata(String(raw.ratingKey)), mediaIndex: index, partIndex: 0, protocol: 'hls',
                    hasMDE: 1, fastSeek: 1, directPlay: 0, directStream: plan.directStream,
                    directStreamAudio: plan.directStream, videoQuality: 100, maxVideoBitrate: plan.bitrateKbps,
                    audioBitrate: kind === 'music' ? Math.min(320, plan.bitrateKbps) : undefined,
                    videoResolution: plan.resolution, offset: positionMs / 1000,
                    session: session, location: known.some(c => c.uri === server && c.local) ? 'lan' : 'wan',
                    'X-Plex-Session-Identifier': session, 'X-Plex-Client-Identifier': String(device.id || 'spool'),
                    'X-Plex-Product': 'Spool', 'X-Plex-Platform': 'Generic', 'X-Plex-Client-Profile-Name': 'Chrome'
                };
                if (plan.height)
                    parameters['X-Plex-Client-Profile-Extra'] =
                        'add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.height&value='
                        + plan.height + '&isRequired=true)';
                // Sidecar subtitles have no index in the file: number them past
                // any it could have, and give mpv the file to fetch.
                let sidecars = 0;
                const mapStream = rawStream => {
                    const mapped = stream(rawStream);
                    if (!mapped.external)
                        return mapped;
                    return Object.assign(mapped, { index: 10000 + sidecars++,
                        url: /^\/library\/streams\/\d+/.test(String(rawStream.key)) ? server + rawStream.key : undefined });
                };
                function resolved(outputPart, method, outputBitrate) {
                    const bitrate = Number(outputBitrate) * 1000;
                    const delivery = method === 'DirectPlay' ? plan.delivery
                        : Number.isInteger(bitrate) && bitrate > 0 && bitrate <= 1000000000000 ? { bitrate: bitrate } : undefined;
                    sessions[session] = { itemId: String(raw.ratingKey), method: method,
                        duration: raw.duration || selected.duration, partId: part.id, endpoint: endpoint };
                    return {
                        url: method === 'DirectPlay' ? partUrl(part.key) : server + endpoint + 'start.m3u8?' + query(parameters),
                        headers: { 'X-Plex-Token': token, 'X-Plex-Client-Identifier': String(device.id || 'spool'),
                            'X-Plex-Session-Identifier': session },
                        variantId: String(selected.id), playSessionId: session, playMethod: method,
                        source: plan.source, delivery: delivery,
                        timelineOriginTicks: method === 'DirectPlay' || positionMs === 0 ? '0' : String(positionMs) + '0000',
                        container: method === 'DirectPlay' ? selected.container || '' : 'mpegts',
                        streams: (outputPart.Stream || []).map(mapStream).filter(s => s.type), segments: segments(raw),
                        trickplay: args.videoPreviews && kind === 'video' ? trickplay(part, server, { 'X-Plex-Token': token }) : undefined
                    };
                }
                if (plan.direct)
                    return resolved(part, 'DirectPlay');
                if (kind === 'music')
                    return resolved({ Stream: [] }, 'Transcode');
                // Ask the server before returning a URL: disabled transcoding,
                // insufficient permissions and rejected quality must surface here.
                return request(host, 'GET', endpoint + 'decision', parameters).then(decision => {
                    const box = container(decision);
                    if (['generalDecisionCode', 'mdeDecisionCode', 'transcodeDecisionCode']
                        .some(key => Number(box[key]) >= 2000))
                        throw new Error('transcode_unavailable');
                    const output = ((((box.Metadata || [])[0] || {}).Media) || [])[0];
                    const outputPart = output && (output.Part || [])[0];
                    if (!outputPart)
                        throw new Error('transcode_unavailable');
                    const outputVideo = (outputPart.Stream || []).find(s => s.streamType === 1);
                    const videoDecision = outputVideo && outputVideo.decision;
                    const copied = videoDecision === 'copy' || outputPart.decision === 'copy';
                    // Remuxing is a preference, not permission to lose original
                    // quality. The Chrome profile can re-encode a compatible
                    // HEVC source even when copying was permitted; keep the
                    // original that already satisfies the actual device limits.
                    if (plan.directStream && outputVideo && !copied)
                        return resolved(part, 'DirectPlay');
                    if (!outputVideo || outputPart.decision === 'directplay')
                        throw new Error('transcode_unavailable');
                    if (Number(output.bitrate) * 1000 > plan.ceiling || plan.height
                        && Number((outputVideo && outputVideo.height) || output.height) > plan.height)
                        throw new Error('quality_unavailable');
                    if (!plan.directStream && copied)
                        throw new Error('quality_unavailable');
                    if (args.restrictVideoCodecs && outputVideo && (args.videoCodecs || [])
                        .map(c => String(c).toLowerCase()).indexOf(String(outputVideo.codec || '').toLowerCase()) < 0)
                        throw new Error('unsupported_transcode_codec');
                    return resolved(outputPart, copied ? 'DirectStream' : 'Transcode', output.bitrate);
                });
            });
        },
        speedTest: (args, host) => {
            if (capabilities['speedTest'] !== true)
                throw new Error('unsupported_capability');
            const probeHeaders = headers(device, token);
            delete probeHeaders.Accept;
            const seen = new Set();
            let probes = 0;
            let failure = null;
            return request(host, 'GET', '/library/sections').then(result => {
                const types = { movie: 1, show: 4, artist: 10 };
                const libraries = (container(result).Directory || []).filter(d => types[d.type]).slice(0, 8);
                function find(index) {
                    if (index >= libraries.length || probes >= 3)
                        throw failure || new Error('speed_test_unavailable');
                    const library = libraries[index];
                    return request(host, 'GET', '/library/sections/' + segment(String(library.key)) + '/all',
                        { type: types[library.type], 'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': 32 }).then(result => {
                        const candidates = [];
                        for (const row of container(result).Metadata || []) {
                            for (const media of row.Media || []) {
                                for (const part of media.Part || []) {
                                    if (Number(part.size) >= 4 * 1024 * 1024 && part.exists !== false
                                        && part.accessible !== false && /^\/library\/parts\//.test(part.key || '')
                                        && !seen.has(part.key)) {
                                        seen.add(part.key);
                                        candidates.push(part.key);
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
                            return host.speedTest({ url: partUrl(candidates[candidate]), headers: probeHeaders,
                                range: true }).then(value => value, error => {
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
            .then(result => ({ segments: segments((container(result).Metadata || [])[0]) })),
        report: (args, host) => {
            const state = { start: 'playing', progress: args.paused ? 'paused' : 'playing', stop: 'stopped' }[args.event];
            if (!state)
                throw new Error('invalid_report');
            const playback = sessions[args.playSessionId] || {};
            if (playback.itemId && playback.itemId !== args.itemId)
                throw new Error('invalid_report');
            const positionMs = milliseconds(args.positionTicks);
            if (args.event !== 'stop')
                queueReporter.update(args.queue, args.queueIndex);
            const timeline = args.event === 'stop' && playback.timelineStopped ? Promise.resolve({})
                : request(host, 'GET', '/:/timeline', Object.assign({ ratingKey: args.itemId,
                    key: metadata(args.itemId), state: state, time: positionMs,
                    duration: playback.duration, partID: playback.partId,
                    'X-Plex-Session-Identifier': args.playSessionId }, queueReporter.timeline(args.itemId))).then(() => {
                    if (args.event === 'start')
                        playback.started = true;
                    if (args.event === 'stop')
                        playback.timelineStopped = true;
                    return {};
                });
            if (args.event !== 'stop')
                return timeline;
            queueReporter.stop();
            const transcode = (playback.method || args.playMethod) === 'Transcode'
                || (playback.method || args.playMethod) === 'DirectStream';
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
            return timeline.then(() => stop().then(() => {
                delete sessions[args.playSessionId];
                return {};
            }), error => stop().then(() => { throw error; }, () => { throw error; }));
        },

        favorite: (args, host) => request(host, 'PUT', '/:/rate', { key: args.itemId, identifier: library,
            rating: args.value ? 10 : -1 }).then(() => ({})),
        played: (args, host) => request(host, 'GET', args.value ? '/:/scrobble' : '/:/unscrobble',
            { key: args.itemId, identifier: library }).then(() => ({})),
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
                const raw = (container(result).Metadata || [])[0] || {};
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
                    const box = container(result);
                    const rows = box.Metadata || box.Directory || [];
                    const exhausted = rows.length === 0 || (Number.isSafeInteger(box.totalSize)
                        ? first + rows.length >= box.totalSize : rows.length < limit);
                    return { items: rows.filter(row => writable(row) && !denied.has('edit:' + row.ratingKey)
                        && (!collections || !row.subtype || row.subtype === raw.type))
                        .map(row => ({ id: String(row.ratingKey), title: row.title || '' })),
                    cursor: exhausted ? null : String(first + rows.length), exhausted: exhausted };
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
            if (disconnect)
                disconnect();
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
