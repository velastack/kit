import type { RequestEvent } from '@sveltejs/kit';

/**
 * The visitor's address, or null when there is none to give. `getClientAddress()`
 * throws while prerendering, and under adapter-node when `ADDRESS_HEADER` is set
 * but the request lacks it.
 */
const clientAddress = (event: RequestEvent): string | null => {
	try {
		return event.getClientAddress() || null;
	} catch {
		return null;
	}
};

/**
 * Headers that are about one connection, not about the request: what a client
 * and the next server say to each other, which the server after that has no
 * use for (RFC 9110 §7.6.1). `expect` is here too: by the time a request
 * reaches this code, the server in front has answered it.
 *
 * `fetch` does more than ignore these. It refuses to send `expect`,
 * `transfer-encoding`, `keep-alive` and `upgrade` at all, so a request that
 * carried one (curl adds `Expect: 100-continue` to any body over a kilobyte)
 * could not be proxied.
 */
const HOP_BY_HOP = [
	'connection',
	'expect',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'proxy-connection',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade'
];

/** Remove the hop-by-hop headers, and whichever others `Connection` names. */
const stripHopByHop = (headers: Headers) => {
	const named = (headers.get('connection') ?? '')
		.split(',')
		.map((name) => name.trim().toLowerCase())
		.filter(Boolean);
	for (const name of [...HOP_BY_HOP, ...named]) {
		try {
			headers.delete(name);
		} catch {
			// `Connection` can name anything, including what is not a header name
		}
	}
};

/**
 * Forward the current request to `urlPath` and return the upstream response
 * as-is.
 *
 * Hop-by-hop and length headers are stripped in both directions,
 * `accept-encoding` is pinned to `identity` so the body can be streamed
 * through untouched, and `x-forwarded-for` is set from
 * `event.getClientAddress()`.
 *
 * When the upstream cannot be reached the answer is a `502`, not a thrown
 * error: an upstream that is restarting is an ordinary thing for a proxy to
 * meet, and to a caller it should look like one.
 */
export const proxy = async (urlPath: string, event: RequestEvent) => {
	const proxiedUrl = new URL(urlPath);

	// Copy rather than mutate: `event.request.headers` is visible to every later
	// hook in the chain, and callers do not expect a proxy to rewrite it.
	const headers = new Headers(event.request.headers);

	stripHopByHop(headers);

	// `host`, not `hostname`: the port is part of the name.
	headers.set('host', proxiedUrl.host);

	headers.set('accept-encoding', 'identity');

	headers.delete('content-length');

	// Whatever X-Forwarded-For came in is the client's to write unless a proxy
	// in front replaced it, so say who is asking from what SvelteKit resolved.
	headers.delete('x-forwarded-for');
	const address = clientAddress(event);
	if (address) headers.set('x-forwarded-for', address);

	let res: Response;
	try {
		res = await fetch(proxiedUrl, {
			method: event.request.method,
			headers,
			body: event.request.body,
			...(event.request.body ? { duplex: 'half' } : {})
		});
	} catch (error) {
		console.error(`proxy: no answer from ${proxiedUrl.origin}`, error);
		return new Response('Bad Gateway', {
			status: 502,
			headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
		});
	}

	const responseHeaders = new Headers(res.headers);
	stripHopByHop(responseHeaders);

	return new Response(res.body, {
		headers: responseHeaders,
		status: res.status,
		statusText: res.statusText
	});
};
