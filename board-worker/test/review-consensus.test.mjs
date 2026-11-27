import {test} from 'node:test';
import assert from 'node:assert/strict';
import {needsThirdReview} from '../src/review-consensus.ts';

test('only disagreement or missing reasoning from two finished reviewers reaches Gemini',()=>{
  const done=report=>({state:'done',report});
  const wait=done('推奨＝観測待ち。根拠は同じ版のCI');
  assert.equal(needsThirdReview([wait]),false);
  assert.equal(needsThirdReview([wait,{state:'in_progress',report:''}]),false);
  assert.equal(needsThirdReview([wait,wait]),false);
  assert.equal(needsThirdReview([wait,done('推奨：やる。根拠は状態遷移の失敗')]),true);
  assert.equal(needsThirdReview([wait,done('判定のみ実施')]),true);
});
