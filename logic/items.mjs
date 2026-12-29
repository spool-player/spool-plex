// SPDX-License-Identifier: MPL-2.0
// Plex JSON to Spool's normalized shapes (see sdk/provider.d.ts).

const types = {
    movie: 'Movie', show: 'Series', season: 'Season', episode: 'Episode', artist: 'MusicArtist', album: 'MusicAlbum',
    track: 'Audio', collection: 'BoxSet', playlist: 'Playlist', clip: 'Video', extra: 'Video', photo: 'Photo', photoalbum: 'PhotoAlbum'
};

export const collectionTypes = { movie: 'movies', show: 'tvshows', artist: 'music', photo: 'photos' };

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const asArray = value => Array.isArray(value) ? value : [];
export const records = value => asArray(value).filter(isRecord);
export const plexFlag = value => value === true || value === 1 || value === '1';
export const plexFalse = value => value === false || value === 0 || value === '0';

// Plex counts milliseconds; Spool counts 100 ns ticks as decimal strings.
export function ticks(milliseconds) {
    if (typeof milliseconds !== 'number' && !(typeof milliseconds === 'string' && /^\d+$/.test(milliseconds)))
        return undefined;
    const value = Number(milliseconds);
    return Number.isSafeInteger(value) && value >= 0 && value <= 922337203685477
        ? (value === 0 ? '0' : String(value) + '0000') : undefined;
}

export function milliseconds(ticksValue) {
    if (ticksValue === undefined)
        ticksValue = '0';
    if (typeof ticksValue === 'number' && Number.isSafeInteger(ticksValue))
        ticksValue = String(ticksValue);
    if (typeof ticksValue !== 'string' || !/^(0|[1-9][0-9]*)$/.test(ticksValue)
        || ticksValue.length > 19 || (ticksValue.length === 19 && ticksValue > '9223372036854775807'))
        throw new Error('invalid_position');
    // Divide the exact decimal first. The quotient of any nonnegative int64
    // tick value fits in a safe JS integer; converting before division does not.
    return ticksValue.length <= 4 ? 0 : Number(ticksValue.slice(0, -4));
}

function date(seconds) {
    const time = finiteNumber(seconds) * 1000;
    return time > 0 && time <= 8640000000000000 ? new Date(time).toISOString() : '';
}

export function key(value) {
    return typeof value === 'string' && value ? value : Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
}

// Keep server-relative paths within their Plex route and use our token header,
// even when the server includes a token query parameter in a resource key.
export function resourcePath(value, route) {
    if (typeof value !== 'string' || /[\\#\x00-\x20\x7f]/.test(value)) return '';
    const split = value.indexOf('?');
    const path = split < 0 ? value : value.slice(0, split);
    if (!route.test(path)) return '';
    try {
        const decoded = decodeURIComponent(path);
        if (/[\\?#\x00-\x1f\x7f]/.test(decoded) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)) return '';
        if (split < 0) return path;
        const query = value.slice(split + 1).split('&').filter(parameter =>
            decodeURIComponent(parameter.split('=')[0]).toLowerCase() !== 'x-plex-token').join('&');
        return query ? path + '?' + query : path;
    } catch (error) {
        return '';
    }
}

export const partPath = value => resourcePath(value, /^\/library\/parts\/[^/]/);
export const ivaPath = value => resourcePath(value, /^\/services\/iva\/assets\/\d+\/video\.mp4$/);
export const partAvailable = (part, allowIva = false) => isRecord(part) && !plexFalse(part.exists)
    && !plexFalse(part.accessible) && Boolean(partPath(part.key) || (allowIva && ivaPath(part.key)));

const guids = { imdb: 'Imdb', tmdb: 'Tmdb', tvdb: 'Tvdb' };
function externalIds(raw) {
    const ids = {};
    for (const guid of records(raw.Guid)) {
        const match = /^(imdb|tmdb|tvdb):\/\/([^/?#]+)/i.exec(String(guid.id || ''));
        if (match)
            ids[guids[match[1].toLowerCase()]] = match[2];
    }
    // Older agents expose a single guid instead of Guid[]. TVDb episode
    // paths start with the show's ID, so they are not episode identities.
    const legacy = /^(?:com\.plexapp\.agents\.)?(imdb|themoviedb|thetvdb):\/\/([^/?#]+)(?:[/?#]|$)/i
        .exec(String(raw.guid || ''));
    if (legacy && (raw.type === 'movie' || raw.type === 'show')) {
        const namespace = { imdb: 'Imdb', themoviedb: 'Tmdb', thetvdb: 'Tvdb' }[legacy[1].toLowerCase()];
        if (!ids[namespace])
            ids[namespace] = legacy[2];
    }
    return ids;
}

export function finiteNumber(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return 0;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
}

function range(raw) {
    if (plexFlag(raw.DOVIPresent))
        return 'DOVI';
    return raw.colorTrc === 'smpte2084' ? 'HDR10' : raw.colorTrc === 'arib-std-b67' ? 'HLG' : '';
}

export function stream(raw) {
    const type = { 1: 'Video', 2: 'Audio', 3: 'Subtitle' }[raw.streamType];
    const hdr = range(raw);
    return {
        // Sidecar subtitles have no index in the file.
        index: ((typeof raw.index === 'string' && /^\d+$/.test(raw.index)) || typeof raw.index === 'number')
            && Number.isSafeInteger(Number(raw.index)) && Number(raw.index) >= 0 ? Number(raw.index) : -1,
        type: type, codec: raw.codec || '',
        profile: raw.profile || '', language: raw.languageTag || raw.languageCode || '',
        title: raw.extendedDisplayTitle || raw.displayTitle || raw.title || '',
        width: finiteNumber(raw.width), height: finiteNumber(raw.height), frameRate: finiteNumber(raw.frameRate),
        bitrate: finiteNumber(Number(raw.bitrate) * 1000), bitDepth: finiteNumber(raw.bitDepth), channels: finiteNumber(raw.channels),
        sampleRate: finiteNumber(raw.samplingRate), range: type === 'Video' ? (hdr ? 'HDR' : 'SDR') : '',
        rangeType: type === 'Video' ? hdr || 'SDR' : '', default: plexFlag(raw.default), forced: plexFlag(raw.forced),
        external: type === 'Subtitle' && typeof raw.key === 'string' && Boolean(raw.key), interlaced: raw.scanType === 'interlaced'
    };
}

// Hash full server paths into an opaque file identity so multi-episode
// splits sharing one file collapse without exposing the server's layout.
// Shipped in 0.2.4: the app stores these identities, so the hash is fixed.
function hashString(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    let h3 = 0x243f6a88;
    let h4 = 0xb7e15162;
    for (let i = 0; i < text.length; ++i) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
        h3 = Math.imul((h3 << 5) - h3 + c, 0xc2b2ae35);
        h4 = Math.imul(h4 ^ (c * 31 + i), 0x27d4eb2f);
    }
    const hex = value => (value >>> 0).toString(16).padStart(8, '0');
    return hex(h1) + hex(h2) + hex(h3) + hex(h4);
}

function mediaFileId(raw) {
    for (const media of records(raw.Media)) {
        const part = records(media.Part)[0];
        if (!part)
            continue;
        if (typeof part.file === 'string' && part.file.trim())
            return 'file:' + hashString(part.file.trim());
        if (typeof part.key === 'string' && part.key.trim())
            return 'part:' + hashString(part.key.trim());
    }
    return undefined;
}

// Only the file name leaves the server: full paths reveal its layout.
function variant(raw) {
    const part = records(raw.Part)[0] || {};
    const size = typeof part.size === 'string' && /^(0|[1-9][0-9]*)$/.test(part.size)
        && (part.size.length < 19 || part.size.length === 19 && part.size <= '9223372036854775807')
        ? part.size : Number.isSafeInteger(part.size) && part.size >= 0 ? String(part.size) : undefined;
    const streams = records(part.Stream).map(stream).filter(s => s.type);
    const video = streams.find(s => s.type === 'Video');
    // Library rows commonly advertise video analysis only on Media, without
    // detailed Part.Stream entries. Keep that source analysis in the menu.
    if (video) {
        video.width = video.width || finiteNumber(raw.width);
        video.height = video.height || finiteNumber(raw.height);
    } else if (raw.videoCodec || raw.width || raw.height) {
        streams.unshift(stream({ streamType: 1, codec: raw.videoCodec, width: raw.width, height: raw.height }));
    }
    return {
        id: key(raw.id), label: [typeof raw.videoResolution === 'string' && raw.videoResolution.toUpperCase(), raw.editionTitle]
            .filter(Boolean).join(' · '),
        container: raw.container || part.container || '', filename: String(part.file || '').split(/[\\/]/).pop(),
        sizeBytes: size, bitrate: finiteNumber(Number(raw.bitrate) * 1000),
        runtimeTicks: ticks(raw.duration), streams: streams
    };
}

function people(raw) {
    const section = key(raw.librarySectionID) || '';
    const list = [];
    // A person is a tag within one library: its id says which, and which
    // kind of credit, so their other work can be listed from it.
    for (const [field, type, filter] of [['Director', 'Director', 'director'], ['Writer', 'Writer', 'writer'],
        ['Role', 'Actor', 'actor']]) {
        for (const person of records(raw[field])) {
            if (person.id !== undefined && section)
                list.push({ id: section + '/' + filter + '/' + person.id, name: person.tag || '', type: type,
                    role: person.role || '', imageTag: person.thumb || '' });
        }
    }
    return list;
}

const leafTypes = new Set(['movie', 'episode', 'clip', 'track']);
const unplayedContainerTypes = new Set(['show', 'season', 'collection']);

function count(value) {
    if (typeof value === 'string') {
        if (!/^\d+$/.test(value)) return undefined;
        value = Number(value);
    }
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function item(raw) {
    const id = raw && key(raw.ratingKey);
    if (!id)
        throw new Error('missing_id');
    const trailer = (raw.type === 'clip' || raw.type === 'extra')
        && (raw.extraType == null ? raw.subtype === 'trailer' : raw.extraType === 1 || raw.extraType === '1');
    const type = trailer ? 'Trailer'
        : typeof raw.type === 'string' && Object.prototype.hasOwnProperty.call(types, raw.type) ? types[raw.type] : 'Folder';
    const episode = raw.type === 'episode';
    const season = raw.type === 'season';
    const track = raw.type === 'track';
    const leaves = count(raw.leafCount) || 0;
    const viewed = count(raw.viewedLeafCount);
    const result = {
        id: id, title: raw.title || '', sortName: raw.titleSort || raw.title || '', type: type,
        entryId: typeof raw.playlistItemID === 'string' && raw.playlistItemID
            ? raw.playlistItemID : Number.isSafeInteger(raw.playlistItemID) ? String(raw.playlistItemID) : undefined,
        overview: raw.summary || '', year: raw.year || 0, runtimeTicks: ticks(raw.duration),
        resumeTicks: ticks(raw.viewOffset), favorite: Number(raw.userRating) >= 10,
        // Only leaf items fall back to viewCount; container viewCount aggregates episode views.
        played: leafTypes.has(raw.type) ? Number(raw.viewCount) > 0 : leaves > 0 && viewed !== undefined && viewed >= leaves,
        unplayedCount: unplayedContainerTypes.has(raw.type) && leaves > 0 && viewed !== undefined
            ? Math.max(0, leaves - viewed) : undefined,
        playCount: raw.viewCount || 0, datePlayed: date(raw.lastViewedAt), dateCreated: date(raw.addedAt),
        dateUpdated: date(raw.updatedAt), premiereDate: raw.originallyAvailableAt ? raw.originallyAvailableAt + 'T00:00:00Z' : '',
        childCount: raw.childCount || leaves || 0,
        seriesId: episode ? key(raw.grandparentRatingKey) : season ? key(raw.parentRatingKey) : undefined,
        seriesName: episode ? raw.grandparentTitle || '' : season ? raw.parentTitle || '' : '',
        seasonId: episode ? key(raw.parentRatingKey) : undefined,
        season: episode && Number.isInteger(raw.parentIndex) ? raw.parentIndex : undefined,
        episode: Number.isInteger(raw.index) && (episode || season || track) ? raw.index : undefined,
        mediaFileId: mediaFileId(raw),
        album: track ? raw.parentTitle || '' : '', albumId: track ? key(raw.parentRatingKey) : undefined,
        albumArtist: track ? raw.grandparentTitle || '' : raw.type === 'album' ? raw.parentTitle || '' : '',
        posterTag: raw.thumb || '', thumbTag: episode ? raw.thumb || '' : '',
        backdropTag: raw.art || raw.grandparentArt || '',
        logoTag: (records(raw.Image).find(image => image.type === 'clearLogo') || {}).url || '',
        seriesPosterTag: episode ? raw.grandparentThumb || '' : season ? raw.parentThumb || '' : '',
        albumPosterTag: track ? raw.parentThumb || '' : '',
        genres: records(raw.Genre).map(genre => genre.tag).filter(tag => typeof tag === 'string' && tag),
        studios: raw.studio ? [raw.studio] : [],
        officialRating: raw.contentRating || '', communityRating: finiteNumber(raw.audienceRating || raw.rating),
        criticRating: Math.round(finiteNumber(raw.rating) * 10), externalIds: externalIds(raw)
    };
    const credits = people(raw);
    if (credits.length > 0)
        result.people = credits;
    if (Array.isArray(raw.Media)) {
        // The host preselects the first edition.
        const editions = records(raw.Media).filter(media => key(media.id));
        result.variants = editions.filter(media => records(media.Part).length === 1)
            .concat(editions.filter(media => records(media.Part).length !== 1)).map(variant);
    }
    return result;
}

export function container(result) {
    return result && isRecord(result.MediaContainer) ? result.MediaContainer : {};
}

export function itemRows(result) {
    const box = container(result);
    return Array.isArray(box.Metadata) ? box.Metadata : asArray(box.Directory);
}

export function pageWindow(result, first, limit) {
    const rows = itemRows(result);
    const size = container(result).totalSize;
    const count = typeof size === 'string' && /^\d+$/.test(size) ? Number(size) : size;
    const end = first + rows.length;
    if (!Number.isSafeInteger(end)) throw new Error('invalid_cursor');
    const total = Number.isSafeInteger(count) && count >= 0 && (rows.length ? count >= end : count <= first) ? count : null;
    const exhausted = rows.length === 0 || (total !== null ? end >= total : rows.length < limit);
    return { rows: records(rows).filter(row => key(row.ratingKey)), total: total, exhausted: exhausted,
        cursor: exhausted ? null : String(end) };
}

export function page(result, first, limit, positional = false) {
    const window = pageWindow(result, first, limit);
    const mapped = { items: window.rows.map(item), total: window.total, exhausted: window.exhausted, cursor: window.cursor };
    if (positional)
        mapped.seekable = mapped.total !== null && mapped.items.length === itemRows(result).length
            && mapped.items.length === Math.min(limit, Math.max(0, mapped.total - first));
    return mapped;
}

// Plex marks intros and credits on the item it describes.
export function segments(raw) {
    const kinds = { intro: 'Intro', credits: 'Outro', commercial: 'Commercial' };
    const result = [];
    for (const marker of records(raw && raw.Marker)) {
        if (!Object.prototype.hasOwnProperty.call(kinds, marker.type)) continue;
        const start = ticks(marker.startTimeOffset);
        const end = ticks(marker.endTimeOffset);
        if (start !== undefined && end !== undefined && Number(marker.startTimeOffset) < Number(marker.endTimeOffset))
            result.push({ type: kinds[marker.type], startTicks: start, endTicks: end });
    }
    return result;
}

// The server advertises BIF indexes on the original media part, not the
// transcoder's output. Never infer an index when the advertised list is empty.
export function trickplay(part, server, headers) {
    if (!part || !/^\d+$/.test(String(part.id)) || typeof part.indexes !== 'string')
        return undefined;
    const indexes = part.indexes.split(',').map(value => value.trim());
    const index = indexes.indexOf('hd') >= 0 ? 'hd' : indexes.indexOf('sd') >= 0 ? 'sd' : '';
    return index ? { format: 'bif', url: server + '/library/parts/' + part.id + '/indexes/' + index
        + '?interval=10000', headers: headers } : undefined;
}
