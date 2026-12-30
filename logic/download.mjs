// SPDX-License-Identifier: MPL-2.0
import { asArray, container, isRecord, key, partAvailable, plexFalse as denied, records, ticks } from './items.mjs';
import { playbackPlan } from './profile.mjs';

const endpoint = '/video/:/transcode/universal/';

// Downloads never enter the playback session map or update a watched timeline.
export function createDownloads(options) {
    function download(args, host, browser) {
        if (args.mode !== 'original' && args.mode !== 'transcoded') throw new Error('invalid_download_mode');
        return Promise.all([options.policy(host), options.request(host, 'GET', options.metadata(args.itemId))])
            // These reads may themselves have moved to another address. From
            // here on only this one is used, even if the account moves again.
            .then(answers => options.directServer(host).then(address => answers.concat(address)))
            .then(([policy, result, address]) => {
                const raw = records(container(result).Metadata).find(value => key(value.ratingKey) === args.itemId);
                if (!raw || !['movie', 'episode', 'clip', 'track'].includes(raw.type)) throw new Error('download_unavailable');
                // The host takes this one as said of everything the account asks for.
                if (denied(policy.allowDownload) || denied(policy.allowSync)) throw new Error('download_permission_denied');
                if (denied(raw.allowDownload)) throw new Error('download_unavailable');
                const media = asArray(raw.Media);
                const modeLabel = args.mode === 'original' ? 'Original file' : 'Converted file'
                    + (args.maxHeight ? ' · ' + args.maxHeight + 'p' : '')
                    + (args.maxBitrate ? ' · ' + args.maxBitrate / 1000000 + ' Mbps' : '');
                const label = source => [source.videoResolution, source.editionTitle || raw.editionTitle, source.container]
                    .filter(Boolean).join(' · ') || 'Version ' + String(source.id);
                const candidates = records(media).filter(source => key(source.id) && (!args.variantId || key(source.id) === args.variantId));
                if (!candidates.length) throw new Error('selected_variant_unavailable');
                if (args.partId && !args.variantId && candidates.length > 1) throw new Error('selected_variant_unavailable');
                if (!args.partId && (candidates.length > 1 || asArray(candidates[0].Part).length > 1)) {
                    const choices = [];
                    for (const source of candidates) {
                        const sourceParts = asArray(source.Part);
                        sourceParts.forEach((part, index) => {
                            if (isRecord(part) && key(part.id)) choices.push({ variantId: key(source.id), partId: key(part.id),
                                label: label(source) + (sourceParts.length > 1 ? ' · Part ' + (index + 1) + ' of ' + sourceParts.length : ''),
                                unavailable: !partAvailable(part) });
                        });
                    }
                    if (!choices.length) throw new Error('selected_part_unavailable');
                    // A season takes the first of these for each episode instead of asking.
                    const variants = candidates.filter(source => asArray(source.Part).length === 1 && partAvailable(source.Part[0]))
                        .map(source => ({ id: key(source.id), label: label(source) }));
                    return { pick: { kind: 'downloadPart', itemId: args.itemId, modeLabel: modeLabel, choices: choices,
                        variants: variants, lasting: true } };
                }
                const mediaIndex = media.indexOf(candidates[0]);
                const selected = media[mediaIndex];
                const parts = asArray(selected.Part);
                const partIndex = args.partId ? parts.findIndex(part => isRecord(part) && key(part.id) === args.partId) : 0;
                const part = parts[partIndex];
                if (!partAvailable(part))
                    throw new Error('selected_part_unavailable');
                if (host.isLogEnabled('debug')) host.log('debug', 'Plex download selected',
                    { mode: args.mode, mediaIndex: mediaIndex, partIndex: partIndex, multipart: parts.length > 1 });
                if (browser) return options.browserPart(host, part.key, address);
                if (args.mode === 'original') {
                    const size = Number(part.size);
                    return { url: options.partUrl(part.key, address), container: selected.container || part.container || '',
                        headers: options.headers(), size: Number.isSafeInteger(size) && size > 0 ? size : undefined };
                }
                if (raw.type === 'track' || denied(policy.transcoderVideo) || denied(policy.allowVideoTranscode))
                    throw new Error('download_transcode_unavailable');
                const plan = playbackPlan(Object.assign({}, selected, { Part: [part] }),
                    Object.assign({}, args, { forceTranscode: true }), options.local(address));
                if (plan.bitrateKbps < 1) throw new Error('quality_unavailable');
                const session = 'spool-download-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
                const parameters = { path: options.metadata(args.itemId), mediaIndex: mediaIndex, partIndex: partIndex,
                    protocol: 'http', download: 1, offset: 0, copyts: 1, hasMDE: 1, directPlay: 0,
                    directStream: 0, directStreamAudio: 0, videoQuality: 100, maxVideoBitrate: plan.bitrateKbps,
                    videoResolution: plan.resolution, session: session, 'X-Plex-Session-Identifier': session,
                    'X-Plex-Client-Identifier': options.deviceId, 'X-Plex-Product': 'Spool',
                    'X-Plex-Platform': 'Generic', 'X-Plex-Client-Profile-Name': 'Chrome' };
                if (plan.height) parameters['X-Plex-Client-Profile-Extra'] =
                    'add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.height&value='
                    + plan.height + '&isRequired=true)';
                return options.request(host, 'GET', endpoint + 'decision', parameters, address).then(result => {
                    const box = container(result);
                    const output = asArray((asArray(box.Metadata)[0] || {}).Media)[0];
                    const outputPart = output && asArray(output.Part)[0];
                    const video = outputPart && records(outputPart.Stream).find(stream => Number(stream.streamType) === 1);
                    if (['generalDecisionCode', 'mdeDecisionCode', 'transcodeDecisionCode'].some(key => Number(box[key]) >= 2000)
                        || !video || video.decision !== 'transcode' || outputPart.decision === 'directplay')
                        throw new Error('download_transcode_unavailable');
                    if (Number(output.bitrate) * 1000 > plan.ceiling || plan.height && Number(video.height || output.height) > plan.height)
                        throw new Error('quality_unavailable');
                    if (host.isLogEnabled('debug')) host.log('debug', 'Plex progressive download accepted', { protocol: 'http', container: 'mkv' });
                    return { url: address + endpoint + 'start.mkv?' + options.query(parameters), container: 'mkv',
                        headers: Object.assign(options.headers(), { 'X-Plex-Session-Identifier': session }),
                        // The library's length is that of all parts together.
                        runtimeTicks: ticks(part.duration || (parts.length === 1 ? selected.duration : undefined)),
                        cleanup: { session: session } };
                });
            });
    }
    function release(args, host) {
        const session = args.cleanup && args.cleanup.session;
        if (typeof session !== 'string' || !/^spool-download-[a-z0-9]+$/.test(session)) throw new Error('invalid_download_cleanup');
        return options.request(host, 'GET', endpoint + 'stop', { session: session, 'X-Plex-Session-Identifier': session })
            .then(() => ({}), error => { if (String(error.message || error) !== 'http_404') throw error; return {}; });
    }
    return { download: download, downloadRelease: release };
}
