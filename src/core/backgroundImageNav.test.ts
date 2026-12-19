import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeScrollTopToReveal,
  getImageNavState,
  imageNavDirectionForKey,
  stepImageIndex,
  targetOwnsArrowKeys,
} from './backgroundImageNav.ts';
import { resolveImageFraming, updateBackgroundImageFraming } from './backgroundFraming.ts';
import { normalizeBackgroundImages } from './backgroundCarousel.ts';
import type { CustomBackground } from '../types/lyricVideo';

test('counter is 1-based and the ends are disabled instead of wrapping', () => {
  assert.deepEqual(getImageNavState(0, 54), { position: 1, count: 54, canPrev: false, canNext: true });
  assert.deepEqual(getImageNavState(2, 54), { position: 3, count: 54, canPrev: true, canNext: true });
  assert.deepEqual(getImageNavState(53, 54), { position: 54, count: 54, canPrev: true, canNext: false });
});

test('a single image (or none) has nowhere to go', () => {
  assert.deepEqual(getImageNavState(0, 1), { position: 1, count: 1, canPrev: false, canNext: false });
  assert.deepEqual(getImageNavState(0, 0), { position: 0, count: 0, canPrev: false, canNext: false });
  assert.equal(stepImageIndex(0, 1, 1), null);
  assert.equal(stepImageIndex(0, 1, -1), null);
  assert.equal(stepImageIndex(0, 0, 1), null);
});

test('stepping moves by one and stops at the first / last image', () => {
  assert.equal(stepImageIndex(0, 54, 1), 1);
  assert.equal(stepImageIndex(2, 54, -1), 1);
  assert.equal(stepImageIndex(52, 54, 1), 53);
  assert.equal(stepImageIndex(0, 54, -1), null);
  assert.equal(stepImageIndex(53, 54, 1), null);
});

test('an out-of-range index is clamped rather than producing a bogus counter', () => {
  assert.equal(getImageNavState(99, 3).position, 3);
  assert.equal(getImageNavState(-4, 3).position, 1);
  assert.equal(stepImageIndex(99, 3, -1), 1);
  assert.equal(stepImageIndex(Number.NaN, 3, 1), 1);
});

test('only plain left / right arrows map to a direction', () => {
  assert.equal(imageNavDirectionForKey('ArrowLeft'), -1);
  assert.equal(imageNavDirectionForKey('ArrowRight'), 1);
  for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End', 'a', 'Enter', ' ']) {
    assert.equal(imageNavDirectionForKey(key), null, key);
  }
});

test('arrow keys are left alone while typing or dragging a slider', () => {
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'range' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'text' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'number' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'input', inputType: 'radio' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'TEXTAREA' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'SELECT' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'AUDIO' }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(targetOwnsArrowKeys({ tagName: 'DIV', role: 'slider' }), true);
});

test('arrow keys switch images from buttons, the page body and inert inputs', () => {
  assert.equal(targetOwnsArrowKeys(null), false);
  assert.equal(targetOwnsArrowKeys({ tagName: 'BODY' }), false);
  assert.equal(targetOwnsArrowKeys({ tagName: 'BUTTON' }), false);
  // 填充方式是 role=radio 的按钮：点完「模糊填充」直接按 → 调下一张
  assert.equal(targetOwnsArrowKeys({ tagName: 'BUTTON', role: 'radio' }), false);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'file' }), false);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'color' }), false);
  assert.equal(targetOwnsArrowKeys({ tagName: 'INPUT', inputType: 'checkbox' }), false);
});

test('thumbnail list scrolls only as far as needed to reveal the selected item', () => {
  const base = { viewHeight: 400, itemHeight: 140 };
  // 已经完整可见：不动
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 100, itemTop: 200 }), 100);
  // 在可视区上方：顶边对齐
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 600, itemTop: 300 }), 300);
  // 在可视区下方：底边对齐
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 0, itemTop: 900 }), 900 + 140 - 400);
  // 只露出一半也要补齐
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 0, itemTop: 330 }), 70);
  // 留边
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 600, itemTop: 300, margin: 12 }), 288);
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 0, itemTop: 900, margin: 12 }), 652);
  // 第一项不会滚成负数
  assert.equal(computeScrollTopToReveal({ ...base, scrollTop: 50, itemTop: 0, margin: 12 }), 0);
});

test('an item taller than the list never asks for an impossible margin', () => {
  const got = computeScrollTopToReveal({ scrollTop: 0, viewHeight: 100, itemTop: 500, itemHeight: 140, margin: 12 });
  assert.equal(got, 540);
});

test('walking through images and back keeps every per-image focus and fit setting', () => {
  let bg: CustomBackground = {
    type: 'image',
    imageDataUrl: 'data:a',
    images: ['a', 'b', 'c'].map((id) => ({ id, dataUrl: `data:${id}`, fileName: `${id}.png` })),
    intervalSec: 5,
    scrimOpacity: 0.48,
    blurPx: 0,
  };
  const ids = () => normalizeBackgroundImages(bg).map((item) => item.id);

  // 调第 1 张 → 后一张 → 调第 2 张 → 后一张 → 调第 3 张
  let index = 0;
  bg = updateBackgroundImageFraming(bg, [ids()[index]], { focalX: 0.2, focalY: 0.7 });
  index = stepImageIndex(index, ids().length, 1) ?? index;
  bg = updateBackgroundImageFraming(bg, [ids()[index]], { fit: 'contain_blur' });
  index = stepImageIndex(index, ids().length, 1) ?? index;
  bg = updateBackgroundImageFraming(bg, [ids()[index]], { focalX: 0.9 });
  assert.equal(index, 2);
  assert.equal(stepImageIndex(index, ids().length, 1), null);

  // 一路切回第 1 张，之前的设置都还在
  index = stepImageIndex(index, ids().length, -1) ?? index;
  index = stepImageIndex(index, ids().length, -1) ?? index;
  assert.equal(index, 0);
  const [a, b, c] = normalizeBackgroundImages(bg).map((item) => resolveImageFraming(item));
  assert.deepEqual(a, { focalX: 0.2, focalY: 0.7, fit: 'cover' });
  assert.deepEqual(b, { focalX: 0.5, focalY: 0.5, fit: 'contain_blur' });
  assert.deepEqual(c, { focalX: 0.9, focalY: 0.5, fit: 'cover' });
});
