// SPDX-License-Identifier: MPL-2.0
// Plex's notification socket, as Spool `changed` events. A library scan
// sends a burst of timeline entries; they become one change a few seconds
// after the burst, rather than one reload each.
import { records } from './items.mjs';

// Timeline states: 5 is an item finished processing, 9 one deleted.
const settled = [5, 9];

export function translate(message, emit, later) {
    const box = message && message.NotificationContainer || {};
    if (box.type === 'timeline') {
        if (records(box.TimelineEntry).some(e => settled.includes(Number(e.state)) || e.metadataState === 'deleted'))
            later();
    } else if (box.type === 'playing') {
        // Another client stopped playing: its position and watched state moved.
        for (const session of records(box.PlaySessionStateNotification)) {
            if (session.state === 'stopped' && session.ratingKey)
                emit('changed', { itemId: String(session.ratingKey) });
        }
    }
}

// Opens the socket and reopens it after a drop or a refused open, backing
// off up to a minute. Returns a function that closes it for good and cancels
// a pending reopen.
export function connect(host, url, headers) {
    let socket = null;
    let stopped = false;
    let failures = 0;
    let pending = false;
    // Only the newest reopen runs.
    let retries = 0;
    const later = () => {
        if (pending)
            return;
        pending = true;
        host.delay(5000).then(() => {
            pending = false;
            if (!stopped)
                host.emit('changed', {});
        }, () => { pending = false; });
    };
    function retry() {
        if (stopped)
            return;
        const generation = ++retries;
        failures += 1;
        host.delay(Math.min(60, 2 ** Math.min(failures, 6)) * 1000).then(() => {
            if (!stopped && generation === retries)
                open();
        }, () => {});
    }
    function open() {
        if (stopped || socket)
            return;
        let connection;
        try {
            connection = host.socket(url, { headers: headers });
        } catch (error) {
            // socket_denied: the host may allow it later (an origin grant, a
            // free socket slot), so it is tried again like a dropped socket.
            retry();
            return;
        }
        socket = connection;
        const current = () => !stopped && socket === connection;
        connection.onopen = () => {
            if (current())
                failures = 0;
        };
        connection.onmessage = text => {
            if (!current()) return;
            try {
                translate(JSON.parse(text), host.emit, later);
            } catch (error) {}
        };
        connection.onclose = () => {
            if (socket !== connection)
                return;
            socket = null;
            retry();
        };
    }
    open();
    return () => {
        stopped = true;
        if (socket)
            socket.close();
    };
}
