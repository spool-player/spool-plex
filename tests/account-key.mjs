// SPDX-License-Identifier: MPL-2.0
// The account key is permanent. Spool tells accounts apart by it, so a changed
// key is a new account: the viewer's sign-in, settings and downloads stay with
// the old one. Never change what these checks expect.
import { createSource } from '../logic/provider.mjs';

function key(address, userName, serverName) {
    const answers = {
        'https://plex.tv/api/v2/pins': { id: 1, code: 'ABCD' },
        'https://plex.tv/api/v2/pins/1': { id: 1, authToken: 'user-token' },
        'https://plex.tv/api/v2/user': { id: 5, username: userName, title: userName },
        'https://plex.tv/api/v2/resources': [{ name: serverName, provides: 'server', clientIdentifier: 'machine-1',
            accessToken: 'server-token', owned: true, connections: [{ uri: address, local: false }] }],
        [address + '/']: { MediaContainer: { machineIdentifier: 'machine-1' } }
    };
    const host = {
        device: { id: 'device', name: 'TV', app: 'Spool', version: '1.0' }, emit: () => {}, delay: () => new Promise(() => {}),
        http: url => {
            const answer = answers[url.split('?')[0]];
            return Promise.resolve({ status: answer ? 200 : 404, body: JSON.stringify(answer || {}) });
        }
    };
    const source = createSource({}, host);
    return source.pinStart({}, host).then(pin => source.pinPoll({ id: pin.id }, host))
        .then(result => source.connect({ serverId: result.servers[0].id }, host)).then(result => result.account);
}

export function run() {
    return Promise.all([key('https://home.example:32400', 'Ann', 'Home'), key('https://attic.example:32400', 'Anna', 'Attic')]).then(keys => {
        // Neither the address nor a name is part of it.
        if (keys.some(value => value !== '5@machine-1'))
            throw new Error('account key: expected userId@machineIdentifier, got ' + keys.join(' and '));
    });
}
