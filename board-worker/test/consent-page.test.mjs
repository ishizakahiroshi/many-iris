// The OAuth consent page (src/consent-page.ts): which role is already selected
// when it opens, and that the owner always chooses exactly one role. Pure
// rendering with synthetic app details; no Worker, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROLES, consentPage, isRole, suggestedRole } from '../src/consent-page.ts';

const page = (clientDomain, clientName = 'Example App') =>
  consentPage({ clientName, clientDomain, redirectHost: 'app.example.com', redirectIsLoopback: false }, 'h-1', 'oauth-example');
const checkedRoles = (html) => [...html.matchAll(/value="([a-z]+)" required checked/g)].map((m) => m[1]);

test('Claude apps start with the Claude Duet role, ChatGPT with dots', () => {
  for (const domain of ['claude.ai', 'claude.com', 'www.claude.ai', 'anthropic.com', 'CLAUDE.AI']) assert.equal(suggestedRole(domain), 'duet', domain);
  for (const domain of ['chatgpt.com', 'openai.com', 'platform.openai.com']) assert.equal(suggestedRole(domain), 'dots', domain);
});

test('other apps and look-alike domains start with nothing selected', () => {
  for (const domain of [undefined, '', 'example.com', 'notclaude.ai', 'claude.ai.example.com', 'chatgpt.com.example.net']) {
    assert.equal(suggestedRole(domain), null, String(domain));
  }
});

test('a suggested role is selected and the other roles fold under one summary', () => {
  const html = page('claude.ai');
  assert.deepEqual(checkedRoles(html), ['duet']);
  assert.ok(html.indexOf('value="duet"') < html.indexOf('<details>'));
  assert.ok(html.indexOf('<details>') < html.indexOf('value="dots"') && html.indexOf('<details>') < html.indexOf('value="board"'));
  assert.deepEqual(checkedRoles(page('chatgpt.com')), ['dots']);
});

test('without a suggestion every role is shown, none selected, and each is required', () => {
  const html = page(undefined);
  assert.deepEqual(checkedRoles(html), []);
  assert.ok(!html.includes('<details>'));
  for (const role of ROLES) assert.ok(html.includes(`name="role" value="${role}" required`), role);
});

test('two buttons: approve, and decline without choosing a role', () => {
  const html = page('claude.ai');
  assert.equal([...html.matchAll(/<button /g)].length, 2);
  assert.ok(html.includes('name="decision" value="approve"'));
  assert.ok(html.includes('name="decision" value="deny" formnovalidate'));
});

test('every role line says what it may do and the name it writes under', () => {
  const html = page(undefined);
  assert.ok(html.includes('記録は「duet」') && html.includes('記録は「dots」') && html.includes('記録は「oauth-example」'));
});

test('the app name and the actor are escaped', () => {
  const html = consentPage({ clientName: 'Test <App>', clientDomain: undefined, redirectHost: 'a.example.com', redirectIsLoopback: false }, 'h"1', 'oauth-<x>');
  assert.ok(html.includes('Test &#60;App&#62;') && !html.includes('Test <App>'));
  assert.ok(html.includes('value="h&#34;1"') && html.includes('oauth-&#60;x&#62;'));
});

test('only the three roles are accepted from the form', () => {
  for (const role of ROLES) assert.equal(isRole(role), true, role);
  for (const value of [null, undefined, '', 'approve', 'approve-dots', 'DUET', 'owner', 'hold', ['duet']]) assert.equal(isRole(value), false, String(value));
});
