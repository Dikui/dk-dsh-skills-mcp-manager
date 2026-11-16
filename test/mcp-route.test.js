import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { apply, inject } from '../vendor/mcp/lib/index.js';

/*
 * The MCP manager registers a longer prefix than the host's `/api` channel, so
 * the host's cookie gate never sees its requests. These tests pin the route to
 * the host's own trust fence (`connection.requestRejection`) rather than a
 * second, hand-written policy: that is what makes a page opened through the
 * bound LAN address work, and what keeps unauthenticated callers out.
 */

const home = await mkdtemp(join(tmpdir(), 'dsh-mcp-route-'));
const saved = {
  DSH_HOME: process.env.DSH_HOME,
  DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
  DSH_PROFILE: process.env.DSH_PROFILE,
};
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;
delete process.env.DSH_PROFILE;

after(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

function mount({ connection }) {
  const routes = [];
  const ctx = {
    effect: (fn) => fn(),
    get(name) {
      if (name === 'webServer') {
        return { register(route) { routes.push(route); return () => {}; } };
      }
      return name === 'connection' ? connection : undefined;
    },
  };
  apply(ctx, { includeProjectScope: false });
  const route = routes.find((item) => item.path === '/api/dsh-mcp-manager');
  assert.ok(route, 'the MCP route is registered');
  return route;
}

function request({ method = 'GET', url = '/api/dsh-mcp-manager/clients', headers = {} } = {}) {
  return { method, url, headers };
}

function response() {
  return {
    status: 0,
    body: '',
    writableEnded: false,
    writeHead(status) { this.status = status; },
    end(body) { this.body = body ?? ''; this.writableEnded = true; },
  };
}

async function call(route, req) {
  const res = response();
  await route.handler(req, res);
  return { res, payload: res.body ? JSON.parse(res.body) : null };
}

test('the route requires the composition connection service', () => {
  assert.ok(inject.includes('connection'));
});

test('a request through the bound address reaches the host trust fence', async () => {
  const seen = [];
  const route = mount({ connection: { requestRejection(request) { seen.push(request); } } });
  const headers = { host: '203.0.113.7:3080' };
  const { res, payload } = await call(route, request({ headers }));
  assert.equal(res.status, 200);
  assert.equal(payload.ok, true);
  assert.ok(Array.isArray(payload.data.clients));
  assert.deepEqual(seen, [{ headers }], 'the host fence receives the request headers verbatim');
});

test('an unauthenticated request is refused with 401', async () => {
  const route = mount({ connection: { requestRejection: () => 401 } });
  const { res, payload } = await call(route, request());
  assert.equal(res.status, 401);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'error.proto.unauthorized');
});

test('a request outside the host fence is refused with 403', async () => {
  const route = mount({ connection: { requestRejection: () => 403 } });
  const { res, payload } = await call(route, request());
  assert.equal(res.status, 403);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'error.proto.forbidden');
});

test('a missing connection service fails closed', async () => {
  const route = mount({ connection: undefined });
  const { res, payload } = await call(route, request());
  assert.equal(res.status, 503);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'error.proto.unavailable');
});
