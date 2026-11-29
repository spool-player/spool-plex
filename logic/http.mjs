// SPDX-License-Identifier: MPL-2.0

const hostErrors = new Set(['network_error', 'origin_denied', 'operation_cancelled', 'action_cancelled',
    'cancelled', 'operation_timeout', 'request_denied', 'method_denied', 'request_limit', 'header_denied',
    'response_limit', 'unsupported_capability', 'invalid_sample']);

// Host rejections and parser messages may contain request URLs, headers or
// fragments of response bodies. Only forward codes understood by Spool.
export function transport(call) {
    const failure = error => {
        const code = error && error.message || error;
        throw new Error(hostErrors.has(code) || typeof code === 'string' && /^http_[1-5][0-9]{2}$/.test(code)
            ? code : 'request_failed');
    };
    try {
        return Promise.resolve(call()).catch(failure);
    } catch (error) {
        return Promise.reject(error).catch(failure);
    }
}

export function http(host, url, options) {
    return transport(() => host.http(url, options)).then(response => {
        if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599)
            throw new Error('invalid_response');
        return response;
    });
}

export function json(response) {
    if (response.status < 200 || response.status >= 300)
        throw new Error('http_' + response.status);
    if (response.body === '') return {};
    if (typeof response.body !== 'string') throw new Error('invalid_json');
    try {
        const value = JSON.parse(response.body);
        if (value !== null && typeof value === 'object') return value;
    } catch (error) {}
    throw new Error('invalid_json');
}
