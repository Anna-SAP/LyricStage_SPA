import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceAlignProgress,
  ALIGN_SERVER_STAGE,
  ALIGN_STALL_MS,
  classifyServerStage,
  describeAlignProgress,
  describeOverloadRetryStage,
  describeRateLimitWaitStage,
  startAlignProgress,
  type AlignPhase,
  type AlignProgressEvent,
  type AlignProgressState,
} from './alignProgress.ts';

const SWITCHED = 'gemini-4-hydrogen 被限流（每分钟请求数），已自动改用 gemini-helium...';
const WAITING = describeRateLimitWaitStage(12, '第 1/3 次');

/** 依次喂事件（每个事件间隔 1 秒），返回每一步之后的状态 */
function play(events: AlignProgressEvent[], from = startAlignProgress(0)): AlignProgressState[] {
  const states: AlignProgressState[] = [];
  let state = from;
  events.forEach((event, i) => {
    state = advanceAlignProgress(state, event, (i + 1) * 1000);
    states.push(state);
  });
  return states;
}

const last = (events: AlignProgressEvent[]) => play(events).at(-1)!;
const server = (stage: string, progress?: unknown): AlignProgressEvent => ({ type: 'server', stage, progress });
const phase = (name: AlignPhase, progress?: number): AlignProgressEvent => ({ type: 'phase', phase: name, progress });

function assertNeverGoesBack(states: AlignProgressState[]) {
  let overall = 0;
  let shown = 0;
  states.forEach((state, i) => {
    assert.ok(state.overall >= overall, `第 ${i} 步整体进度倒退：${overall} → ${state.overall}`);
    overall = state.overall;
    const view = describeAlignProgress(state, (i + 1) * 1000);
    assert.ok(view.filledPercent >= shown, `第 ${i} 步进度条倒退：${shown} → ${view.filledPercent}`);
    if (view.percent !== null) {
      assert.equal(view.percent, view.filledPercent, '数字与进度条一致');
    }
    shown = view.filledPercent;
  });
}

test('the percentage never goes backwards: re-upload, downgrade retries and smaller numbers from the server', () => {
  const states = play([
    phase('upload', 0),
    phase('upload', 0.5),
    phase('submit'),
    // 服务器说音频过期了：重新上传，从 0 开始
    phase('upload', 0),
    phase('upload', 0.9),
    phase('submit'),
    server(ALIGN_SERVER_STAGE.prepareAuto),
    server(ALIGN_SERVER_STAGE.transcribe),
    server(ALIGN_SERVER_STAGE.alignAuto, 0.8),
    // 降级重试：新的模型从头再来，服务器报的数字变小
    server(SWITCHED, 0.1),
    server(describeOverloadRetryStage(2), 0.05),
    server(WAITING),
    // 服务器的文案退回到更早的阶段
    server(ALIGN_SERVER_STAGE.transcribe, 0),
    server(ALIGN_SERVER_STAGE.alignAuto, 0.95),
    { type: 'done' },
  ]);
  assertNeverGoesBack(states);
  assert.equal(describeAlignProgress(states.at(-1)!, 99_000).percent, 100);

  // 重新上传、降级重试期间数字比已显示的小：改成不确定态，而不是把旧数字冻在那里
  assert.equal(states[3].determinate, false);
  assert.equal(describeAlignProgress(states[3], 4000).percent, null);
  assert.equal(states[9].determinate, false);
  assert.equal(states[8].determinate, true);
});

test('the percentage never goes backwards for any order of events', () => {
  // 固定种子的伪随机：失败时可以复现
  let seed = 20_270_101;
  const random = () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return seed / 4_294_967_296;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const phases: AlignPhase[] = ['lookup', 'upload', 'queued', 'submit', 'prepare', 'transcribe', 'align'];
  const stages = [...Object.values(ALIGN_SERVER_STAGE), SWITCHED, WAITING, describeOverloadRetryStage(1), '', '没见过的文案'];
  const fractions = [undefined, 0, 0.3, 1, -5, 7, Number.NaN, '0.5'];
  for (let round = 0; round < 200; round += 1) {
    const events: AlignProgressEvent[] = Array.from({ length: 40 }, () =>
      random() < 0.4
        ? phase(pick(phases), pick(fractions) as number | undefined)
        : server(pick(stages), pick(fractions)),
    );
    const states = play(events);
    assertNeverGoesBack(states);
    assert.ok(states.every((s) => s.overall >= 0 && s.overall <= 1));
  }
});

test('every stage the server reports maps to a phase people can read', () => {
  const label = (stage: string) => describeAlignProgress(last([phase('submit'), server(stage)]), 0).label;
  assert.equal(label(ALIGN_SERVER_STAGE.prepareWithLyrics), '准备音频');
  assert.equal(label(ALIGN_SERVER_STAGE.prepareAuto), '准备音频');
  assert.equal(label(ALIGN_SERVER_STAGE.transcribe), '识别歌词');
  assert.equal(label(ALIGN_SERVER_STAGE.alignWithLyrics), '逐字对齐');
  assert.equal(label(ALIGN_SERVER_STAGE.alignAuto), '逐字对齐');
  assert.equal(label(describeOverloadRetryStage(2)), '逐字对齐');
  assert.equal(label(WAITING), '等待限流恢复');
  for (const stage of Object.values(ALIGN_SERVER_STAGE)) {
    assert.notEqual(classifyServerStage(stage).phase, null, stage);
  }

  // 换模型、没见过的文案：阶段不变，原话作为补充说明
  const switched = last([server(ALIGN_SERVER_STAGE.transcribe), server(SWITCHED)]);
  assert.equal(switched.phase, 'transcribe');
  assert.deepEqual(describeAlignProgress(switched, 2000).notes, [SWITCHED]);
  const unknown = last([server(ALIGN_SERVER_STAGE.alignWithLyrics), server('以后新加的阶段...')]);
  assert.equal(unknown.phase, 'align');
  assert.deepEqual(describeAlignProgress(unknown, 2000).notes, ['以后新加的阶段...']);
  // 任务已经提交、服务端还没说到哪一步：至少在准备音频
  assert.equal(last([phase('submit'), server('')]).phase, 'prepare');

  // 浏览器每秒才查一次：第一个模型立刻被限流时只看得到“已自动改用”，靠服务端记的 phase 知道已经在对齐
  const sampled = last([server(ALIGN_SERVER_STAGE.prepareWithLyrics), { type: 'server', stage: SWITCHED, phase: 'align' }]);
  assert.equal(describeAlignProgress(sampled, 2000).label, '逐字对齐');
  assert.deepEqual(describeAlignProgress(sampled, 2000).notes, [SWITCHED]);
  assert.equal(last([{ type: 'server', stage: ALIGN_SERVER_STAGE.transcribe, phase: 'upload' }]).phase, 'transcribe');

  // 限流倒计时结束后回到原来的阶段
  const resumed = last([server(ALIGN_SERVER_STAGE.alignWithLyrics), server(WAITING), server(SWITCHED)]);
  assert.equal(resumed.waiting, false);
  assert.equal(describeAlignProgress(resumed, 3000).label, '逐字对齐');
});

test('stages without a real number are indeterminate: stripes and no percentage', () => {
  const aligning = last([phase('upload', 1), phase('submit'), server(ALIGN_SERVER_STAGE.alignWithLyrics)]);
  const view = describeAlignProgress(aligning, 75_000);
  assert.equal(view.percent, null);
  assert.equal(view.filledPercent, 45);
  assert.equal(view.stripedToPercent, 95);
  assert.equal(view.elapsed, '1:15');

  // 上传有真实进度
  const uploading = describeAlignProgress(last([phase('upload', 0.5)]), 1000);
  assert.equal(uploading.label, '上传音频');
  assert.equal(uploading.percent, 11);
  assert.equal(uploading.stripedToPercent, null);

  // 排队没有进度，条纹也要有宽度
  const queued = describeAlignProgress(last([phase('upload', 1), phase('queued')]), 3000);
  assert.equal(queued.percent, null);
  assert.ok(queued.stripedToPercent! - queued.filledPercent >= 12);

  // 状态接口带了 progress（对齐这一步已返回的句子占比）时直接用它，但没做完不会显示 100%
  const reported = describeAlignProgress(last([server(ALIGN_SERVER_STAGE.alignWithLyrics, 0.5)]), 1000);
  assert.equal(reported.label, '逐字对齐');
  assert.equal(reported.percent, 70);
  assert.equal(reported.stripedToPercent, null);
  assert.equal(describeAlignProgress(last([server(ALIGN_SERVER_STAGE.alignWithLyrics, 0)]), 1000).percent, 45);
  assert.equal(describeAlignProgress(last([server(ALIGN_SERVER_STAGE.alignWithLyrics, 1)]), 1000).percent, 95);
  // 模型还在听音频、没开始返回：同一步里先不确定，数字来了再显示
  const thinking = play([server(ALIGN_SERVER_STAGE.alignWithLyrics), server(ALIGN_SERVER_STAGE.alignWithLyrics, 0.2)]);
  assert.deepEqual(thinking.map((s, i) => describeAlignProgress(s, i * 1000).percent), [null, 55]);
  for (const bad of [Number.NaN, '0.5', null, undefined, Infinity]) {
    assert.equal(describeAlignProgress(last([server(ALIGN_SERVER_STAGE.alignWithLyrics, bad)]), 1000).percent, null);
  }
});

test('no progress for 30 seconds adds a note instead of pretending to move', () => {
  const slow = '模型响应较慢，仍在处理中';
  const aligning = last([server(ALIGN_SERVER_STAGE.alignWithLyrics)]);
  const at = (state: AlignProgressState, sinceAdvance: number) =>
    describeAlignProgress(state, state.lastAdvanceAt + sinceAdvance).notes;
  assert.deepEqual(at(aligning, ALIGN_STALL_MS), []);
  assert.deepEqual(at(aligning, ALIGN_STALL_MS + 1), [slow]);
  assert.equal(describeAlignProgress(aligning, aligning.lastAdvanceAt + ALIGN_STALL_MS + 1).percent, null);

  // 同一句文案反复轮询到：不算前进
  const polled = advanceAlignProgress(aligning, server(ALIGN_SERVER_STAGE.alignWithLyrics), 40_000);
  assert.equal(polled.lastAdvanceAt, aligning.lastAdvanceAt);
  // 换了模型：重新计时，说明两句都在
  const switched = advanceAlignProgress(polled, server(SWITCHED), 41_000);
  assert.deepEqual(at(switched, 1000), [SWITCHED]);
  assert.deepEqual(at(switched, ALIGN_STALL_MS + 1), [SWITCHED, slow]);

  // 等限流恢复时有倒计时，不说模型慢；倒计时每秒在变也不算前进
  const waiting = advanceAlignProgress(aligning, server(WAITING), 2000);
  const waitingOn = advanceAlignProgress(waiting, server(describeRateLimitWaitStage(3, '第 1/3 次')), 90_000);
  assert.deepEqual(describeAlignProgress(waitingOn, 90_000).notes, [describeRateLimitWaitStage(3, '第 1/3 次')]);

  assert.deepEqual(at(last([phase('upload', 0.2)]), ALIGN_STALL_MS + 1), ['网络较慢，仍在上传中']);
  assert.deepEqual(at(last([phase('queued')]), ALIGN_STALL_MS + 1), []);
});

test('done shows 100%; a failure keeps the bar where it was and carries the error', () => {
  const aligning = last([phase('upload', 1), phase('submit'), server(ALIGN_SERVER_STAGE.alignWithLyrics)]);
  const done = describeAlignProgress(advanceAlignProgress(aligning, { type: 'done' }, 9000), 9000);
  assert.deepEqual(
    { tone: done.tone, label: done.label, percent: done.percent, filled: done.filledPercent, stripes: done.stripedToPercent },
    { tone: 'done', label: '对齐完成', percent: 100, filled: 100, stripes: null },
  );

  const error = 'Gemini 的 3 个模型都被限流（429）';
  const failedState = advanceAlignProgress(aligning, { type: 'failed', error }, 9000);
  const failed = describeAlignProgress(failedState, 200_000);
  assert.equal(failed.tone, 'failed');
  assert.equal(failed.label, '逐字对齐失败');
  assert.equal(failed.percent, null);
  assert.equal(failed.filledPercent, 45);
  assert.equal(failed.stripedToPercent, null);
  assert.deepEqual(failed.notes, [error]);

  // 结束之后迟到的事件不再改动
  assert.equal(advanceAlignProgress(failedState, server(ALIGN_SERVER_STAGE.alignWithLyrics, 0.9), 9500), failedState);
  assert.equal(advanceAlignProgress(failedState, { type: 'done' }, 9500), failedState);

  const queuedFailure = advanceAlignProgress(last([phase('queued')]), { type: 'failed', error }, 2000);
  assert.equal(describeAlignProgress(queuedFailure, 2000).label, '生成失败');
});
