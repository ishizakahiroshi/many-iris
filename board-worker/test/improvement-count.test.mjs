// The handoff-candidate count on the improvements page, checked against an empty
// list in each state (plan_iris-improvement-loop: 朝の件数に「いつ確認したか」を付ける).
import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateLine } from '../web/improvement-count.js';

const at = Date.UTC(2026, 11, 1, 0, 0);
const format = time => 'T' + (time - at) / 60000;

test('before the first finished check the count is not a number', () => {
  assert.equal(candidateLine(null, 0, format), '引き継ぎ漏れの候補 未集計');
  assert.equal(candidateLine({at:0, count:0, failedAt:at}, 0, format), '引き継ぎ漏れの候補 未集計（T0 の照合は失敗）');
});

test('a finished check shows the list count with when it was checked', () => {
  assert.equal(candidateLine({at, count:0, failedAt:0}, 0, format), '引き継ぎ漏れの候補 0 件（T0 に照合）');
  assert.equal(candidateLine({at, count:2, failedAt:0}, 1, format), '引き継ぎ漏れの候補 1 件（T0 に照合）');
});

test('after a failed check the page keeps the last finished count, not the list', () => {
  assert.equal(candidateLine({at, count:2, failedAt:at + 15 * 60000}, 0, format),
    '引き継ぎ漏れの候補 更新失敗（T15）。前回 T0 の照合では 2 件');
});

test('a check that finished after a failure clears it', () => {
  assert.equal(candidateLine({at:at + 30 * 60000, count:0, failedAt:0}, 0, format), '引き継ぎ漏れの候補 0 件（T30 に照合）');
});
