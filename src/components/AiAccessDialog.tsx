import { useEffect, useState } from 'react';
import { AlertCircle, Eye, EyeOff, KeyRound, ShieldCheck, Ticket, X } from 'lucide-react';
import {
  ACCESS_REQUIRED_EVENT,
  clearAiAccess,
  fetchServerConfig,
  loadAiAccess,
  saveAiAccess,
  type PublicServerConfig,
} from '../api/aiAccess';

interface AiAccessDialogProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

/**
 * 「AI 访问」窗口：访客填写自己的 Gemini API Key（BYOK）或邀请码。
 * 迁移后新增，用于保护站点所有者的 API 额度（见 README「AI 访问模式与额度保护」）。
 */
export function AiAccessDialog({ open, onOpen, onClose }: AiAccessDialogProps) {
  const [config, setConfig] = useState<PublicServerConfig | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [accessCode, setAccessCode] = useState('');
  const [remember, setRemember] = useState(false);
  const [showKey, setShowKey] = useState(false);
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
    setApiKey(state.geminiApiKey);
    setAccessCode(state.accessCode);
    setRemember(state.remember);
    setShowKey(false);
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

  const handleSave = () => {
    saveAiAccess({
      geminiApiKey: byokEnabled ? apiKey : '',
      accessCode: inviteEnabled ? accessCode : '',
      remember,
    });
    setReason(null);
    setSavedHint(remember ? '已保存到此浏览器。' : '已保存，关闭此标签页后自动清除。');
    setTimeout(onClose, 600);
  };

  const handleClear = () => {
    clearAiAccess();
    setApiKey('');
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
      <div className="w-full max-w-md rounded-xl border border-white/15 bg-[#121216] p-6 shadow-2xl">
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
          歌词对齐、自动听写与 AI 翻译会调用 Google Gemini。
          {byokEnabled && inviteEnabled
            ? '你可以填写站点管理员发放的邀请码，或使用你自己的 Gemini API Key。'
            : inviteEnabled
              ? '本站需要站点管理员发放的邀请码。'
              : '本站使用你自己的 Gemini API Key，费用与配额计入你的账号。'}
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
            <label className="block space-y-1.5">
              <span className="flex items-center justify-between gap-1.5 text-xs font-medium text-[#A1A1AA]">
                <span className="flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5" />
                  你的 Gemini API Key
                </span>
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer noopener"
                  className="text-[11px] text-[#E04F33] hover:underline"
                >
                  获取 Key
                </a>
              </span>
              <span className="flex items-center gap-2">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="AIza..."
                  className="w-full rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-2 font-mono text-sm text-[#F4F2ED] placeholder:text-white/25 focus:border-[#E04F33]/60 focus:outline-none"
                />
                <button
                  type="button"
                  aria-label={showKey ? '隐藏 Key' : '显示 Key'}
                  onClick={() => setShowKey((v) => !v)}
                  className="rounded-lg border border-white/10 p-2 text-[#A1A1AA] hover:bg-white/5 hover:text-white cursor-pointer"
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </span>
            </label>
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
              Key 与邀请码只保存在你的浏览器，仅在调用 AI 时随单次请求发给本站服务器并转发给 Google；服务器不落盘、不写日志。
              {config &&
                ` 每个网络地址每小时最多 ${config.limits.aiPerIpPerHour} 次 AI 请求；音频上限 ${config.limits.maxAudioMb} MB / ${config.limits.maxAudioMinutes} 分钟。`}
            </span>
          </div>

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
