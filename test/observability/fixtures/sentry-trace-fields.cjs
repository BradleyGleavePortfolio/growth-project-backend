'use strict';
// A real server with the real reporter options and all default integrations, in its own process so
// the SDK starts before Nest. Every request and every report stays on this machine. Prints, per
// case, what the reporter would send. Made-up values are joined at run time, so the source lines
// in a stack trace never hold one.
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../../..');
require('ts-node').register({ transpileOnly: true, project: path.join(root, 'tsconfig.json') });
const Sentry = require('@sentry/node');
const { buildSentryOptions } = require(path.join(root, 'src/observability/sentry-config.ts'));
let kept = [];
const env = { NODE_ENV: 'test', SENTRY_RELEASE: 'release-1' };
Sentry.init({
  ...buildSentryOptions('https://public@example.invalid/1', env),
  tracesSampleRate: 1,
  transport: () => ({
    send: async ([{ trace }, items]) => {
      kept.push(...items.map(([{ type }, event]) => ({ type, event, trace })));
      return { statusCode: 200 };
    },
    flush: async () => true,
  }),
});
const { Controller, Module, Post } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const axios = require('axios');
const { default: Anthropic } = require('@anthropic-ai/sdk');
const { default: OpenAI } = require('openai');
const { default: Redis } = require('ioredis');
const { createClient } = require('@supabase/supabase-js');
const { HttpExceptionFilter } = require(path.join(root, 'src/filters/http-exception.filter.ts'));
const made = (place) => ['made', 'up', place].join('-');
const json = { 'content-type': 'application/json' };
let vendor = '';
let redis;

async function callVendor() {
  const headers = { apikey: made('fetch-key'), authorization: `Bearer ${made('fetch-token')}` };
  const body = made('fetch-body');
  const place = `/fetch/${made('path')}%40example.test`;
  await fetch(`${vendor}${place}?token=${made('fetch-query')}`, { method: 'POST', headers, body });
}
class ProbeController {
  async ok() {
    await callVendor();
    await axios.post(`${vendor}/axios/${made('hook')}-7?x=${made('query')}`, made('axios-body'), {
      headers: { 'X-API-KEY': made('axios-key') },
    });
    const options = { auth: { persistSession: false } };
    await createClient(vendor, made('supabase-key'), options).auth.getUser(made('supabase-jwt'));
    const [apiKey, content] = [made('model-key'), made('model-words')];
    const ask = { model: 'model-x', max_tokens: 1, messages: [{ role: 'user', content }] };
    await new Anthropic({ apiKey, baseURL: vendor }).messages.create(ask);
    await new OpenAI({ apiKey, baseURL: vendor }).chat.completions.create(ask);
    await redis.get(made('redis-key'));
    await redis.eval('return 1', 1, made('redis-key'), made('redis-value'));
    return { ok: true };
  }
  async fail() {
    await callVendor();
    // The runtime refuses this header and quotes it in the error it throws.
    await fetch(vendor, { headers: { authorization: `Bearer ${made('refused')}\nx` } });
  }
  odd() {
    throw Object.assign(new Error('x'), { message: { token: made('odd-message') } });
  }
  async own() {
    await callVendor();
    console.warn(made('console'));
    let thrown = false;
    Sentry.getCurrentScope().addEventProcessor((event) => {
      if (thrown) return event;
      thrown = true;
      throw new Error('a step of the reporter failed');
    });
    Sentry.captureException(new Error('x'));
  }
}
const CASES = ['ok', 'fail', 'odd', 'own'];
for (const name of CASES) {
  const descriptor = Object.getOwnPropertyDescriptor(ProbeController.prototype, name);
  Post(`${name}/:id`)(ProbeController.prototype, name, descriptor);
}
Controller('probe')(ProbeController);
class ProbeModule {}
Module({ controllers: [ProbeController] })(ProbeModule);

// The caller, in a process without the reporter: one request with every kind of private value.
const headers = {
  Authorization: `Bearer ${made('token')}`,
  COOKIE: `sb-access-token=${made('session')}; plain=${made('cookie')}`,
  'x-api-key': made('api-key'),
  'X-Recent-Auth-Token': made('recent-auth'),
  'Stripe-Signature': made('signature'),
  'X-Brand-New-Header': made('new-header'),
  Referer: `https://example.test/?a=${made('referer')}`,
  'X-Forwarded-For': '203.0.113.9',
  ...json,
};
const body = JSON.stringify({ email: `${made('email')}@example.test`, password: made('password') });
const CALL = `const [url, headers, body] = process.argv.slice(1);
  require('http').request(url, { method: 'POST', headers: JSON.parse(headers) }, (res) => {
    res.resume().on('end', () => console.log(res.statusCode));
  }).end(body);`;

async function main() {
  const answer = {
    id: 'x',
    type: 'message',
    role: 'assistant',
    content: [],
    choices: [],
    usage: {},
  };
  const seen = [];
  const outside = http.createServer((req, res) => {
    seen.push(req.url.split(/[?]|.made-up/)[0]);
    req.resume().on('end', () => res.writeHead(200, json).end(JSON.stringify(answer)));
  });
  const listen = (server) =>
    new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));
  vendor = `http://127.0.0.1:${await listen(outside)}`;
  const redisServer = net.createServer((socket) =>
    socket.on('data', (d) => socket.write('+OK\r\n'.repeat(`${d}`.match(/^\*\d/gm)?.length ?? 0))),
  );
  redis = new Redis(await listen(redisServer), '127.0.0.1', { enableReadyCheck: false });
  const app = await NestFactory.create(ProbeModule, { logger: false });
  // Answered before any route is known.
  app.use((req, res, next) => (/^\/early/.test(req.url) ? res.status(400).json({}) : next()));
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const out = {};
  for (const name of [...CASES, 'early']) {
    kept = [];
    const url = `${await app.getUrl()}/${name === 'early' ? '' : 'probe/'}${name}`;
    const args = ['-e', CALL, `${url}/${made('id')}?token=${made('query')}`];
    const status = await new Promise((done) => {
      const caller = spawn(process.execPath, [...args, JSON.stringify(headers), body]);
      caller.stdout.once('data', (text) => done(Number(text)));
    });
    await new Promise((done) => setTimeout(done, 300)); // the trace closes after the answer
    await Sentry.flush(5000);
    out[name] = { status, items: kept };
  }
  process.stdout.write(JSON.stringify({ seen, ...out }), () => process.exit(0));
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
