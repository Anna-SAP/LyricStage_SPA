/**
 * 给没有 seek 索引的 WebM 补上索引（Cues）与时长，不重新编码、不把文件读进内存。
 *
 * 浏览器 MediaRecorder 录出来的 WebM（网页录屏、录片段的扩展，Firefox 只能录成这种）没有 Cues。
 * 这种文件一 seek，Firefox 会落到目标之后的下一个关键帧，画面停在那里等声音走到（实测最长约 9 秒）；
 * Chromium 要从已知位置顺着往后找。补上索引后两家都能直接落到正确的位置。
 *
 * 只重写文件头（Segment 大小、SeekHead、Info 里的时长）并在末尾追加 Cues，中间的音视频数据是原文件的切片。
 * 任何一处与预期不符就原样返回：最坏的结果是和没有这一步一样。
 */

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  ReferenceBlock: 0xfb,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  Tags: 0x1254c367,
  Chapters: 0x1043a770,
  Attachments: 0x1941a469,
  Void: 0xec,
  Crc32: 0xbf,
} as const;

/** Segment 的直接子元素：大小未知的 Cluster 到它们出现为止 */
const SEGMENT_CHILDREN = new Set<number>([
  ID.SeekHead, ID.Info, ID.Tracks, ID.Cluster, ID.Cues, ID.Tags, ID.Chapters, ID.Attachments,
]);

const READ_CHUNK = 4 * 1024 * 1024;
/** 文件头（第一个 Cluster 之前）与单个元素头的合理上限，超过就当作不认识 */
const MAX_HEADER_BYTES = 8 * 1024 * 1024;

class NotIndexable extends Error {}

/** 在 Blob 上按位置读：顺着往后读时一次取一大块，跳过的部分不取 */
class BlobReader {
  private bytes = new Uint8Array(0);
  private start = 0;
  constructor(private readonly blob: Blob) {}
  get size() {
    return this.blob.size;
  }
  /** 取 [pos, pos + length)；文件不够长时返回能取到的部分 */
  async read(pos: number, length: number): Promise<Uint8Array> {
    const end = Math.min(this.size, pos + length);
    if (pos < this.start || end > this.start + this.bytes.length) {
      const until = Math.min(this.size, Math.max(end, pos + READ_CHUNK));
      this.bytes = new Uint8Array(await this.blob.slice(pos, until).arrayBuffer());
      this.start = pos;
    }
    return this.bytes.subarray(pos - this.start, Math.max(pos, end) - this.start);
  }
}

interface ElementHeader {
  id: number;
  pos: number;
  dataPos: number;
  /** null = 大小未知（直播式写法） */
  size: number | null;
}

function vintLength(first: number): number {
  for (let length = 1; length <= 8; length += 1) if (first & (0x80 >> (length - 1))) return length;
  throw new NotIndexable('bad vint');
}

function readUint(bytes: Uint8Array): number {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

/** 读一个元素头；到了文件末尾、或末尾的元素头不完整时返回 null */
async function readHeader(reader: BlobReader, pos: number): Promise<ElementHeader | null> {
  const bytes = await reader.read(pos, 12);
  if (bytes.length < 2) return null;
  const idLength = vintLength(bytes[0]);
  if (idLength > 4) throw new NotIndexable('bad element id');
  if (bytes.length <= idLength) return null;
  const sizeLength = vintLength(bytes[idLength]);
  if (bytes.length < idLength + sizeLength) return null;
  const id = readUint(bytes.subarray(0, idLength));
  const mask = 0xff >> sizeLength;
  let size = bytes[idLength] & mask;
  let unknown = size === mask;
  for (let i = 1; i < sizeLength; i += 1) {
    const byte = bytes[idLength + i];
    if (byte !== 0xff) unknown = false;
    size = size * 256 + byte;
  }
  return { id, pos, dataPos: pos + idLength + sizeLength, size: unknown ? null : size };
}

/** 完整在内存里的一段元素列表（Info、Tracks 这类小元素） */
async function readChildren(blob: Blob, header: ElementHeader): Promise<Array<{ id: number; raw: Uint8Array; data: Uint8Array }>> {
  if (header.size === null || header.size > MAX_HEADER_BYTES) throw new NotIndexable('unexpected header element');
  const part = blob.slice(header.dataPos, header.dataPos + header.size);
  const reader = new BlobReader(part);
  const bytes = new Uint8Array(await part.arrayBuffer());
  const children: Array<{ id: number; raw: Uint8Array; data: Uint8Array }> = [];
  let pos = 0;
  while (pos < bytes.length) {
    const child = await readHeader(reader, pos);
    if (!child || child.size === null || child.dataPos + child.size > bytes.length) throw new NotIndexable('broken header element');
    const end = child.dataPos + child.size;
    children.push({ id: child.id, raw: bytes.slice(pos, end), data: bytes.slice(child.dataPos, end) });
    pos = end;
  }
  return children;
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 大端无符号整数；length 不给时用最短的写法 */
function uint(value: number, length?: number): Uint8Array {
  const bytes: number[] = [];
  let rest = Math.round(value);
  do {
    bytes.unshift(rest % 256);
    rest = Math.floor(rest / 256);
  } while (rest > 0);
  while (length !== undefined && bytes.length < length) bytes.unshift(0);
  return new Uint8Array(bytes);
}

/** 元素头：id + 固定 8 字节写法的大小 */
function elementHeader(id: number, size: number): Uint8Array {
  const sizeBytes = uint(size, 8);
  sizeBytes[0] = 0x01;
  return concat([uint(id), sizeBytes]);
}

function element(id: number, data: Uint8Array): Uint8Array {
  return concat([elementHeader(id, data.length), data]);
}

function float64(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value);
  return bytes;
}

function readFloat(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length === 8) return view.getFloat64(0);
  if (bytes.length === 4) return view.getFloat32(0);
  return 0;
}

interface Scan {
  /** 每个关键帧：时间与所在 Cluster 在原文件里的位置（单位同文件里的时间戳） */
  keyframes: Array<{ time: number; clusterPos: number }>;
  /** 第一个 Cluster 的位置、最后一个完整 Cluster 的结尾 */
  firstCluster: number;
  clustersEnd: number;
  /** 最后一帧结束的时间（最后一个时间戳 + 一帧的间隔） */
  endTime: number;
}

/** 从第一个 Cluster 走到末尾，只读每个块的头。文件里已经有 Cues 时返回 null。 */
async function scanClusters(reader: BlobReader, firstCluster: number, segmentEnd: number, videoTrack: number): Promise<Scan | null> {
  const keyframes: Scan['keyframes'] = [];
  let clustersEnd = firstCluster;
  let maxTime = 0;
  let previousVideoTime = -1;
  let frameGap = 0;
  let pos = firstCluster;

  const visitBlock = async (dataPos: number, keyframeOf: (flags: number) => boolean, clusterTime: number, clusterPos: number) => {
    const bytes = await reader.read(dataPos, 11);
    if (bytes.length < 4) throw new NotIndexable('broken block');
    const trackLength = vintLength(bytes[0]);
    const track = readUint(bytes.subarray(0, trackLength)) - 2 ** (7 * trackLength);
    const relative = ((bytes[trackLength] << 24) >> 16) | bytes[trackLength + 1];
    const time = clusterTime + relative;
    maxTime = Math.max(maxTime, time);
    if (track !== videoTrack) return;
    if (previousVideoTime >= 0 && time > previousVideoTime) frameGap = time - previousVideoTime;
    previousVideoTime = time;
    // 同一个 Cluster 只记第一个关键帧：索引指到 Cluster，播放器从那里往后找
    if (keyframeOf(bytes[trackLength + 2]) && keyframes[keyframes.length - 1]?.clusterPos !== clusterPos) {
      keyframes.push({ time: Math.max(0, time), clusterPos });
    }
  };

  while (pos < segmentEnd) {
    const cluster = await readHeader(reader, pos);
    if (!cluster) break;
    if (cluster.id === ID.Cues) return null;
    if (cluster.id !== ID.Cluster) {
      // Cluster 之间或末尾的其他元素（Tags、Void）：不认识的结构不动
      if (cluster.size === null || (cluster.id !== ID.Void && cluster.id !== ID.Tags)) throw new NotIndexable('unexpected element');
      pos = cluster.dataPos + cluster.size;
      continue;
    }
    const clusterEnd = cluster.size === null ? segmentEnd : cluster.dataPos + cluster.size;
    if (clusterEnd > segmentEnd) break; // 录制中断，最后一个 Cluster 不完整：不要它
    let clusterTime: number | null = null;
    let childPos = cluster.dataPos;
    while (childPos < clusterEnd) {
      const child = await readHeader(reader, childPos);
      if (!child) break;
      if (cluster.size === null && SEGMENT_CHILDREN.has(child.id)) break;
      if (child.size === null) throw new NotIndexable('unexpected unknown size');
      const childEnd = child.dataPos + child.size;
      if (childEnd > clusterEnd) break;
      if (child.id === ID.Timestamp) {
        clusterTime = readUint(await reader.read(child.dataPos, child.size));
      } else if (child.id === ID.SimpleBlock) {
        if (clusterTime === null) throw new NotIndexable('block before cluster timestamp');
        await visitBlock(child.dataPos, (flags) => (flags & 0x80) !== 0, clusterTime, cluster.pos);
      } else if (child.id === ID.BlockGroup) {
        if (clusterTime === null) throw new NotIndexable('block before cluster timestamp');
        let blockPos = -1;
        let references = false;
        let groupPos = child.dataPos;
        while (groupPos < childEnd) {
          const part = await readHeader(reader, groupPos);
          if (!part || part.size === null) throw new NotIndexable('broken block group');
          if (part.id === ID.Block) blockPos = part.dataPos;
          if (part.id === ID.ReferenceBlock) references = true;
          groupPos = part.dataPos + part.size;
        }
        if (blockPos >= 0) await visitBlock(blockPos, () => !references, clusterTime, cluster.pos);
      }
      childPos = childEnd;
    }
    if (cluster.size !== null && childPos !== clusterEnd) throw new NotIndexable('broken cluster');
    pos = childPos;
    clustersEnd = childPos;
  }
  return { keyframes, firstCluster, clustersEnd, endTime: maxTime + frameGap };
}

async function buildIndexed(blob: Blob): Promise<Blob | null> {
  const reader = new BlobReader(blob);
  const ebml = await readHeader(reader, 0);
  if (!ebml || ebml.id !== ID.EBML || ebml.size === null) return null;
  const segment = await readHeader(reader, ebml.dataPos + ebml.size);
  if (!segment || segment.id !== ID.Segment) return null;
  const segmentEnd = segment.size === null ? blob.size : Math.min(blob.size, segment.dataPos + segment.size);

  let info: ElementHeader | null = null;
  let tracks: ElementHeader | null = null;
  let firstCluster = -1;
  /** 第一个 Cluster 之前的其他元素（Tags 等）：原样带过去 */
  const others: ElementHeader[] = [];
  for (let pos = segment.dataPos; pos < segmentEnd; ) {
    const header = await readHeader(reader, pos);
    if (!header) return null;
    if (header.id === ID.Cues) return null;
    if (header.id === ID.Cluster) {
      firstCluster = pos;
      break;
    }
    if (header.size === null || header.dataPos + header.size - segment.dataPos > MAX_HEADER_BYTES) return null;
    if (header.id === ID.Info) info = header;
    else if (header.id === ID.Tracks) tracks = header;
    else if (header.id !== ID.SeekHead && header.id !== ID.Void) others.push(header);
    pos = header.dataPos + header.size;
  }
  if (!info || !tracks || firstCluster < 0) return null;

  let videoTrack = -1;
  for (const entry of await readChildren(blob, tracks)) {
    if (entry.id !== ID.TrackEntry || videoTrack >= 0) continue;
    const fields = await readChildren(new Blob([new Uint8Array(entry.data)]), { id: 0, pos: 0, dataPos: 0, size: entry.data.length });
    const field = (id: number) => fields.find((item) => item.id === id);
    const type = field(ID.TrackType);
    const number = field(ID.TrackNumber);
    if (type && number && readUint(type.data) === 1) videoTrack = readUint(number.data);
  }
  if (videoTrack < 0) return null;

  const scan = await scanClusters(reader, firstCluster, segmentEnd, videoTrack);
  if (!scan || scan.keyframes.length === 0 || scan.clustersEnd <= firstCluster) return null;

  const infoFields = await readChildren(blob, info);
  const known = infoFields.find((item) => item.id === ID.Duration);
  const knownDuration = known ? readFloat(known.data) : 0;
  const newInfo = element(
    ID.Info,
    concat([
      ...infoFields.filter((item) => item.id !== ID.Duration && item.id !== ID.Crc32).map((item) => item.raw),
      element(ID.Duration, float64(knownDuration > 0 ? knownDuration : scan.endTime)),
    ]),
  );
  const newTracks = new Uint8Array(await blob.slice(tracks.pos, tracks.dataPos + (tracks.size ?? 0)).arrayBuffer());
  const kept: Uint8Array[] = [];
  for (const header of others) {
    kept.push(new Uint8Array(await blob.slice(header.pos, header.dataPos + (header.size ?? 0)).arrayBuffer()));
  }

  // SeekHead 的长度固定（位置都用 8 字节），先算出长度才知道后面各元素的位置
  const seekHead = (infoPos: number, tracksPos: number, cuesPos: number) =>
    element(
      ID.SeekHead,
      concat(
        ([[ID.Info, infoPos], [ID.Tracks, tracksPos], [ID.Cues, cuesPos]] as const).map(([id, pos]) =>
          element(ID.Seek, concat([element(ID.SeekID, uint(id)), element(ID.SeekPosition, uint(pos, 8))])),
        ),
      ),
    );
  const infoPos = seekHead(0, 0, 0).length;
  const tracksPos = infoPos + newInfo.length;
  const clustersPos = tracksPos + newTracks.length + kept.reduce((sum, part) => sum + part.length, 0);
  const cuesPos = clustersPos + (scan.clustersEnd - firstCluster);
  const cues = element(
    ID.Cues,
    concat(
      scan.keyframes.map(({ time, clusterPos }) =>
        element(
          ID.CuePoint,
          concat([
            element(ID.CueTime, uint(time)),
            element(
              ID.CueTrackPositions,
              concat([
                element(ID.CueTrack, uint(videoTrack)),
                element(ID.CueClusterPosition, uint(clustersPos + (clusterPos - firstCluster))),
              ]),
            ),
          ]),
        ),
      ),
    ),
  );
  const head = concat([elementHeader(ID.Segment, cuesPos + cues.length), seekHead(infoPos, tracksPos, cuesPos), newInfo, newTracks, ...kept]);
  return new Blob([blob.slice(0, segment.pos), head, blob.slice(firstCluster, scan.clustersEnd), concat([cues])], { type: blob.type });
}

/** 没有索引的 WebM / MKV 返回补好索引的文件；其他文件、已有索引的、结构看不懂的原样返回（同一个对象）。 */
export async function addWebmSeekIndex(blob: Blob): Promise<Blob> {
  try {
    return (await buildIndexed(blob)) ?? blob;
  } catch {
    return blob;
  }
}
