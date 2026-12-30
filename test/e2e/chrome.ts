/**
 * 端到端测试用的最小 Chrome 驱动：直接说 DevTools 协议（Node 自带 WebSocket），不需要额外依赖。
 * 每次 launchChrome 都是一个新的浏览器进程；传同一个 profileDir 就等于“关掉浏览器再打开”。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function findChrome(): string | null {
  return CANDIDATES.find((file): file is string => Boolean(file && fs.existsSync(file))) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(label: string, check: () => T | Promise<T>, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`等不到：${label}`);
    await sleep(100);
  }
}

export type Page = Awaited<ReturnType<typeof launchChrome>>;

export async function launchChrome(binary: string, profileDir: string) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-sandbox',
      '--no-first-run',
      '--disable-dev-shm-usage',
      '--window-size=1280,1600',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const port = await until('Chrome 启动', () => {
    try {
      return fs.readFileSync(portFile, 'utf-8').split('\n')[0];
    } catch {
      return null;
    }
  });
  const target = await until('Chrome 页面', async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json(), () => []);
    return (list as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === 'page');
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let nextId = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  const errors: string[] = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message));
    else call.resolve(message.result);
  };
  const send = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      nextId += 1;
      waiting.set(nextId, { resolve, reject });
      socket.send(JSON.stringify({ id: nextId, method, params }));
    });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');

  const evaluate = async (expression: string): Promise<any> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      // 当作用户操作：没有它，页面里新建的 AudioContext 会一直停着（实时录制导出就不会走）
      userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const waitFor = (expression: string, timeoutMs?: number) =>
    until(expression, () => evaluate(expression).catch(() => null), timeoutMs);

  return {
    send,
    evaluate,
    waitFor,
    /** 页面里没有捕获的异常 */
    errors,
    async open(url: string) {
      await send('Page.navigate', { url });
      await waitFor(`location.href.startsWith(${JSON.stringify(url)}) && !!document.querySelector('main')`);
    },
    async chooseFile(selector: string, file: string) {
      const { root } = await send('DOM.getDocument');
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
      await send('DOM.setFileInputFiles', { nodeId, files: [file] });
    },
    /** 点一个可用的按钮：按文字或 aria-label 找 */
    async click(text: string) {
      await waitFor(`(() => {
        const button = [...document.querySelectorAll('button')].find((b) =>
          !b.disabled && (b.textContent.includes(${JSON.stringify(text)}) || b.getAttribute('aria-label') === ${JSON.stringify(text)}));
        button?.click();
        return !!button;
      })()`);
    },
    /** 在输入框里填写并离开（React 要用原生 setter 才认） */
    async fill(selector: string, value: string) {
      await evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(50);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`);
      await sleep(50);
    },
    text: (selector: string): Promise<string> =>
      evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`),
    async screenshot(file: string) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    /** 直接杀掉进程：比正常退出更苛刻，模拟误关、崩溃、关机 */
    async kill() {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
      socket.close();
    },
  };
}
