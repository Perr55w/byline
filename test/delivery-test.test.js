// Settings → Brief delivery → Send test: one message per configured channel, with the provider's exact error text.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BYLINE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-dlt-'));
let D, db, ntfy, smtp;
const pushes = [];
let ntfyFail = false;

before(async () => {
  ntfy = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      pushes.push({ url: req.url, title: req.headers.title, body: b });
      if (ntfyFail) { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end('{"code":42901,"http":429,"error":"limit reached: too many requests"}'); }
      res.writeHead(200); res.end('{}');
    });
  }).listen(0);
  // a plain-text SMTP server that answers AUTH like Gmail does without an app password
  smtp = net.createServer((sock) => {
    sock.write('220 fake ESMTP\r\n');
    let step = 0;
    sock.on('data', () => {
      step++;
      if (step === 1) sock.write('250-fake\r\n250 AUTH LOGIN\r\n');
      else if (step === 2) sock.write('334 VXNlcm5hbWU6\r\n');
      else if (step === 3) sock.write('334 UGFzc3dvcmQ6\r\n');
      else if (step === 4) sock.write('534-5.7.9 Application-specific password required. For more information, go to\r\n534 5.7.9  https://support.google.com/mail/?p=InvalidSecondFactor x1-20020a\r\n');
    });
  }).listen(0);
  await Promise.all([new Promise(r => ntfy.on('listening', r)), new Promise(r => smtp.on('listening', r))]);
  Object.assign(process.env, {
    NTFY_TOPIC: 'byline-test-topic', NTFY_SERVER: `http://127.0.0.1:${ntfy.address().port}`,
    SMTP_USER: 'me@example.com', SMTP_PASS: 'wrong', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_SECURE: 'false'
  });
  db = await import('../src/db.js');
  D = await import('../src/delivery.js');
});
after(() => { ntfy.close(); smtp.close(); });

test('push test goes out right away, even with the push switch off', async () => {
  const r = await D.sendTest({ channel: 'push' });
  assert.deepEqual(r, { push: { ok: true } });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].url, '/byline-test-topic');
  assert.equal(pushes[0].title, 'Byline test');
});

test('email test needs a recipient; then shows Gmail’s exact error', async () => {
  let r = await D.sendTest({ channel: 'email' });
  assert.equal(r.email.ok, false); assert.equal(r.email.skipped, true);
  assert.match(r.email.error, /Send digest to/);
  db.setSetting('delivery', { email: false, push: false, email_to: 'me@example.com' });
  r = await D.sendTest({ channel: 'email' });
  assert.equal(r.email.ok, false);
  assert.match(r.email.error, /^SMTP 534: 5\.7\.9 Application-specific password required\. For more information, go to 5\.7\.9 https:\/\/support\.google\.com/);
});

test('ntfy errors carry ntfy’s own message; unconfigured channels say what to set', async () => {
  ntfyFail = true;
  let r = await D.sendTest({ channel: 'push' });
  assert.equal(r.push.ok, false);
  assert.equal(r.push.error, 'ntfy HTTP 429: limit reached: too many requests');
  ntfyFail = false;
  delete process.env.NTFY_TOPIC;
  r = await D.sendTest({ channel: 'both' });
  assert.equal(r.push.skipped, true);
  assert.match(r.push.error, /NTFY_TOPIC/);
  assert.ok(r.email);
});
