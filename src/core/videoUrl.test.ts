import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIDEO_URL_MAX_LENGTH,
  describeVideoUrlRejection,
  isObviouslyPrivateHost,
  parseVideoImportUrl,
} from './videoUrl.ts';

test('video URL: video site page links and direct file links are accepted as-is', () => {
  const watch = parseVideoImportUrl('  https://www.youtube.com/watch?v=UqoIguqqAK4&list=RDUqoIguqqAK4&start_radio=1 ');
  assert.deepEqual(watch, {
    ok: true,
    url: 'https://www.youtube.com/watch?v=UqoIguqqAK4&list=RDUqoIguqqAK4&start_radio=1',
    host: 'www.youtube.com',
  });
  const file = parseVideoImportUrl('http://cdn.example.com:8080/clips/a%20b.mp4?token=1#t=3');
  assert.equal(file.ok, true);
  assert.equal(file.ok && file.host, 'cdn.example.com');
});

test('video URL: a link pasted without a scheme gets https://', () => {
  const parsed = parseVideoImportUrl('youtu.be/UqoIguqqAK4');
  assert.deepEqual(parsed, { ok: true, url: 'https://youtu.be/UqoIguqqAK4', host: 'youtu.be' });
  const withPort = parseVideoImportUrl('media.example.com:8443/v.mp4');
  assert.equal(withPort.ok && withPort.url, 'https://media.example.com:8443/v.mp4');
});

test('video URL: anything that is not a plain public http(s) link is rejected with a reason', () => {
  const reason = (raw: unknown) => {
    const parsed = parseVideoImportUrl(raw);
    return parsed.ok ? 'ok' : parsed.reason;
  };
  assert.equal(reason(''), 'empty');
  assert.equal(reason(undefined), 'empty');
  assert.equal(reason(`https://example.com/${'a'.repeat(VIDEO_URL_MAX_LENGTH)}`), 'too_long');
  assert.equal(reason('file:///etc/passwd'), 'not_http');
  assert.equal(reason('ftp://example.com/a.mp4'), 'not_http');
  assert.equal(reason('javascript:alert(1)'), 'not_http');
  assert.equal(reason('https://example.com/a b.mp4'), 'malformed');
  assert.equal(reason('https://user:pass@example.com/a.mp4'), 'malformed');
  assert.equal(reason('just some words'), 'malformed');
  assert.equal(reason('video'), 'malformed');
  // 本机 / 内网：各种写法
  for (const url of [
    'http://localhost:3000/api/health',
    'http://127.0.0.1/a.mp4',
    'http://2130706433/a.mp4',
    'http://0x7f000001/a.mp4',
    'http://10.1.2.3/a.mp4',
    'http://172.20.0.1/a.mp4',
    'http://192.168.1.10/a.mp4',
    'http://169.254.169.254/latest/meta-data',
    'http://100.100.100.100/a.mp4',
    'http://[::1]/a.mp4',
    'http://[fdaa::3]/a.mp4',
    'http://app.internal/a.mp4',
    'http://printer.local/a.mp4',
    'http://my-app.flycast/a.mp4',
  ]) {
    assert.equal(reason(url), 'private_host', url);
  }
  // 公网 IPv4 字面量可以
  assert.equal(reason('http://93.184.216.34/a.mp4'), 'ok');
});

test('video URL: hostname screening and messages', () => {
  assert.equal(isObviouslyPrivateHost('www.bilibili.com'), false);
  assert.equal(isObviouslyPrivateHost('LOCALHOST'), true);
  assert.equal(isObviouslyPrivateHost('intranet'), true);
  assert.equal(isObviouslyPrivateHost(''), true);
  for (const r of ['empty', 'too_long', 'not_http', 'malformed', 'private_host'] as const) {
    assert.ok(describeVideoUrlRejection(r).length > 5);
  }
  assert.match(describeVideoUrlRejection('private_host'), /内网/);
});
