/**
 * 出站防护代理：给「从链接导入视频」用的 yt-dlp 套一层只在本机监听的 HTTP 代理。
 *
 * 访客能让服务器去访问任意网址，如果不设防，就能借它探测或读取只有服务器够得着的地址
 * （本机端口、Fly 私有网络里的其他应用、链路本地地址）。只在发起下载前检查一次链接不够：
 * 网页可以再跳转，域名也可以在检查之后改指内网。所以 yt-dlp 的每一条连接都必须经过这里：
 * 这里自己解析域名，只要解析结果里有一个不是公网地址就拒绝，并且直接连到检查过的那个 IP。
 *
 * 可选的上游代理（VIDEO_URL_PROXY）：服务器自身必须经代理出网，或视频网站拒绝机房 IP 时使用。
 */
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { isObviouslyPrivateHost } from '../src/core/videoUrl.ts';

const blockedV4 = new net.BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(prefix, bits, 'ipv4');
}

const blockedV6 = new net.BlockList();
for (const [prefix, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64：里面包着一个 IPv4，一律不走
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4：同样包着 IPv4
  ['fc00::', 7], // 私有地址，Fly 的 6PN（fdaa::/16）在这一段
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedV6.addSubnet(prefix, bits, 'ipv6');
}

/** 是不是可以放心连接的公网 IP（字面量）。不是 IP 时返回 false。 */
export function isPublicIpAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return !blockedV4.check(mapped[1], 'ipv4');
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return !blockedV4.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return !blockedV6.check(address, 'ipv6');
}

export class EgressBlockedError extends Error {
  readonly code = 'EGRESS_BLOCKED';
}

export type LookupAll = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemLookup: LookupAll = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/**
 * 把主机名解析成一个可以连接的公网地址。解析结果里只要有一个不是公网地址就整体拒绝
 * （不给“同一个域名一半指公网、一半指内网”的把戏留机会）。
 */
export async function resolvePublicAddress(
  hostname: string,
  lookup: LookupAll = systemLookup,
): Promise<{ address: string; family: 4 | 6 }> {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (!isPublicIpAddress(host)) throw new EgressBlockedError('private address');
    return { address: host, family: net.isIP(host) as 4 | 6 };
  }
  if (isObviouslyPrivateHost(host)) throw new EgressBlockedError('private hostname');
  const records = await lookup(host);
  if (records.length === 0) throw new Error('no address');
  if (!records.every((r) => isPublicIpAddress(r.address))) {
    throw new EgressBlockedError('resolves to a private address');
  }
  const picked = records.find((r) => r.family === 4) ?? records[0];
  return { address: picked.address, family: picked.family === 6 ? 6 : 4 };
}

export interface UpstreamProxy {
  host: string;
  port: number;
  /** Proxy-Authorization 的值（Basic ...）；没有账号密码时为空 */
  authorization: string | null;
}

/** 解析 VIDEO_URL_PROXY（只支持 http:// 代理）；写错时返回 null。 */
export function parseUpstreamProxy(raw: string | null | undefined): UpstreamProxy | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || !url.hostname) return null;
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port) || 80,
      authorization: user ? `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` : null,
    };
  } catch {
    return null;
  }
}

export interface EgressGuardOptions {
  /** 仅测试 / 本地开发：允许连接本机与内网地址 */
  allowPrivate?: boolean;
  upstream?: UpstreamProxy | null;
  lookup?: LookupAll;
  /** 连接空闲多久后断开 */
  idleTimeoutMs?: number;
}

export interface EgressGuard {
  /** 交给 yt-dlp 的 --proxy 地址 */
  proxyUrl: string;
  /** 被拒绝的连接数（用来把下载失败解释成“内网地址”而不是笼统的网络错误） */
  blockedCount: () => number;
  close: () => Promise<void>;
}

function isAllowedPort(port: number): boolean {
  // 80 / 443 与非特权端口；22、25 之类的低位服务端口不给连
  return Number.isInteger(port) && (port === 80 || port === 443 || (port >= 1024 && port <= 65535));
}

function splitHostPort(target: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(target.trim());
  if (!m) return null;
  return { host: m[1].replace(/^\[|\]$/g, ''), port: m[2] ? Number(m[2]) : defaultPort };
}

function refuse(socket: Duplex, status: number, reason: string) {
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nX-LyricStage-Egress: ${status === 403 ? 'blocked' : 'error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** 经上游代理打通到目标的隧道。 */
function connectViaUpstream(upstream: UpstreamProxy, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: upstream.host, port: upstream.port });
    const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
    let buffered = Buffer.alloc(0);
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buffered.length > 16 * 1024) fail(new Error('upstream proxy sent an oversized response'));
        return;
      }
      socket.removeListener('data', onData);
      socket.removeListener('error', fail);
      const statusLine = buffered.subarray(0, buffered.indexOf('\r\n')).toString('latin1');
      if (!/^HTTP\/1\.[01] 2\d\d/.test(statusLine)) {
        return fail(new Error(`upstream proxy refused the tunnel (${statusLine.slice(9, 12) || 'no status'})`));
      }
      const rest = buffered.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${
          upstream.authorization ? `Proxy-Authorization: ${upstream.authorization}\r\n` : ''
        }\r\n`,
      );
      socket.on('data', onData);
    });
  });
}

function connectDirect(address: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

/** 启动一个只监听 127.0.0.1 的防护代理（端口由系统分配）。用完必须 close()。 */
export async function startEgressGuard(options: EgressGuardOptions = {}): Promise<EgressGuard> {
  const { allowPrivate = false, upstream = null, lookup = systemLookup, idleTimeoutMs = 90_000 } = options;
  let blocked = 0;
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  /** 检查目标并返回实际要连接的地址；不放行时抛 EgressBlockedError。 */
  const authorize = async (host: string, port: number): Promise<string> => {
    if (!isAllowedPort(port)) throw new EgressBlockedError('port not allowed');
    if (allowPrivate) return host;
    try {
      return (await resolvePublicAddress(host, lookup)).address;
    } catch (err) {
      // 经上游代理出网时由上游解析域名：本机解析不了（常见于只有代理能出网的环境）不算拦截
      if (upstream && !(err instanceof EgressBlockedError) && !net.isIP(host)) return host;
      throw err;
    }
  };

  const open = async (host: string, port: number): Promise<net.Socket> => {
    const address = await authorize(host, port);
    // 上游代理按域名连接（证书与 SNI 都不受影响）；直连时连到检查过的那个 IP
    return upstream ? connectViaUpstream(upstream, host, port) : connectDirect(address, port);
  };

  const server = http.createServer((req, res) => {
    // 明文 http:// 的请求：yt-dlp 会把完整网址发给代理
    void (async () => {
      let target: URL;
      try {
        target = new URL(req.url || '');
        if (target.protocol !== 'http:') throw new Error('not http');
      } catch {
        res.writeHead(400, { Connection: 'close' }).end();
        return;
      }
      const port = Number(target.port) || 80;
      let address: string;
      try {
        address = await authorize(target.hostname.replace(/^\[|\]$/g, ''), port);
      } catch (err) {
        if (err instanceof EgressBlockedError) blocked += 1;
        res
          .writeHead(err instanceof EgressBlockedError ? 403 : 502, {
            'X-LyricStage-Egress': err instanceof EgressBlockedError ? 'blocked' : 'error',
            Connection: 'close',
          })
          .end();
        return;
      }
      const headers = { ...req.headers };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      headers.host = target.host;
      const outgoing = http.request(
        upstream
          ? {
              host: upstream.host,
              port: upstream.port,
              method: req.method,
              path: target.toString(),
              headers: upstream.authorization
                ? { ...headers, 'proxy-authorization': upstream.authorization }
                : headers,
            }
          : {
              host: address,
              port,
              method: req.method,
              path: `${target.pathname}${target.search}`,
              headers,
            },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      outgoing.setTimeout(idleTimeoutMs, () => outgoing.destroy(new Error('idle timeout')));
      outgoing.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { Connection: 'close' });
        res.end();
      });
      req.pipe(outgoing);
    })();
  });

  server.on('connect', (req, clientSocket: Duplex, head: Buffer) => {
    track(clientSocket);
    void (async () => {
      const target = splitHostPort(req.url || '', 443);
      if (!target) return refuse(clientSocket, 400, 'Bad Request');
      let remote: net.Socket;
      try {
        remote = await open(target.host, target.port);
      } catch (err) {
        if (err instanceof EgressBlockedError) {
          blocked += 1;
          return refuse(clientSocket, 403, 'Forbidden');
        }
        return refuse(clientSocket, 502, 'Bad Gateway');
      }
      track(remote);
      if (clientSocket.destroyed) {
        remote.destroy();
        return;
      }
      remote.setTimeout(idleTimeoutMs, () => remote.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) remote.write(head);
      remote.pipe(clientSocket);
      clientSocket.pipe(remote);
      remote.once('close', () => clientSocket.destroy());
      clientSocket.once('close', () => remote.destroy());
    })();
  });
  server.on('clientError', (_err, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;

  return {
    proxyUrl: `http://127.0.0.1:${port}`,
    blockedCount: () => blocked,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
