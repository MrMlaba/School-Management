// Tests for metrics.js — run with:  npm test   (from backend/)
//
// Uses Node's built-in test runner (node:test), so there is nothing to install.
// The /metrics tests start a tiny Express app on a random free port and call it
// with fetch(), exactly like Prometheus would.

const { test, describe, before, after } = require('node:test');
const assert  = require('node:assert/strict');
const express = require('express');
const metrics = require('../metrics');

const { _routeLabel: routeLabel, _quantile: quantile } = metrics;

describe('routeLabel — keeps Prometheus labels to a small, fixed set', () => {
  test('a top-level route keeps its own pattern', () => {
    const req = { route: { path: '/api/system/health' }, baseUrl: '', params: {} };
    assert.equal(routeLabel(req), '/api/system/health');
  });

  test('a mount path with a parameter gets the parameter name back, not the ID', () => {
    const req = {
      route: { path: '/teachers/:id' },
      baseUrl: '/api/system/schools/42',
      params: { schoolId: '42', id: '7' },
    };
    assert.equal(routeLabel(req), '/api/system/schools/:schoolId/teachers/:id');
  });

  test('numeric IDs in a mount path become :id even without params', () => {
    const req = { route: { path: '/' }, baseUrl: '/api/things/123', params: {} };
    assert.equal(routeLabel(req), '/api/things/:id/');
  });

  test('a request stopped by an auth guard is grouped under its area', () => {
    assert.equal(routeLabel({ originalUrl: '/api/teacher/classes/5?x=1' }), '/api/teacher/*');
  });

  test('the system-login rate limiter keeps the login route name', () => {
    assert.equal(routeLabel({ originalUrl: '/api/system/login' }), '/api/system/login');
  });

  test('junk text in a URL never becomes a label', () => {
    assert.equal(routeLabel({ originalUrl: '/api/system/schools/x9-junk/teachers' }), '/api/system/*');
    assert.equal(routeLabel({ originalUrl: '/wp-login.php' }), 'unmatched');
    assert.equal(routeLabel({ originalUrl: '/' }), 'unmatched');
  });
});

describe('quantile — estimates percentiles from histogram buckets', () => {
  // Buckets (seconds): 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, +Inf — cumulative counts.
  test('no requests → null', () => {
    assert.equal(quantile(0.95, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), null);
  });

  test('interpolates inside the bucket that holds the target rank', () => {
    // 100 requests, all between 0.1 s and 0.25 s → the median is half-way: 0.175 s
    const cumulative = [0, 0, 0, 100, 100, 100, 100, 100, 100, 100];
    assert.ok(Math.abs(quantile(0.5, cumulative) - 0.175) < 1e-9);
  });

  test('values beyond the last bucket report its upper bound (10 s)', () => {
    const cumulative = [0, 0, 0, 0, 0, 0, 0, 0, 0, 5];
    assert.equal(quantile(0.95, cumulative), 10);
  });
});

describe('GET /metrics', () => {
  let server;
  let base;
  const TOKEN = 'test-token-1234567890';

  before(async () => {
    const app = express();
    app.use(metrics.httpMetrics);
    app.get('/metrics', metrics.metricsHandler);
    app.get('/items/:id', (req, res) => res.json({ id: req.params.id }));
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.close();
    delete process.env.METRICS_TOKEN;
  });

  test('is switched off (404) when METRICS_TOKEN is not configured', async () => {
    delete process.env.METRICS_TOKEN;
    const res = await fetch(`${base}/metrics`);
    assert.equal(res.status, 404);
  });

  test('refuses a request with no token (401) and says how to authenticate', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    const res = await fetch(`${base}/metrics`);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /^Bearer/);
  });

  test('refuses a wrong token (401)', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    const res = await fetch(`${base}/metrics`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(res.status, 401);
  });

  test('serves Prometheus text with route patterns, not raw URLs', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    await fetch(`${base}/items/42`);
    await fetch(`${base}/items/43`);

    const res  = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const body = await res.text();

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/plain/);
    assert.match(body, /http_requests_total\{method="GET",route="\/items\/:id",status_code="200",app="school-platform",env="[a-z]+"\} 2/);
    assert.doesNotMatch(body, /route="\/items\/42"/);
    assert.doesNotMatch(body, /route="\/metrics"/); // the scraper doesn't count itself
    assert.match(body, /process_cpu_user_seconds_total/); // default Node.js metrics are included
  });
});
