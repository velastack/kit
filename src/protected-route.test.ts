import { describe, it, expect } from 'vitest';
import { protectedRouteRedirect } from './protected-route.js';

const base = {
	url: new URL('https://example.com/dashboard?tab=1'),
	protectedRoutes: ['/(app)'],
	loginPath: '/login',
	authenticated: false
};

describe('protectedRouteRedirect', () => {
	it('redirects an unauthenticated request under a protected prefix', () => {
		const res = protectedRouteRedirect({ ...base, routeId: '/(app)/dashboard' });
		expect(res?.status).toBe(302);
		expect(res?.headers.get('location')).toBe('/login?redirect=%2Fdashboard%3Ftab%3D1');
	});

	it('lets an authenticated request through', () => {
		expect(
			protectedRouteRedirect({ ...base, routeId: '/(app)/dashboard', authenticated: true })
		).toBeNull();
	});

	it('lets an unprotected route through', () => {
		expect(protectedRouteRedirect({ ...base, routeId: '/(public)/about' })).toBeNull();
	});

	it('is a no-op with no protected routes configured', () => {
		expect(
			protectedRouteRedirect({ ...base, routeId: '/(app)/x', protectedRoutes: null })
		).toBeNull();
		expect(
			protectedRouteRedirect({ ...base, routeId: '/(app)/x', protectedRoutes: [] })
		).toBeNull();
	});

	it('is a no-op when the route id is unknown', () => {
		expect(protectedRouteRedirect({ ...base, routeId: null })).toBeNull();
	});

	it('protects everything under a prefix, however deep', () => {
		for (const routeId of ['/(app)', '/(app)/a/[id]/b', '/(app)/[...rest]']) {
			expect(protectedRouteRedirect({ ...base, routeId })?.status, routeId).toBe(302);
		}
	});

	it('matches by prefix of the route id, not by path segment', () => {
		// Pinned on purpose: an app that lists `/dash` has `/dashboard` protected,
		// and tightening the match would quietly open it.
		const res = protectedRouteRedirect({
			...base,
			routeId: '/dashboard',
			protectedRoutes: ['/dash']
		});
		expect(res?.status).toBe(302);
	});

	it('brings the visitor back to the exact page, query and all', () => {
		const res = protectedRouteRedirect({
			...base,
			routeId: '/(app)/search',
			url: new URL('https://example.com/search/caf%C3%A9?q=a%26b&next=%2Fx#frag')
		});
		const location = new URL(res!.headers.get('location')!, 'https://example.com');
		expect(location.pathname).toBe('/login');
		expect(location.searchParams.get('redirect')).toBe('/search/caf%C3%A9?q=a%26b&next=%2Fx');
	});

	it('adds to a login path that has a query of its own', () => {
		const res = protectedRouteRedirect({
			...base,
			routeId: '/(app)/dashboard',
			loginPath: '/login?method=otp'
		});
		expect(res?.headers.get('location')).toBe('/login?method=otp&redirect=%2Fdashboard%3Ftab%3D1');
	});

	it('sets no cookie when none is named', () => {
		const res = protectedRouteRedirect({ ...base, routeId: '/(app)/dashboard' });
		expect(res!.headers.getSetCookie()).toEqual([]);
	});

	it('expires each named cookie with HttpOnly and SameSite', () => {
		const res = protectedRouteRedirect({
			...base,
			routeId: '/(app)/dashboard',
			clearCookies: ['pb_auth', 'team']
		});
		const cookies = res!.headers.getSetCookie();
		expect(cookies).toHaveLength(2);
		expect(cookies[0]).toContain('pb_auth=;');
		expect(cookies[0]).toContain('HttpOnly');
		expect(cookies[0]).toContain('SameSite=Lax');
		expect(cookies[1]).toContain('team=;');
	});
});
