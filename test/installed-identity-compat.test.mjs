import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installedHost } from './fixtures/installed-host.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const artifact = process.env.OMAA_TEST_OMD_PACKAGE || [join(root, 'dist/oh-my-dsh-0.2.1-alpha.1.omd.0.8.0.tgz'), join(root, 'dist/0.3.0/oh-my-dsh-0.2.1-alpha.1.omd.0.8.0.tgz')].find(existsSync);
const systemTexts = request => request.messages.filter(message => message.role === 'system').map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text || '').join('\n'));

test('OMD identity edits reach installed OMAA requests with enhancement off, including an existing session', { timeout: 90000 }, async t => {
  if (!artifact) { t.skip('Build the alpha compatibility package or set OMAA_TEST_OMD_PACKAGE.'); return; }
  const f = await installedHost(t, { safeEnvironment: true, omdPackagePath: artifact });
  await f.installOmd(); await f.install(); await f.boot();
  const settings = async patch => {
    const headers = { cookie: f.cookie, 'content-type': 'application/json' };
    let path = '/api/dsh-persona/settings';
    const read = await fetch(f.origin + path, { headers });
    if (read.status === 404) path = '/oh-my-dsh/api/settings';
    else {
      assert.equal(read.status, 200);
      headers['if-match'] = read.headers.get('etag');
      assert(headers['if-match'], 'The persona owner must supply a settings revision');
    }
    await read.body?.cancel();
    const saved = await fetch(f.origin + path, { method: 'POST', headers, body: JSON.stringify(patch) });
    assert.equal(saved.status, 200, await saved.text());
  };
  const prefix = (request, expected) => {
    const text = systemTexts(request)[0], split = text.indexOf('You and the user share one workspace');
    assert(split >= 0, 'the preset behavior body must survive the identity replacement');
    const head = text.slice(0, split);
    if (expected) {
      assert.equal(head.split(expected).length, 2, 'exactly one literal user identity above the behavior body');
      assert(!head.includes('You are Codex, a coding agent'));
    } else assert.equal(head.trim(), '', 'disabled personality contributes no identity');
    return text;
  };
  const identity = 'You are USER_IDENTITY_SENTINEL.\nKeep {{raw_identity}} and $& literal.';
  await settings({ identityPrompt: identity });
  const session = await f.create('omaa-codex'); assert.equal((await f.api(session.sessionId)).value.enhancementActive, false);
  let from = f.requests.length; await f.prompt(session.sessionId, 'FIRST_IDENTITY_REQUEST');
  let request = f.requests.slice(from).find(row => row.tools?.length); assert(request);
  prefix(request, identity);
  const changed = 'You are UPDATED_USER_IDENTITY.'; await settings({ identityPrompt: changed });
  from = f.requests.length; await f.prompt(session.sessionId, 'EXISTING_SESSION_IDENTITY_REQUEST');
  request = f.requests.slice(from).find(row => row.tools?.length); assert(!prefix(request, changed).includes(identity));
  await settings({ identityPreset: 'off' });
  from = f.requests.length; await f.prompt(session.sessionId, 'OFF_IDENTITY_REQUEST');
  request = f.requests.slice(from).find(row => row.tools?.length);
  assert(!prefix(request).includes(changed));
});
