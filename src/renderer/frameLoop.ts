/**
 * 逐帧重画：立刻画一帧；`continuous` 时之后每个动画帧再画一次，直到调用返回的停止函数。
 *
 * 同一时刻只排着一个动画帧请求，停止后保证不再画。（以前预览里开始时多排了一个，停止时只取消得掉一个：
 * 每次重启循环都漏掉一条停不下来的，越积越多，页面越来越慢，而且歌曲暂停后它还在叫背景视频播放。）
 */
export function startFrameLoop(
  draw: () => void,
  continuous: boolean,
  schedule: (callback: () => void) => number = (callback) => requestAnimationFrame(callback),
  cancel: (id: number) => void = (id) => cancelAnimationFrame(id),
): () => void {
  let stopped = false;
  let pending: number | null = null;
  const tick = () => {
    pending = null;
    if (stopped) return;
    draw();
    if (continuous && !stopped) pending = schedule(tick);
  };
  tick();
  return () => {
    stopped = true;
    if (pending !== null) cancel(pending);
    pending = null;
  };
}
