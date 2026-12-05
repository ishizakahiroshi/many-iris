// Which commit deploy.mjs takes as the active release, checked on synthetic lists
// shaped like `wrangler deployments list --json`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeRelease } from '../scripts/active-release.mjs';

let clock = Date.UTC(2026, 11, 1);
const deployed = (version, hash, by = 'deployment') => ({
  created_on: new Date(clock += 60000).toISOString(),
  annotations: {'workers/triggered_by': by, ...(hash ? {'workers/message': `Deploy board (${hash})`} : {})},
  versions: [{version_id: version, percentage: 100}],
});
const secretChange = version => deployed(version, null, 'secret');
const split = hash => ({...deployed('v-a', hash), versions: [{version_id: 'v-a', percentage: 50}, {version_id: 'v-b', percentage: 50}]});
const etags = table => version => table[version];
const unused = () => { throw Error('the scripts were compared without need'); };

test('a deployment made by deploy.mjs names its commit', () => {
  const list = [deployed('v1', '1a2b3c4'), deployed('v2', '5d6e7f8')];
  assert.deepEqual(activeRelease(list, unused), {version: 'v2', hash: '5d6e7f8', secretChanges: 0});
  assert.deepEqual(activeRelease([...list].reverse(), unused), {version: 'v2', hash: '5d6e7f8', secretChanges: 0});
});

test('a secret change keeps the commit of the deployment before it', () => {
  const once = [deployed('v1', '1a2b3c4'), secretChange('v2')];
  assert.deepEqual(activeRelease(once, etags({v1: 'e1', v2: 'e1'})), {version: 'v2', hash: '1a2b3c4', secretChanges: 1});
  const twice = [...once, secretChange('v3')];
  assert.deepEqual(activeRelease(twice, etags({v1: 'e1', v3: 'e1'})), {version: 'v3', hash: '1a2b3c4', secretChanges: 2});
});

test('a secret change over another script stops the check', () => {
  const list = [deployed('v1', '1a2b3c4'), secretChange('v2')];
  assert.throws(() => activeRelease(list, etags({v1: 'e1', v2: 'e2'})), /does not run the script of the deployment that names 1a2b3c4/);
  assert.throws(() => activeRelease(list, etags({})), /does not run the script/);
});

test('any other deployment without a Git SHA stops the check', () => {
  assert.throws(() => activeRelease([deployed('v1', '1a2b3c4'), deployed('v1', null, 'rollback')], unused),
    /No Git SHA in the active deployment message\./);
  assert.throws(() => activeRelease([deployed('v1', '1a2b3c4'), deployed('v0', null, 'rollback'), secretChange('v2')], unused),
    /No Git SHA in the active deployment message or in the deployment its secret changes came after\./);
  assert.throws(() => activeRelease([secretChange('v1')], unused), /No Git SHA/);
});

test('a split or missing deployment stops the check', () => {
  assert.throws(() => activeRelease([], unused), /single active Worker/);
  assert.throws(() => activeRelease([deployed('v1', '1a2b3c4'), split('5d6e7f8')], unused), /single active Worker/);
  assert.throws(() => activeRelease([split('1a2b3c4'), secretChange('v2')], unused), /No Git SHA/);
});
