import test from 'node:test';
import assert from 'node:assert/strict';
import { addWebmSeekIndex } from './webmIndex';

// ---- 拼一个很小的 WebM（结构与浏览器 MediaRecorder 录出来的一样：没有 Cues、没有时长）----

const bytes = (...values: number[]) => new Uint8Array(values);
const join = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((part) => [...part]));
const idBytes = (id: number) => {
  const out: number[] = [];
  for (let rest = id; rest > 0; rest = Math.floor(rest / 256)) out.unshift(rest % 256);
  return new Uint8Array(out);
};
const el = (id: number, data: Uint8Array, unknownSize = false) =>
  join(
    idBytes(id),
    unknownSize ? bytes(0x01, 255, 255, 255, 255, 255, 255, 255) : bytes(0x10, data.length >> 16, (data.length >> 8) & 255, data.length & 255),
    data,
  );
const block = (track: number, relative: number, keyframe: boolean) =>
  el(0xa3, join(bytes(0x80 | track, (relative >> 8) & 255, relative & 255, keyframe ? 0x80 : 0), new Uint8Array(20).fill(track)));
const cluster = (time: number, blocks: Uint8Array[], unknownSize = false) =>
  el(0x1f43b675, join(el(0xe7, bytes(time >> 16, (time >> 8) & 255, time & 255)), ...blocks), unknownSize);

const EBML = el(0x1a45dfa3, el(0x4282, new TextEncoder().encode('webm')));
const INFO = el(0x1549a966, el(0x2ad7b1, bytes(0x0f, 0x42, 0x40)));
const TRACKS = el(
  0x1654ae6b,
  join(
    el(0xae, join(el(0xd7, bytes(2)), el(0x83, bytes(2)))),
    el(0xae, join(el(0xd7, bytes(1)), el(0x83, bytes(1)))),
  ),
);
/** 关键帧在 0、2.5、4 秒；第 2 个 Cluster 开头不是关键帧 */
const clusters = (unknownSize = false) => [
  cluster(0, [block(1, 0, true), block(2, 0, true), block(1, 500, false)], unknownSize),
  cluster(2000, [block(1, 0, false), block(2, 10, true), block(1, 500, true)], unknownSize),
  cluster(4000, [block(1, 0, true), block(1, 40, false)], unknownSize),
];
const recording = (body: Uint8Array[], unknownSize = true) =>
  new Blob([join(EBML, el(0x18538067, join(INFO, TRACKS, ...body), unknownSize))], { type: 'video/webm' });

// ---- 读回来核对 ----

interface Node {
  id: number;
  pos: number;
  data: Uint8Array;
}
function parse(data: Uint8Array): Node[] {
  const out: Node[] = [];
  for (let pos = 0; pos < data.length; ) {
    const vint = (at: number) => Math.clz32(data[at]) - 24 + 1;
    const idLength = vint(pos);
    const sizeLength = vint(pos + idLength);
    let id = 0;
    for (let i = 0; i < idLength; i += 1) id = id * 256 + data[pos + i];
    let size = data[pos + idLength] & (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i += 1) size = size * 256 + data[pos + idLength + i];
    const start = pos + idLength + sizeLength;
    const end = Math.min(data.length, start + size);
    out.push({ id, pos, data: data.subarray(start, end) });
    pos = end;
  }
  return out;
}
const number = (data: Uint8Array) => data.reduce((value, byte) => value * 256 + byte, 0);
const child = (nodes: Node[], id: number) => nodes.find((node) => node.id === id)!;

async function describe(blob: Blob) {
  const [, segment] = parse(new Uint8Array(await blob.arrayBuffer()));
  const nodes = parse(segment.data);
  const cues = parse(child(nodes, 0x1c53bb6b).data).map((point) => {
    const fields = parse(point.data);
    const target = parse(child(fields, 0xb7).data);
    return { time: number(child(fields, 0xb3).data), track: number(child(target, 0xf7).data), pos: number(child(target, 0xf1).data) };
  });
  const seeks = parse(child(nodes, 0x114d9b74).data).map((seek) => {
    const fields = parse(seek.data);
    return { id: number(child(fields, 0x53ab).data), pos: number(child(fields, 0x53ac).data) };
  });
  const duration = child(parse(child(nodes, 0x1549a966).data), 0x4489).data;
  return {
    nodes,
    cues,
    seeks,
    duration: new DataView(duration.buffer, duration.byteOffset, 8).getFloat64(0),
    clusters: nodes.filter((node) => node.id === 0x1f43b675),
  };
}

test('a browser recording without an index gets one entry per keyframe cluster, and a duration', async () => {
  const source = recording(clusters());
  const result = await addWebmSeekIndex(source);
  assert.notEqual(result, source);
  assert.equal(result.type, 'video/webm');
  const info = await describe(result);
  assert.deepEqual(
    info.cues.map(({ time, track }) => [time, track]),
    [[0, 1], [2500, 1], [4000, 1]],
  );
  // 索引与 SeekHead 里的位置都指到对应的元素上
  assert.deepEqual(info.cues.map((cue) => cue.pos), info.clusters.map((node) => node.pos));
  for (const seek of info.seeks) assert.equal(child(info.nodes, seek.id).pos, seek.pos);
  // 最后一帧 4.04 秒 + 一帧的间隔 0.04 秒
  assert.equal(info.duration, 4080);
  // 音视频数据一个字节都没变
  const original = clusters();
  info.clusters.forEach((node, i) => assert.deepEqual([...node.data], [...parse(original[i])[0].data]));
});

test('clusters written with an unknown size are indexed too', async () => {
  const source = recording(clusters(true));
  const result = await addWebmSeekIndex(source);
  assert.notEqual(result, source);
  // 再跑一遍：已经有索引了，原样返回
  assert.equal(await addWebmSeekIndex(result), result);
});

test('a recording cut off in the middle keeps its complete clusters', async () => {
  const whole = new Uint8Array(await recording(clusters()).arrayBuffer());
  const result = await addWebmSeekIndex(new Blob([whole.slice(0, whole.length - 10)], { type: 'video/webm' }));
  const info = await describe(result);
  assert.deepEqual(info.cues.map((cue) => cue.time), [0, 2500]);
  assert.equal(info.clusters.length, 2);
});

test('files that already have an index, are not WebM or make no sense are returned untouched', async () => {
  const indexed = await addWebmSeekIndex(recording(clusters()));
  assert.equal(await addWebmSeekIndex(indexed), indexed);
  const mp4 = new Blob([bytes(0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d)], { type: 'video/mp4' });
  assert.equal(await addWebmSeekIndex(mp4), mp4);
  const empty = new Blob([]);
  assert.equal(await addWebmSeekIndex(empty), empty);
  const audioOnly = new Blob([
    join(EBML, el(0x18538067, join(INFO, el(0x1654ae6b, el(0xae, join(el(0xd7, bytes(1)), el(0x83, bytes(2))))), ...clusters()), true)),
  ]);
  assert.equal(await addWebmSeekIndex(audioOnly), audioOnly);
  const garbage = recording([clusters()[0], new Uint8Array(64).fill(0x00)]);
  assert.equal(await addWebmSeekIndex(garbage), garbage);
});
