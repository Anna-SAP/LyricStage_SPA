import { useEffect, useState, useSyncExternalStore } from 'react';
import { AlertCircle, Eye, EyeOff, KeyRound, ShieldCheck, Ticket, X } from 'lucide-react';
import {
  ACCESS_REQUIRED_EVENT,
  clearAiAccess,
  fetchServerConfig,
  loadAiAccess,
  saveAiAccess,
  type PublicServerConfig,
} from '../api/aiAccess';
import { getAiRunLog, subscribeAiRunLog } from '../api/aiRunLog';
import { AI_ENGINE_IDS, AI_ENGINE_LABELS, describeAiRun, type AiEngineId } from '../core/aiRun';

interface AiAccessDialogProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

/** 三家 Key 的输入框：文案、占位与申请地址 */
const KEY_FIELDS: Readonly<Record<AiEngineId, { placeholder: string; href: string }>> = {
  gemini: { placeholder: 'AIza...', href: 'https://aistudio.google.com/apikey' },
  claude: { placeholder: 'sk-ant-...', href: 'https://platform.claude.com/settings/keys' },
  openai: { placeholder: 'sk-...', href: 'https://platform.openai.com/api-keys' },
};

function ApiKeyField({
  engine,
  value,
  hint,
  onChange,
}: {
  engine: AiEngineId;
  value: string;
  hint: string;
  onChange: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const { placeholder, href } = KEY_FIELDS[engine];
  const label = AI_ENGINE_LABELS[engine];
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-1.5 text-xs font-medium text-[#A1A1AA]">
        <label htmlFor={`ai-key-${engine}`} className="flex items-center gap-1.5">
          <KeyRound className="h-3.5 w-3.5" />
          <span>
            你的 {label} API Key<span className="font-normal text-[#71717A]">（{hint}）</span>
          </span>
        </label>
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={`获取 ${label} API Key`}
          className="shrink-0 text-[11px] text-[#E04F33] hover:underline"
        >
          获取 Key
        </a>
      </div>
      <div className="flex items-center gap-2">
        <input
          id={`ai-key-${engine}`}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          className="w-full rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-2 font-mono text-sm text-[#F4F2ED] placeholder:text-white/25 focus:border-[#E04F33]/60 focus:outline-none"
        />
        <button
          type="button"
          aria-label={`${visible ? '隐藏' : '显示'} ${label} Key`}
          onClick={() => setVisible((v) => !v)}
          className="rounded-lg border border-white/10 p-2 text-[#A1A1AA] hover:bg-white/5 hover:text-white cursor-pointer"
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );
}

/**
 * 「AI 访问」窗口：访客填写自己的 API Key（BYOK：Gemini，翻译还可选 Claude / OpenAI）或邀请码，
 * 选择翻译引擎，并查看最近几次 AI 调用实际用的模型。
 * 迁移后新增，用于保护站点所有者的 API 额度（见 README「AI 访问模式与额度保护」）。
 */
export function AiAccessDialog({ open, onOpen, onClose }: AiAccessDialogProps) {
  const [config, setConfig] = useState<PublicServerConfig | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [keys, setKeys] = useState<Record<AiEngineId, string>>({ gemini: '', claude: '', openai: '' });
  const [translateEngine, setTranslateEngine] = useState<AiEngineId>('gemini');
  const [accessCode, setAccessCode] = useState('');
  const [remember, setRemember] = useState(false);
  const recentRuns = useSyncExternalStore(subscribeAiRunLog, getAiRunLog);
  const [savedHint, setSavedHint] = useState<string | null>(null);

  useEffect(() => {
    void fetchServerConfig().then(setConfig);
    const onRequired = (e: Event) => {
      const detail = (e as CustomEvent<{ reason?: string }>).detail;
      setReason(detail?.reason || null);
      onOpen();
    };
    window.addEventListener(ACCESS_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(ACCESS_REQUIRED_EVENT, onRequired);
  }, [onOpen]);

  useEffect(() => {
    if (!open) return;
    const state = loadAiAccess();
    setKeys({ gemini: state.geminiApiKey, claude: state.claudeApiKey, openai: state.openaiApiKey });
    setTranslateEngine(state.translateEngine);
    setAccessCode(state.accessCode);
    setRemember(state.remember);
    setSavedHint(null);
    void fetchServerConfig().then(setConfig);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const byokEnabled = config ? config.byokEnabled : true;
  const inviteEnabled = config ? config.inviteEnabled : false;

  const setKey = (engine: AiEngineId) => (value: string) => setKeys((prev) => ({ ...prev, [engine]: value }));
  const hasEngine = (engine: AiEngineId) =>
    Boolean(keys[engine].trim()) || (engine === 'gemini' && inviteEnabled && Boolean(accessCode.trim()));
  const backups = AI_ENGINE_IDS.filter((engine) => engine !== translateEngine && hasEngine(engine));

  const handleSave = () => {
    saveAiAccess({
      geminiApiKey: byokEnabled ? keys.gemini : '',
      claudeApiKey: byokEnabled ? keys.claude : '',
      openaiApiKey: byokEnabled ? keys.openai : '',
      translateEngine,
      accessCode: inviteEnabled ? accessCode : '',
      remember,
    });
    setReason(null);
    setSavedHint(remember ? '已保存到此浏览器。' : '已保存，关闭此标签页后自动清除。');
    setTimeout(onClose, 600);
  };

  const handleClear = () => {
    clearAiAccess();
    setKeys({ gemini: '', claude: '', openai: '' });
    setTranslateEngine('gemini');
    setAccessCode('');
    setRemember(false);
    setSavedHint('已清除本浏览器中保存的 Key 与邀请码。');
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ai-access-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-xl border border-white/15 bg-[#121216] p-6 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 id="ai-access-dialog-title" className="font-display text-lg font-semibold text-[#F4F2ED]">
            AI 访问
          </h2>
          <button
            type="button"
            aria-label="关闭 AI 访问窗口"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2 text-sm leading-relaxed text-[#A1A1AA]">
          歌词对齐与自动听写要听音频，只能用 Google Gemini；AI 翻译可以用 Gemini
          {byokEnabled ? '、Claude 或 OpenAI。' : '。'}
          {byokEnabled && inviteEnabled
            ? '你可以填写站点管理员发放的邀请码，或使用你自己的 API Key。'
            : inviteEnabled
              ? '本站需要站点管理员发放的邀请码。'
              : '本站使用你自己的 API Key，费用与配额计入你的账号。'}
          示例作品、时间轴微调、背景轮播、分享与视频导出不需要 AI。
        </p>

        {config?.aiDisabled && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-950/30 px-3 py-2.5 text-xs text-amber-100">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
            <span>AI 功能已被站点管理员暂时关闭（熔断开关已开启），对齐与翻译暂不可用。</span>
          </div>
        )}

        {reason && !config?.aiDisabled && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-950/30 px-3 py-2.5 text-xs text-red-200"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
            <span>{reason}</span>
          </div>
        )}

        <div className="mt-5 space-y-4">
          {inviteEnabled && (
            <label className="block space-y-1.5">
              <span className="flex items-center gap-1.5 text-xs font-medium text-[#A1A1AA]">
                <Ticket className="h-3.5 w-3.5" />
                邀请码
              </span>
              <input
                type="text"
                value={accessCode}
                onChange={(e) => setAccessCode(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="由站点管理员发放"
                className="w-full rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-2 text-sm text-[#F4F2ED] placeholder:text-white/25 focus:border-[#E04F33]/60 focus:outline-none"
              />
            </label>
          )}

          {byokEnabled && (
            <>
              <ApiKeyField engine="gemini" value={keys.gemini} hint="对齐、听写、翻译" onChange={setKey('gemini')} />

              <fieldset className="space-y-3 border-t border-white/10 pt-4">
                <legend className="sr-only">AI 翻译引擎</legend>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span aria-hidden="true" className="text-xs font-medium text-[#A1A1AA]">
                    AI 翻译引擎
                  </span>
                  <div className="flex rounded-lg border border-white/10 bg-[#0A0A0C] p-0.5">
                    {AI_ENGINE_IDS.map((engine) => (
                      <label
                        key={engine}
                        className={`cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors focus-within:outline-2 focus-within:outline-[#E04F33] ${
                          translateEngine === engine ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-white'
                        }`}
                      >
                        <input
                          type="radio"
                          name="ai-translate-engine"
                          value={engine}
                          checked={translateEngine === engine}
                          onChange={() => setTranslateEngine(engine)}
                          className="sr-only"
                        />
                        {AI_ENGINE_LABELS[engine]}
                      </label>
                    ))}
                  </div>
                </div>
                <ApiKeyField engine="claude" value={keys.claude} hint="选填，仅翻译" onChange={setKey('claude')} />
                <ApiKeyField engine="openai" value={keys.openai} hint="选填，仅翻译" onChange={setKey('openai')} />
                <p className="text-[11px] leading-relaxed text-[#A1A1AA]">
                  {!hasEngine(translateEngine)
                    ? `还没有填 ${AI_ENGINE_LABELS[translateEngine]} 的 Key，${
                        backups.length > 0 ? `翻译会先用 ${AI_ENGINE_LABELS[backups[0]]}。` : '翻译暂不可用。'
                      }`
                    : backups.length > 0
                      ? `${AI_ENGINE_LABELS[translateEngine]} 被限流时，翻译会自动切换到 ${backups
                          .map((engine) => AI_ENGINE_LABELS[engine])
                          .join('、')}。`
                      : `再填一家的 Key，${AI_ENGINE_LABELS[translateEngine]} 被限流时翻译会自动切换过去。`}
                  {config?.aiModels?.[translateEngine] &&
                    ` ${AI_ENGINE_LABELS[translateEngine]} 使用的模型：${config.aiModels[translateEngine].join(' → ')}。`}
                </p>
              </fieldset>
            </>
          )}

          <label className="flex items-center gap-2 text-xs text-[#A1A1AA] cursor-pointer">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="accent-[#E04F33]"
            />
            在此浏览器记住（不勾选则关闭标签页后自动清除）
          </label>

          <div className="flex items-start gap-2 rounded-lg bg-[#0A0A0C] px-3 py-2.5 text-[11px] leading-relaxed text-[#A1A1AA]">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span>
              Key 与邀请码只保存在你的浏览器，仅在调用 AI 时随单次请求发给本站服务器并转发给对应的 AI 供应商；服务器不落盘、不写日志。
              {config &&
                ` 每个网络地址每小时最多 ${config.limits.aiPerIpPerHour} 次 AI 请求；音频上限 ${config.limits.maxAudioMb} MB / ${config.limits.maxAudioMinutes} 分钟。`}
            </span>
          </div>

          {recentRuns.length > 0 && (
            <details className="rounded-lg border border-white/10 px-3 py-2 text-[11px] text-[#A1A1AA]">
              <summary className="cursor-pointer font-medium">最近的 AI 调用（{recentRuns.length}）</summary>
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto leading-relaxed">
                {recentRuns.map(({ id, at, run }) => (
                  <li key={id} className={run.switched ? 'text-amber-200' : undefined}>
                    <span className="tabular-nums text-[#71717A]">
                      {new Date(at).toLocaleTimeString('zh-CN', { hour12: false })}
                    </span>{' '}
                    {describeAiRun(run)}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {savedHint && <p className="text-xs text-emerald-300">{savedHint}</p>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleClear}
              className="rounded-lg border border-white/15 px-4 py-2 text-xs font-medium text-[#F4F2ED] hover:bg-white/5 cursor-pointer"
            >
              清除
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white hover:bg-[#C94329] cursor-pointer"
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
