import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  EgressBlockedError,
  isPublicIpAddress,
  parseUpstreamProxy,
  resolvePublicAddress,
  startEgressGuard,
  type LookupAll,
} from './egressGuard.ts';

test('egress guard: only public IP addresses count as public', () => {
  for (const ip of ['8.8.8.8', '142.251.157.4', '93.184.216.34', '2606:4700:4700::1111', '2a00:1450:4001::200e']) {
    assert.equal(isPublicIpAddress(ip), true, ip);
  }
  for (const ip of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fdaa:0:1::3', // Fly 6PN
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'not-an-ip',
    '',
  ]) {
    assert.equal(isPublicIpAddress(ip), false, ip);
  }
  assert.equal(isPublicIpAddress('::ffff:8.8.8.8'), true);
});

test('egress guard: a hostname must resolve to public addresses only', async () => {
  const lookup =
    (records: Array<{ address: string; family: number }>): LookupAll =>
    async () =>
      records;
  assert.deepEqual(await resolvePublicAddress('video.example', lookup([{ address: '93.184.216.34', family: 4 }])), {
    address: '93.184.216.34',
    family: 4,
  });
  // IPv4 优先
  assert.equal(
    (
      await resolvePublicAddress(
        'video.example',
        lookup([
          { address: '2606:4700:4700::1111', family: 6 },
          { address: '1.1.1.1', family: 4 },
        ]),
      )
    ).address,
    '1.1.1.1',
  );
  // 域名指向内网（DNS 重绑定）：哪怕只有一条记录是内网的也拒绝
  await assert.rejects(
    resolvePublicAddress('rebind.example', lookup([{ address: '10.0.0.5', family: 4 }])),
    EgressBlockedError,
  );
  await assert.rejects(
    resolvePublicAddress(
      'mixed.example',
      lookup([
        { address: '93.184.216.34', family: 4 },
        { address: 'fdaa::3', family: 6 },
      ]),
    ),
    EgressBlockedError,
  );
  // 字面量与一眼可见的内网主机名不走 DNS
  const never: LookupAll = async () => {
    throw new Error('lookup must not be called');
  };
  await assert.rejects(resolvePublicAddress('127.0.0.1', never), EgressBlockedError);
  await assert.rejects(resolvePublicAddress('[::1]', never), EgressBlockedError);
  await assert.rejects(resolvePublicAddress('localhost', never), EgressBlockedError);
  await assert.rejects(resolvePublicAddress('db.internal', never), EgressBlockedError);
  assert.equal((await resolvePublicAddress('8.8.4.4', never)).address, '8.8.4.4');
});

test('egress guard: upstream proxy setting', () => {
  assert.deepEqual(parseUpstreamProxy('http://proxy.example:3128'), {
    host: 'proxy.example',
    port: 3128,
    authorization: null,
  });
  assert.deepEqual(parseUpstreamProxy('http://user:p%40ss@10.0.0.9:8080/'), {
    host: '10.0.0.9',
    port: 8080,
    authorization: `Basic ${Buffer.from('user:p@ss').toString('base64')}`,
  });
  assert.equal(parseUpstreamProxy(''), null);
  assert.equal(parseUpstreamProxy(null), null);
  assert.equal(parseUpstreamProxy('socks5://proxy.example:1080'), null);
  assert.equal(parseUpstreamProxy('not a url'), null);
});

/** 向代理发 CONNECT，返回状态行与（成功时）隧道 socket。 */
function connectThrough(proxyUrl: string, authority: string): Promise<{ status: number; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port) });
    let buffered = '';
    socket.once('error', reject);
    socket.on('data', function onData(chunk) {
      buffered += chunk.toString('latin1');
      if (!buffered.includes('\r\n\r\n')) return;
      socket.removeListener('data', onData);
      resolve({ status: Number(buffered.slice(9, 12)), socket });
    });
    socket.once('connect', () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
  });
}

function getThrough(proxyUrl: string, target: string): Promise<{ status: number; body: string; blocked: boolean }> {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const req = http.request(
      { host: proxy.hostname, port: Number(proxy.port), method: 'GET', path: target, headers: { host: new URL(target).host } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({ status: res.statusCode || 0, body, blocked: res.headers['x-lyricstage-egress'] === 'blocked' }),
        );
      },
    );
    req.once('error', reject);
    req.end();
  });
}

test('egress guard proxy: local and private targets are refused, tunnels and plain HTTP work when allowed', async (t) => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`secret via ${req.headers.host}${req.url}`);
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', () => r()));
  const upstream = http.createServer();
  // 断言失败时也要关掉测试服务器，否则测试进程不退出
  t.after(() => {
    for (const srv of [origin, upstream]) {
      srv.close();
      srv.closeAllConnections();
    }
  });
  const originPort = (origin.address() as net.AddressInfo).port;

  // 生产设置：本机、内网、解析到内网的域名、低位服务端口，全部 403
  const strict = await startEgressGuard({
    lookup: async (host) =>
      host === 'rebind.example' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.9.9.9', family: 4 }],
  });
  try {
    assert.match(strict.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const authority of [
      `127.0.0.1:${originPort}`,
      `localhost:${originPort}`,
      `[::1]:${originPort}`,
      `rebind.example:${originPort}`,
      'intranet.example:443',
      '169.254.169.254:80',
      '8.8.8.8:22',
    ]) {
      const { status, socket } = await connectThrough(strict.proxyUrl, authority);
      socket.destroy();
      assert.equal(status, 403, authority);
    }
    const plain = await getThrough(strict.proxyUrl, `http://127.0.0.1:${originPort}/api/health`);
    assert.equal(plain.status, 403);
    assert.equal(plain.blocked, true);
    assert.equal(plain.body.includes('secret'), false);
    const rebound = await getThrough(strict.proxyUrl, `http://rebind.example:${originPort}/x`);
    assert.equal(rebound.status, 403);
    assert.equal(strict.blockedCount(), 9);
  } finally {
    await strict.close();
  }

  // 测试设置（allowPrivate）：同样的请求可以通，证明上面是被拦下而不是代理本身不工作
  const open = await startEgressGuard({ allowPrivate: true });
  try {
    const plain = await getThrough(open.proxyUrl, `http://127.0.0.1:${originPort}/clip.mp4?x=1`);
    assert.equal(plain.status, 200);
    assert.equal(plain.body, `secret via 127.0.0.1:${originPort}/clip.mp4?x=1`);

    const { status, socket } = await connectThrough(open.proxyUrl, `127.0.0.1:${originPort}`);
    assert.equal(status, 200);
    const reply = await new Promise<string>((resolve) => {
      let data = '';
      socket.on('data', (c) => (data += c));
      socket.on('end', () => resolve(data));
      socket.write('GET /tunnel HTTP/1.1\r\nHost: tunnel.test\r\nConnection: close\r\n\r\n');
    });
    assert.match(reply, /^HTTP\/1\.1 200/);
    assert.match(reply, /secret via tunnel\.test\/tunnel\r\n/);
    // 端口限制在 allowPrivate 下也生效
    const low = await connectThrough(open.proxyUrl, '127.0.0.1:22');
    low.socket.destroy();
    assert.equal(low.status, 403);
    assert.equal(open.blockedCount(), 1);
  } finally {
    await open.close();
  }

  // 经上游代理出网：仍然先在本机检查，放行的请求由上游代理连接
  const upstreamSeen: string[] = [];
  upstream.on('connect', (req, clientSocket) => {
    upstreamSeen.push(`${req.url} auth=${req.headers['proxy-authorization'] || ''}`);
    const remote = net.connect({ host: '127.0.0.1', port: originPort }, () => {
      clientSocket.write('HTTP/1.1 200 OK\r\n\r\n');
      remote.pipe(clientSocket);
      clientSocket.pipe(remote);
    });
    remote.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => remote.destroy());
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const chained = await startEgressGuard({
    upstream: parseUpstreamProxy(`http://u:p@127.0.0.1:${upstreamPort}`),
    lookup: async (host) => {
      if (host === 'video.example') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'unresolvable.example') throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return [{ address: '10.0.0.1', family: 4 }];
    },
  });
  try {
    const ok = await connectThrough(chained.proxyUrl, 'video.example:443');
    assert.equal(ok.status, 200);
    const reply = await new Promise<string>((resolve) => {
      let data = '';
      ok.socket.on('data', (c) => (data += c));
      ok.socket.on('end', () => resolve(data));
      ok.socket.write('GET /via-upstream HTTP/1.1\r\nHost: video.example\r\nConnection: close\r\n\r\n');
    });
    assert.match(reply, /secret via video\.example\/via-upstream\r\n/);
    // 本机解析不了的域名交给上游解析；内网地址照样在本机就被拦下，上游看不到
    const deferred = await connectThrough(chained.proxyUrl, 'unresolvable.example:443');
    deferred.socket.destroy();
    assert.equal(deferred.status, 200);
    const blocked = await connectThrough(chained.proxyUrl, 'intranet.example:443');
    blocked.socket.destroy();
    assert.equal(blocked.status, 403);
    const literal = await connectThrough(chained.proxyUrl, '10.0.0.7:443');
    literal.socket.destroy();
    assert.equal(literal.status, 403);
    assert.deepEqual(upstreamSeen, [
      `video.example:443 auth=Basic ${Buffer.from('u:p').toString('base64')}`,
      `unresolvable.example:443 auth=Basic ${Buffer.from('u:p').toString('base64')}`,
    ]);
  } finally {
    await chained.close();
  }
});
