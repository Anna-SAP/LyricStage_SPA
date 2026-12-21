/**
 * 视频链接（「更换背景 → 上传视频」里的「从链接导入」）的基本校验，前后端共用。
 *
 * 这里只看链接本身的写法：是不是 http(s)、有没有主机名、是不是一眼就能看出来的本机 / 内网地址。
 * 域名实际解析到哪里、跳转去了哪里，由服务端下载时的出站防护（`server/egressGuard.ts`）把关。
 */

export const VIDEO_URL_MAX_LENGTH = 2048;

export type VideoUrlRejection = 'empty' | 'too_long' | 'not_http' | 'malformed' | 'private_host';

export type VideoUrlParseResult =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: VideoUrlRejection };

const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.flycast', '.lan', '.home', '.corp'];

function isPrivateIpv4Literal(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

/** 写法上就指向本机 / 内网的主机名（不做 DNS 解析）。 */
export function isObviouslyPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  // IPv6 字面量：公开的视频链接不会这么写，一律不接受
  if (host.startsWith('[') || host.includes(':')) return true;
  if (/^[\d.]+$/.test(host)) {
    // 纯数字主机名（含 2130706433 这类十进制写法）：只接受标准的四段公网 IPv4
    return !/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || isPrivateIpv4Literal(host);
  }
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  if (host === 'localhost' || !host.includes('.')) return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * 整理用户粘贴的视频链接：去空白、没写协议的补上 https://，只接受 http(s)、不带账号密码、
 * 主机名不是本机 / 内网的链接。
 */
export function parseVideoImportUrl(raw: unknown): VideoUrlParseResult {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > VIDEO_URL_MAX_LENGTH) return { ok: false, reason: 'too_long' };
  if (/\s/.test(text)) return { ok: false, reason: 'malformed' };
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/:]+:\d+(\/|$)/.test(text);
  if (hasScheme && !/^https?:\/\//i.test(text)) return { ok: false, reason: 'not_http' };
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'not_http' };
  if (url.username || url.password) return { ok: false, reason: 'malformed' };
  if (isObviouslyPrivateHost(url.hostname)) {
    // 没有点的单段主机名（"abc"）多半是粘贴错了，其余才是本机 / 内网地址
    const looksLikeAddress = /[.:]/.test(url.hostname) || url.hostname.toLowerCase() === 'localhost';
    return { ok: false, reason: looksLikeAddress ? 'private_host' : 'malformed' };
  }
  return { ok: true, url: url.toString(), host: url.hostname.toLowerCase() };
}

/** 各种拒绝原因对应的中文提示（面板与服务端共用同一套措辞）。 */
export function describeVideoUrlRejection(reason: VideoUrlRejection): string {
  switch (reason) {
    case 'empty':
      return '请先粘贴视频链接。';
    case 'too_long':
      return '视频链接过长，请检查后重新粘贴。';
    case 'not_http':
      return '只支持 http:// 或 https:// 开头的视频链接。';
    case 'private_host':
      return '不支持本机或内网地址的链接，请使用公开可访问的视频链接。';
    default:
      return '这不是一个有效的视频链接，请粘贴视频页面的完整网址（例如 https://www.youtube.com/watch?v=...）。';
  }
}
