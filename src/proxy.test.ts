import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { createHash } from 'node:crypto';
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
	type ServerResponse
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { proxy } from './proxy.js';

const makeEvent = (headers: HeadersInit, getClientAddress: () => string) =>
	({
		request: new Request('http://app.test/api/health', { headers }),
		getClientAddress
	}) as unknown as RequestEvent;

/** Proxy the event and return the headers the upstream received. */
const upstreamHeaders = async (event: RequestEvent) => {
	const upstream = vi.fn(
		async (_input: URL | RequestInfo, _init?: RequestInit) => new Response('{}')
	);
	vi.stubGlobal('fetch', upstream);
	await proxy('http://pocketbase.test/api/health', event);
	return new Headers(upstream.mock.calls[0]?.[1]?.headers);
};

describe('proxy', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('sets x-forwarded-for from getClientAddress()', async () => {
		const headers = await upstreamHeaders(makeEvent({}, () => '203.0.113.7'));
		expect(headers.get('x-forwarded-for')).toBe('203.0.113.7');
	});

	it('replaces an x-forwarded-for the client sent', async () => {
		const event = makeEvent({ 'x-forwarded-for': '198.51.100.1' }, () => '203.0.113.7');
		const headers = await upstreamHeaders(event);
		expect(headers.get('x-forwarded-for')).toBe('203.0.113.7');
	});

	it('drops the client-sent header when there is no client address', async () => {
		const event = makeEvent({ 'x-forwarded-for': '198.51.100.1' }, () => {
			throw new Error('Address header was specified but is absent from request');
		});
		const headers = await upstreamHeaders(event);
		expect(headers.has('x-forwarded-for')).toBe(false);
	});
});

describe('proxy, to a server that is really there', () => {
	type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

	let upstream: Server;
	let origin: string;
	let seen: Seen[];
	/** What the upstream does with the next request; echoes by default. */
	let respond: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

	const echo: typeof respond = (req, res, body) => {
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify({ method: req.method, url: req.url, received: body.length }));
	};

	beforeEach(async () => {
		seen = [];
		respond = echo;
		upstream = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk) => chunks.push(chunk));
			req.on('end', () => {
				const body = Buffer.concat(chunks);
				seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
				respond(req, res, body);
			});
		});
		await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
		origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	});

	const eventFor = (path: string, init: RequestInit & { duplex?: 'half' } = {}) =>
		({
			request: new Request(`https://app.test${path}`, init),
			getClientAddress: () => '203.0.113.7'
		}) as unknown as RequestEvent;

	it('forwards the method, path, query and body', async () => {
		const res = await proxy(
			`${origin}/api/collections/posts/records?filter=a%3D%22b%22&page=2`,
			eventFor('/ignored', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: '{"title":"héllo"}'
			})
		);

		expect(res.status).toBe(200);
		expect(seen[0]?.method).toBe('PATCH');
		expect(seen[0]?.url).toBe('/api/collections/posts/records?filter=a%3D%22b%22&page=2');
		expect(seen[0]?.body.toString()).toBe('{"title":"héllo"}');
		expect(seen[0]?.headers['content-type']).toBe('application/json');
	});

	it("names the upstream as the host, port and all, not the app's", async () => {
		await proxy(`${origin}/api/health`, eventFor('/api/health', { headers: { host: 'app.test' } }));

		expect(seen[0]?.headers.host).toBe(new URL(origin).host);
	});

	// What a client and the servers between it and the app say to each other
	// about their own connection. `fetch` refuses to send most of these at
	// all, so passing them on made the proxy fail the request outright.
	it.each([
		// curl adds this to any body over a kilobyte
		['expect', '100-continue'],
		// an upload whose length is not known up front
		['transfer-encoding', 'chunked'],
		['keep-alive', 'timeout=5'],
		['upgrade', 'h2c'],
		['te', 'trailers'],
		['proxy-connection', 'keep-alive'],
		['proxy-authorization', 'Basic eDp5'],
		['trailer', 'x-checksum']
	])('does not pass %s on, and still delivers the request', async (name, value) => {
		const body = 'x'.repeat(2000);

		const res = await proxy(
			`${origin}/api/collections/posts/records`,
			eventFor('/api/collections/posts/records', {
				method: 'POST',
				headers: { [name]: value, 'content-type': 'text/plain' },
				body
			})
		);

		expect(res.status).toBe(200);
		expect(seen[0]?.body.length).toBe(2000);
		if (name !== 'transfer-encoding') expect(seen[0]?.headers[name]).toBeUndefined();
		expect(seen[0]?.headers['proxy-authorization']).toBeUndefined();
	});

	it('drops the headers the Connection header names', async () => {
		await proxy(
			`${origin}/api/health`,
			eventFor('/api/health', {
				headers: { connection: 'close, X-Session-Hop', 'x-session-hop': '1', 'x-kept': '1' }
			})
		);

		expect(seen[0]?.headers['x-session-hop']).toBeUndefined();
		expect(seen[0]?.headers['x-kept']).toBe('1');
	});

	it('passes on what the request is about: cookies, authorization, the forwarded address', async () => {
		await proxy(
			`${origin}/api/health`,
			eventFor('/api/health', {
				headers: {
					cookie: 'pb_auth=abc',
					authorization: 'Bearer token',
					'accept-language': 'es',
					'x-forwarded-for': '10.0.0.1'
				}
			})
		);

		expect(seen[0]?.headers.cookie).toBe('pb_auth=abc');
		expect(seen[0]?.headers.authorization).toBe('Bearer token');
		expect(seen[0]?.headers['accept-language']).toBe('es');
		expect(seen[0]?.headers['x-forwarded-for']).toBe('203.0.113.7');
	});

	it('streams a large upload through, byte for byte', async () => {
		const bytes = new Uint8Array(3_000_000).map((_, i) => (i * 7) % 256);
		// in pieces, with no length announced: how a browser streams a file
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let offset = 0; offset < bytes.length; offset += 64_000) {
					controller.enqueue(bytes.subarray(offset, offset + 64_000));
				}
				controller.close();
			}
		});
		respond = (_req, res, body) => res.end(createHash('sha256').update(body).digest('hex'));

		const res = await proxy(
			`${origin}/api/collections/files/records`,
			eventFor('/upload', { method: 'POST', body: stream, duplex: 'half' })
		);

		expect(await res.text()).toBe(createHash('sha256').update(bytes).digest('hex'));
	});

	it('returns the upstream status, headers and body as they are', async () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
		respond = (_req, res) => {
			res.writeHead(206, {
				'content-type': 'image/png',
				'content-range': 'bytes 0-6/7',
				'cache-control': 'max-age=60',
				'set-cookie': ['a=1; Path=/', 'b=2; Path=/']
			});
			res.end(png);
		};

		const res = await proxy(`${origin}/api/files/c/r/f.png`, eventFor('/api/files/c/r/f.png'));

		expect(res.status).toBe(206);
		expect(res.headers.get('content-type')).toBe('image/png');
		expect(res.headers.get('content-range')).toBe('bytes 0-6/7');
		expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
		expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
	});

	it.each([204, 304])('returns a %i, which has no body', async (status) => {
		respond = (_req, res) => {
			res.writeHead(status);
			res.end();
		};

		const res = await proxy(`${origin}/api/x`, eventFor('/api/x', { method: 'DELETE' }));

		expect(res.status).toBe(status);
		expect(await res.text()).toBe('');
	});

	it("returns PocketBase's own errors untouched", async () => {
		respond = (_req, res) => {
			res.writeHead(401, { 'content-type': 'application/json' });
			res.end('{"status":401,"message":"Missing or invalid authentication.","data":{}}');
		};

		const res = await proxy(`${origin}/api/health`, eventFor('/api/health'));

		expect(res.status).toBe(401);
		expect((await res.json()).message).toBe('Missing or invalid authentication.');
	});

	it("does not pass the upstream's own connection headers back", async () => {
		respond = (_req, res) => {
			res.writeHead(200, { connection: 'keep-alive', 'keep-alive': 'timeout=5' });
			// no length given, so this goes out chunked
			res.write('a');
			res.end('b');
		};

		const res = await proxy(`${origin}/api/health`, eventFor('/api/health'));

		expect(await res.text()).toBe('ab');
		for (const name of ['connection', 'keep-alive', 'transfer-encoding']) {
			expect(res.headers.has(name), name).toBe(false);
		}
	});

	it('hands a stream back while it is still open', async () => {
		// PocketBase's realtime endpoint: events as they happen, for as long as
		// the client stays.
		let finish = () => {};
		respond = (_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('id:1\nevent:PB_CONNECT\ndata:{}\n\n');
			finish = () => res.end();
		};

		const res = await proxy(`${origin}/api/realtime`, eventFor('/api/realtime'));
		const reader = res.body!.getReader();
		const first = await reader.read();

		expect(res.headers.get('content-type')).toBe('text/event-stream');
		expect(new TextDecoder().decode(first.value)).toContain('PB_CONNECT');
		finish();
		expect((await reader.read()).done).toBe(true);
	});

	it('answers 502 when the upstream is not there', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await new Promise((resolve) => upstream.close(resolve));

		const res = await proxy(`${origin}/api/health`, eventFor('/api/health'));

		expect(res.status).toBe(502);
		expect(console.error).toHaveBeenCalled();
	});

	it('answers 502 when the upstream hangs up halfway through the headers', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		respond = (req) => req.socket.destroy();

		const res = await proxy(`${origin}/api/health`, eventFor('/api/health'));

		expect(res.status).toBe(502);
	});
});
