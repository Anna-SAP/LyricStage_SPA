/**
 * 对齐（含无歌词时的自动听写）的进度：阶段、百分比、界面文案。前后端共用的纯逻辑。
 *
 * 数字从哪里来：
 * - 上传音频有真实进度（已传的分片 / 总分片）。
 * - 服务端的对齐任务目前只报阶段文案（`stage`），不报数字：听写与对齐都是一次模型调用，中途没有可量的进度。
 *   这些阶段一律是「不确定态」——画滚动条纹，不显示百分比，不按时间估一个数字出来。
 * - 状态接口将来若带上 `progress`（0–1，整个任务的进度），`server` 事件会把它接上，不用再改界面。
 *
 * 百分比只增不减：降级重试、音频过期后重新上传都不会让数字倒退。
 */

/** 服务端对齐任务的阶段文案（`/api/align/status` 的 `stage`）。服务端只用这里的常量，界面按它归类。 */
export const ALIGN_SERVER_STAGE = {
  prepareWithLyrics: '正在优化音频人声分析轨道...',
  prepareAuto: '正在准备音频以识别歌词...',
  transcribe: '正在从音频中识别人声歌词...',
  alignWithLyrics: '正在逐字对齐人声时间轴...',
  alignAuto: '正在逐字对齐识别歌词与人声时间轴...',
  done: '对齐完成',
} as const;

export function describeOverloadRetryStage(attempt: number): string {
  return `AI 语音服务繁忙，正在进行第 ${attempt} 次自动重试...`;
}

export function describeRateLimitWaitStage(seconds: number, roundLabel: string | undefined): string {
  return `Gemini 的模型都被限流，约 ${seconds} 秒后自动重试（${roundLabel}）...`;
}

export type AlignPhase = 'lookup' | 'upload' | 'queued' | 'submit' | 'prepare' | 'transcribe' | 'align';
/** 服务端任务自己的阶段（状态接口的 `phase`） */
export type AlignServerPhase = 'prepare' | 'transcribe' | 'align';

/** 各阶段在整条进度里占的一段（只决定条上的位置，不代表耗时比例） */
const PHASE_SPAN: Readonly<Record<AlignPhase, readonly [number, number]>> = {
  lookup: [0, 0.02],
  upload: [0.02, 0.2],
  queued: [0.2, 0.2],
  submit: [0.2, 0.22],
  prepare: [0.22, 0.28],
  transcribe: [0.28, 0.45],
  align: [0.45, 0.95],
};

/** 服务端任务（准备音频 → 对齐结束）在整条进度里占的一段 */
const SERVER_SPAN: readonly [number, number] = [PHASE_SPAN.prepare[0], PHASE_SPAN.align[1]];

const PHASE_LABEL: Readonly<Record<AlignPhase, string>> = {
  lookup: '查找已保存的结果',
  upload: '上传音频',
  queued: '排队等待',
  submit: '提交对齐任务',
  prepare: '准备音频',
  transcribe: '识别歌词',
  align: '逐字对齐',
};

/** 进度超过这么久没有前进，就补一句说明（不假装完成） */
export const ALIGN_STALL_MS = 30_000;
/** 不确定态的条纹至少画这么宽（占整条的百分点），太窄看不出在动 */
const MIN_STRIPED_POINTS = 12;
/** 到 100% 后停这么久再进结果页，让人看得到它走完了 */
export const ALIGN_DONE_HOLD_MS = 700;

export interface ServerStageInfo {
  /** 这句文案说明任务到了哪个阶段；null = 它不改变阶段（换模型之类），沿用上一个 */
  phase: AlignServerPhase | null;
  /** 正在等限流恢复（文案里有倒计时） */
  waiting: boolean;
  /** 文案里有阶段名之外的信息（换了模型、在重试、还要等多久）时原样带上 */
  detail: string | null;
}

const STAGE_PHASE: ReadonlyMap<string, AlignServerPhase> = new Map<string, AlignServerPhase>([
  [ALIGN_SERVER_STAGE.prepareWithLyrics, 'prepare'],
  [ALIGN_SERVER_STAGE.prepareAuto, 'prepare'],
  [ALIGN_SERVER_STAGE.transcribe, 'transcribe'],
  [ALIGN_SERVER_STAGE.alignWithLyrics, 'align'],
  [ALIGN_SERVER_STAGE.alignAuto, 'align'],
  [ALIGN_SERVER_STAGE.done, 'align'],
]);

/** 把服务端的阶段文案归到界面的阶段上。认不出的文案不改变阶段，原样作为补充说明显示。 */
export function classifyServerStage(stage: string): ServerStageInfo {
  const text = stage.trim();
  const phase = STAGE_PHASE.get(text);
  if (phase) return { phase, waiting: false, detail: null };
  if (/秒后自动重试/.test(text)) return { phase: null, waiting: true, detail: text };
  // 503 的重试只发生在对齐这一步
  if (/服务繁忙，正在进行第 \d+ 次自动重试/.test(text)) return { phase: 'align', waiting: false, detail: text };
  return { phase: null, waiting: false, detail: text || null };
}

export interface AlignProgressState {
  status: 'running' | 'done' | 'failed';
  phase: AlignPhase;
  /** 整体进度 0–1，只增不减 */
  overall: number;
  /** 当前阶段拿得到真实进度，且数字正在往前走；false = 不确定态 */
  determinate: boolean;
  waiting: boolean;
  detail: string | null;
  error: string | null;
  startedAt: number;
  /** 进度上一次前进（换阶段、数字变大、换了模型）的时刻 */
  lastAdvanceAt: number;
}

export type AlignProgressEvent =
  /** 浏览器这一侧的阶段；progress = 这一阶段自己的进度（0–1），给不出就不带 */
  | { type: 'phase'; phase: AlignPhase; progress?: number; detail?: string }
  /**
   * 服务端状态接口的一次回答。phase = 服务端自己记的阶段（旧版本没有，这时按文案归类）；
   * progress = 整个任务的进度（0–1），接口没给就不带
   */
  | { type: 'server'; stage?: string; phase?: unknown; progress?: unknown }
  | { type: 'done' }
  | { type: 'failed'; error: string };

export function startAlignProgress(now: number): AlignProgressState {
  return {
    status: 'running',
    phase: 'lookup',
    overall: 0,
    determinate: false,
    waiting: false,
    detail: null,
    error: null,
    startedAt: now,
    lastAdvanceAt: now,
  };
}

function readFraction(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
}

function readServerPhase(value: unknown): AlignServerPhase | null {
  return value === 'prepare' || value === 'transcribe' || value === 'align' ? value : null;
}

const within = (span: readonly [number, number], fraction: number) => span[0] + (span[1] - span[0]) * fraction;

export function advanceAlignProgress(
  state: AlignProgressState,
  event: AlignProgressEvent,
  now: number,
): AlignProgressState {
  // 结束之后迟到的事件（比如晚到的一次轮询）不再改动
  if (state.status !== 'running') return state;
  if (event.type === 'done') {
    return { ...state, status: 'done', overall: 1, determinate: true, waiting: false, detail: null, lastAdvanceAt: now };
  }
  if (event.type === 'failed') {
    return { ...state, status: 'failed', determinate: false, waiting: false, error: event.error };
  }

  let phase = state.phase;
  let waiting = false;
  let detail: string | null = null;
  /** 这次事件给出的整体进度；null = 这一阶段给不出数字 */
  let reported: number | null = null;

  if (event.type === 'phase') {
    phase = event.phase;
    detail = event.detail ?? null;
    const fraction = readFraction(event.progress);
    if (fraction !== null) reported = within(PHASE_SPAN[phase], fraction);
  } else {
    const info = classifyServerStage(event.stage ?? '');
    // 服务端还没说到哪一步时，任务至少已经提交上去、在准备音频
    phase =
      readServerPhase(event.phase) ??
      info.phase ??
      (PHASE_SPAN[state.phase][0] < PHASE_SPAN.prepare[0] ? 'prepare' : state.phase);
    waiting = info.waiting;
    detail = info.detail;
    const fraction = readFraction(event.progress);
    if (fraction !== null) reported = within(SERVER_SPAN, fraction);
  }

  // 进入一个阶段 = 它之前的都做完了
  const overall = Math.max(state.overall, PHASE_SPAN[phase][0], reported ?? 0);
  const advanced = overall > state.overall || phase !== state.phase || (detail !== state.detail && !waiting);
  return {
    ...state,
    phase,
    overall,
    // 数字比已经显示过的小（重新上传、降级后从头再来）时不拿它冒充进度
    determinate: reported !== null && reported >= state.overall,
    waiting,
    detail,
    lastAdvanceAt: advanced ? now : state.lastAdvanceAt,
  };
}

export interface AlignProgressView {
  tone: 'running' | 'done' | 'failed';
  /** 当前阶段，几个字 */
  label: string;
  /** 不确定态时为 null：不显示数字 */
  percent: number | null;
  /** 实心部分的终点（0–100） */
  filledPercent: number;
  /** 不确定态时条纹滚动的一段终点（0–100）；null = 不画条纹 */
  stripedToPercent: number | null;
  /** 已经过去的时间，如 0:42 */
  elapsed: string;
  /** 阶段名下面的补充说明（换模型、限流倒计时、响应慢、出错原因） */
  notes: string[];
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 界面上该显示什么。`now` 由调用方每秒给一次（已用时与“停了多久”都靠它）。 */
export function describeAlignProgress(state: AlignProgressState, now: number): AlignProgressView {
  // 向下取整：没做完就不会显示 100%
  const filledPercent = state.status === 'done' ? 100 : Math.min(99, Math.floor(state.overall * 100));
  const elapsed = formatElapsed(now - state.startedAt);
  if (state.status === 'done') {
    return { tone: 'done', label: '对齐完成', percent: 100, filledPercent, stripedToPercent: null, elapsed, notes: [] };
  }
  if (state.status === 'failed') {
    return {
      tone: 'failed',
      label: state.phase === 'lookup' || state.phase === 'queued' ? '生成失败' : `${PHASE_LABEL[state.phase]}失败`,
      percent: null,
      filledPercent,
      stripedToPercent: null,
      elapsed,
      notes: state.error ? [state.error] : [],
    };
  }

  const notes: string[] = [];
  if (state.detail) notes.push(state.detail);
  if (!state.waiting && state.phase !== 'queued' && now - state.lastAdvanceAt > ALIGN_STALL_MS) {
    notes.push(state.phase === 'upload' ? '网络较慢，仍在上传中' : '模型响应较慢，仍在处理中');
  }
  return {
    tone: 'running',
    label: state.waiting ? '等待限流恢复' : PHASE_LABEL[state.phase],
    percent: state.determinate ? filledPercent : null,
    filledPercent,
    stripedToPercent: state.determinate
      ? null
      : Math.min(99, Math.max(filledPercent + MIN_STRIPED_POINTS, Math.round(PHASE_SPAN[state.phase][1] * 100))),
    elapsed,
    notes,
  };
}
