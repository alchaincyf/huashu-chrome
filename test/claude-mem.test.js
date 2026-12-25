// Hermetic loopback HTTP mock tests for src/lib/claude-mem.js and opt-in learnings hooks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP_LEARNINGS = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-cmem-learnings-'));
process.env.HUASHU_CHROME_LEARNINGS_DIR = TMP_LEARNINGS;
delete process.env.HUASHU_CHROME_CLAUDE_MEM;

const {
  ClaudeMemClient,
  ClaudeMemError,
  CLAUDE_MEM_MCP_PRESETS,
  USER_AGENT,
  deriveProjectName,
  redactValue,
  scrubText,
  stripPrivateTags,
  validateProject,
  validateToken,
  validateWorkerUrl,
} = await import('../src/lib/claude-mem.js');

const {
  getLearnings,
  getLearningsWithMemory,
  isClaudeMemEnabled,
  saveLearnings,
  saveLearningsWithMemory,
} = await import('../src/lib/learnings.js');

async function withMockServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    if (rawBody) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = null;
      }
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const entry = {
      method: req.method,
      path: url.pathname,
      searchParams: url.searchParams,
      headers: req.headers,
      rawBody,
      jsonBody,
    };
    requests.push(entry);
    await handler(entry, res, req);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('pinned MCP presets match SPEC §1.4', () => {
  assert.equal(CLAUDE_MEM_MCP_PRESETS.stdio.command, 'npx');
  assert.deepEqual(CLAUDE_MEM_MCP_PRESETS.stdio.args, ['-y', 'claude-mem@17.18.1', 'mcp']);
  assert.equal(CLAUDE_MEM_MCP_PRESETS.http.url, 'https://cmem.ai/api/mcp');
});

test('loopback URL, token, and project fail-closed validation (zero network calls)', async () => {
  assert.equal(isClaudeMemEnabled(), false);

  // Valid loopback URLs
  for (const okUrl of [
    'http://127.0.0.1:37777',
    'http://localhost:37777',
    'http://[::1]:37777',
    'http://[::ffff:127.0.0.1]:37777',
  ]) {
    assert.ok(validateWorkerUrl(okUrl));
  }

  // Non-loopback, bad protocol, and embedded credentials must fail closed
  for (const badUrl of [
    'http://example.com:37777',
    'http://192.168.1.25:37777',
    'http://127.0.0.1.evil.com:37777',
    'file:///tmp/x',
    'http://user:pass@127.0.0.1:37777',
    'not a url',
  ]) {
    assert.throws(() => validateWorkerUrl(badUrl), ClaudeMemError);
  }
  assert.ok(validateWorkerUrl('https://remote.example:37777', { allowRemote: true }));
  assert.throws(
    () => validateWorkerUrl('https://u:p@remote.example:37777', { allowRemote: true }),
    ClaudeMemError
  );

  // CR/LF injection rejected in token and project
  assert.throws(() => validateToken('tok\r\nEvil: 1'), ClaudeMemError);
  assert.throws(() => validateProject('proj\nEvil: 1'), ClaudeMemError);
  assert.throws(() => validateProject(''), ClaudeMemError);
  assert.throws(() => validateProject('   '), ClaudeMemError);
  assert.throws(() => validateProject(null), ClaudeMemError);

  // Disambiguated directory project naming (<basename>-<sha256_8>)
  const p1 = deriveProjectName('/tmp/alpha/app');
  const p2 = deriveProjectName('/tmp/beta/app');
  assert.match(p1, /^app-[0-9a-f]{8}$/);
  assert.match(p2, /^app-[0-9a-f]{8}$/);
  assert.notEqual(p1, p2);

  // Verify client fails closed before any network call when project is missing
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    },
    async ({ baseUrl, requests }) => {
      const client = new ClaudeMemClient({ workerUrl: baseUrl });
      await assert.rejects(() => client.search({ query: 'test' }), ClaudeMemError);
      await assert.rejects(() => client.semanticContext({ query: 'test' }), ClaudeMemError);
      await assert.rejects(() => client.timeline({ query: 'test' }), ClaudeMemError);
      await assert.rejects(() => client.getObservations([1]), ClaudeMemError);
      await assert.rejects(() => client.saveMemory({ text: 'hi', allowSave: true }), ClaudeMemError);
      assert.equal(requests.length, 0);
    }
  );
});

test('headers: User-Agent set, zero browser headers, /api/health never sends auth tokens', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.path === '/api/health') {
        res.end(JSON.stringify({ status: 'ok', version: '17.18.1' }));
        return;
      }
      res.end(JSON.stringify({ observations: [{ id: 1, project: 'proj-1', title: 'ok', text: 'data' }] }));
    },
    async ({ baseUrl, requests }) => {
      const client = new ClaudeMemClient({
        workerUrl: baseUrl,
        token: 'secret-local-tok',
        project: 'proj-1',
      });

      const h = await client.health();
      assert.equal(h.ok, true);
      assert.equal(h.online, true);

      const s = await client.search({ query: 'feishu', obsType: 'bugfix', type: 'observations' });
      assert.equal(s.ok, true);
      assert.equal(s.observations.length, 1);

      assert.equal(requests.length, 2);
      for (const req of requests) {
        assert.equal(req.headers['user-agent'], USER_AGENT);
        assert.equal(req.headers.origin, undefined);
        assert.equal(req.headers.referer, undefined);
        for (const key of Object.keys(req.headers)) {
          assert.ok(!key.startsWith('sec-fetch-'), `unexpected browser header ${key}`);
        }
      }

      // /api/health must NEVER carry auth headers
      assert.equal(requests[0].headers['x-claude-mem-token'], undefined);
      assert.equal(requests[0].headers.authorization, undefined);

      // Non-health routes carry both auth headers when token is configured
      assert.equal(requests[1].headers['x-claude-mem-token'], 'secret-local-tok');
      assert.equal(requests[1].headers.authorization, 'Bearer secret-local-tok');
    }
  );
});

test('verified routes: search mapping, semantic len>=3, timeline XOR & isError/UserPrompt, batch countAccess=false', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.path === '/api/search') {
        assert.equal(req.searchParams.get('format'), 'json');
        res.end(
          JSON.stringify({
            observations: [
              { id: 10, project: 'proj-a', title: 'mine' },
              { id: 11, project: 'proj-other', title: 'leaked-other-project' },
            ],
          })
        );
        return;
      }
      if (req.path === '/api/context/semantic') {
        res.end(
          JSON.stringify({
            results: [
              { id: 20, project: 'proj-a', title: 'semantic-hit' },
              { id: 21, project: 'proj-b', title: 'foreign-hit' },
            ],
          })
        );
        return;
      }
      if (req.path === '/api/timeline') {
        if (req.searchParams.get('anchor') === '999') {
          res.end(
            JSON.stringify({
              isError: true,
              content: [{ type: 'text', text: 'Anchor observation #999 not found' }],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '### User Prompt #42\ncheck login\n\nObservation #101: fixed auth\nObservation #102: added test',
              },
            ],
          })
        );
        return;
      }
      if (req.path === '/api/observations/batch') {
        assert.equal(req.jsonBody.countAccess, false);
        if (req.jsonBody.ids.includes(200)) {
          // Raw array shape
          res.end(
            JSON.stringify([
              { id: 200, project: 'proj-a', text: 'array-shape' },
              { id: 201, project: 'proj-other', text: 'drop-me' },
            ])
          );
          return;
        }
        // Object shape
        res.end(
          JSON.stringify({
            observations: [
              { id: 101, project: 'proj-a', text: 'object-shape' },
              { id: 102, project: 'proj-z', text: 'drop-me-too' },
            ],
          })
        );
        return;
      }
      res.end('{}');
    },
    async ({ baseUrl, requests }) => {
      const client = new ClaudeMemClient({ workerUrl: baseUrl, project: 'proj-a' });

      // Search maps obsType -> obs_type and type -> type, and filters by project
      const s = await client.search({ query: 'login', obsType: 'bugfix', type: 'observations', limit: 5 });
      assert.equal(s.observations.length, 1);
      assert.equal(s.observations[0].id, 10);
      assert.equal(requests.at(-1).searchParams.get('obs_type'), 'bugfix');
      assert.equal(requests.at(-1).searchParams.get('type'), 'observations');
      assert.equal(requests.at(-1).searchParams.get('project'), 'proj-a');

      // Semantic context: short query (<3) falls back to /api/search, never /api/context/semantic
      const semShort = await client.semanticContext({ query: '  ab  ' });
      assert.equal(semShort.fallback, 'search');
      assert.equal(requests.at(-1).path, '/api/search');

      // Empty semantic query makes zero network calls
      const beforeEmpty = requests.length;
      const semEmpty = await client.semanticContext({ query: '   ' });
      assert.equal(semEmpty.fallback, 'empty_query');
      assert.equal(requests.length, beforeEmpty);

      // Semantic query len >= 3 invokes POST /api/context/semantic and filters project
      const semLong = await client.semanticContext({ query: 'abc' });
      assert.equal(requests.at(-1).path, '/api/context/semantic');
      assert.deepEqual(semLong.observations.map((o) => o.id), [20]);

      // Timeline: anchor XOR query enforced before any network call
      const beforeTl = requests.length;
      await assert.rejects(() => client.timeline({ anchor: 1, query: 'x' }), ClaudeMemError);
      await assert.rejects(() => client.timeline({}), ClaudeMemError);
      assert.equal(requests.length, beforeTl);

      // Timeline: isError: true treated as failure; never parses missing anchor ID #999
      const tlErr = await client.timeline({ anchor: 999 });
      assert.equal(tlErr.ok, false);
      assert.deepEqual(tlErr.ids, []);

      // Timeline: ignores User Prompt #42 heading when parsing observation IDs
      const tlOk = await client.timeline({ query: 'auth' });
      assert.equal(tlOk.ok, true);
      assert.deepEqual(tlOk.ids, [101, 102]);
      assert.ok(!tlOk.ids.includes(42));

      // Observations batch: countAccess: false always sent, both object & array shapes + project filter
      const bObj = await client.getObservations([101, 102]);
      assert.deepEqual(bObj.observations.map((o) => o.id), [101]);
      const bArr = await client.getObservations([200, 201]);
      assert.deepEqual(bArr.observations.map((o) => o.id), [200]);
    }
  );
});

test('pre-save <private> fixed-point + secret redaction + opt-in save gating', async () => {
  // Nested, case-insensitive, stray </private>, reconstructed opener, unclosed to EOF, linear-time safety
  assert.equal(stripPrivateTags('<PRIVATE>a <private>b</private> c</PRIVATE>keep'), 'keep');
  assert.equal(stripPrivateTags('before <pri</private>vate>SECRET</private>'), 'before ');
  assert.equal(stripPrivateTags('<pri</private>vate>SECRET</private>ok').includes('SECRET'), false);
  assert.equal(stripPrivateTags('before <pri<private>X</private>vate>SECRET</private>ok'), 'before ok');
  assert.equal(stripPrivateTags('safe <private attr="1">unclosed secret'), 'safe ');
  assert.equal(stripPrivateTags('visible <private foo <bar>SECRET'), 'visible ');
  assert.equal(stripPrivateTags('visible <private foo <bar>SECRET</private>'), 'visible ');
  assert.equal(scrubText('keep <private reason="x<y">SECRET1</private> end'), 'keep  end');
  assert.equal(scrubText("keep <private reason='x>y'>SECRET2</private> end"), 'keep  end');
  assert.equal(stripPrivateTags('keep <privatekey>ok</privatekey>'), 'keep <privatekey>ok</privatekey>');

  const t0 = Date.now();
  const nasty = '<private '.repeat(50000) + 'tail';
  assert.equal(stripPrivateTags(nasty), '');
  assert.ok(Date.now() - t0 < 500, 'stripPrivateTags must run in linear time');

  // Secret patterns with non-alphanumeric boundaries (Markdown _sk-..._, backticks, PEM, Bearer)
  const raw = [
    'token _sk-test123456_ and `ghp_AbCdEf123456` and github_pat_1234567890_abc',
    'google AIzaSyDummyKey12345 aws AKIAIOSFODNN7EXAMPLE slack xoxb-123456-abcdef',
    'header _Bearer my.jwt.token_ here',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const scrubbed = scrubText(raw);
  for (const leak of ['sk-test123456', 'ghp_AbCdEf123456', 'github_pat_1234567890_abc', 'AIzaSyDummyKey12345', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-123456-abcdef', 'my.jwt.token', 'MIIEowIBAAKCAQEA']) {
    assert.ok(!scrubbed.includes(leak), `secret leaked: ${leak}`);
  }
  assert.ok(scrubbed.includes('_[REDACTED]_'));

  // Recursive metadata key & value redaction
  const meta = redactValue({
    'key_sk-secret123456': 'val gho_secret123456',
    nested: ['_Bearer tok12345_', { deep: '<private>hidden</private>visible' }],
  });
  assert.equal(JSON.stringify(meta).includes('secret123456'), false);
  assert.equal(JSON.stringify(meta).includes('tok12345'), false);
  assert.equal(JSON.stringify(meta).includes('hidden'), false);
  assert.equal(meta.nested[1].deep, 'visible');

  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.jsonBody?.text === 'trigger-refuse-success') {
        res.end(JSON.stringify({ success: false, error: 'quota' }));
        return;
      }
      if (req.jsonBody?.text === 'trigger-refuse-saved') {
        res.end(JSON.stringify({ saved: false, message: 'duplicate' }));
        return;
      }
      res.end(JSON.stringify({ success: true, saved: true, id: 77 }));
    },
    async ({ baseUrl, requests }) => {
      // allowSave defaults to false
      const disabledClient = new ClaudeMemClient({ workerUrl: baseUrl, project: 'proj-save' });
      const rDisabled = await disabledClient.saveMemory({ text: 'hello' });
      assert.equal(rDisabled.saved, false);
      assert.equal(rDisabled.skipped, true);
      assert.equal(requests.length, 0);

      // Empty after redaction skips POST /api/memory/save with zero network calls
      const client = new ClaudeMemClient({ workerUrl: baseUrl, project: 'proj-save', allowSave: true });
      const rEmpty = await client.saveMemory({ text: '  <private>only secret</private>  ' });
      assert.equal(rEmpty.saved, false);
      assert.equal(rEmpty.skipped, true);
      assert.equal(rEmpty.reason, 'empty_after_redaction');
      assert.equal(requests.length, 0);

      // Valid save redacts text, title, and metadata before sending
      const rOk = await client.saveMemory({
        title: 'Auth note sk-secret123456',
        text: 'Use cookie <private>cookie=abc</private> _ghp_secret123456_',
        metadata: { 'Bearer tok12345': 'AIzaSyFakeKey12345' },
      });
      assert.equal(rOk.ok, true);
      assert.equal(rOk.saved, true);
      assert.equal(requests.length, 1);
      const sent = JSON.stringify(requests[0].jsonBody);
      assert.ok(!sent.includes('secret123456'));
      assert.ok(!sent.includes('cookie=abc'));
      assert.ok(!sent.includes('tok12345'));
      assert.ok(!sent.includes('AIzaSyFakeKey12345'));

      // Inspects 2xx body for success: false / saved: false refusals
      const rRefuse1 = await client.saveMemory({ text: 'trigger-refuse-success' });
      assert.equal(rRefuse1.ok, false);
      assert.equal(rRefuse1.saved, false);

      const rRefuse2 = await client.saveMemory({ text: 'trigger-refuse-saved' });
      assert.equal(rRefuse2.ok, false);
      assert.equal(rRefuse2.saved, false);
    }
  );
});

test('transport safety: refuses 3xx redirects, enforces byte cap, handles truncated/503/offline gracefully', async () => {
  await withMockServer(
    (req, res, rawReq) => {
      if (req.path === '/redirect/api/health') {
        res.writeHead(302, { Location: 'http://example.com/pwn' });
        res.end();
        return;
      }
      if (req.path === '/big/api/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ observations: [{ id: 1, text: 'x'.repeat(5000) }] }));
        return;
      }
      if (req.path === '/trunc/api/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"observations":[');
        rawReq.socket.destroy();
        return;
      }
      if (req.path === '/err503/api/search') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not json');
    },
    async ({ baseUrl }) => {
      const redirClient = new ClaudeMemClient({ workerUrl: `${baseUrl}/redirect`, project: 'p1' });
      const rRedir = await redirClient.health();
      assert.equal(rRedir.ok, false);
      assert.equal(rRedir.status, 302);

      const bigClient = new ClaudeMemClient({ workerUrl: `${baseUrl}/big`, project: 'p1', maxResponseBytes: 1024 });
      const rBig = await bigClient.search({ query: 'x' });
      assert.equal(rBig.ok, false);
      assert.deepEqual(rBig.observations, []);

      const truncClient = new ClaudeMemClient({ workerUrl: `${baseUrl}/trunc`, project: 'p1' });
      const rTrunc = await truncClient.search({ query: 'x' });
      assert.equal(rTrunc.ok, false);
      assert.deepEqual(rTrunc.observations, []);

      const errClient = new ClaudeMemClient({ workerUrl: `${baseUrl}/err503`, project: 'p1' });
      const r503 = await errClient.search({ query: 'x' });
      assert.equal(r503.ok, false);
      assert.equal(r503.status, 503);
      assert.deepEqual(r503.observations, []);

      const badJsonClient = new ClaudeMemClient({ workerUrl: `${baseUrl}/badjson`, project: 'p1' });
      const rJson = await badJsonClient.search({ query: 'x' });
      assert.equal(rJson.ok, false);
      assert.deepEqual(rJson.observations, []);
    }
  );

  // Offline worker (port closed immediately) degrades gracefully without throwing
  const closedSrv = http.createServer();
  await new Promise((resolve) => closedSrv.listen(0, '127.0.0.1', resolve));
  const deadPort = closedSrv.address().port;
  await new Promise((resolve) => closedSrv.close(resolve));

  const offlineClient = new ClaudeMemClient({ workerUrl: `http://127.0.0.1:${deadPort}`, project: 'p1' });
  const h = await offlineClient.health();
  assert.equal(h.ok, false);
  assert.equal(h.online, false);
  assert.equal(h.offline, true);
  const s = await offlineClient.search({ query: 'feishu' });
  assert.equal(s.ok, false);
  assert.equal(s.offline, true);
  assert.deepEqual(s.observations, []);
});

test('learnings.js opt-in hook: disabled by default (zero calls, zero diff), opt-in recalls and saves safely', async () => {
  const baselineGet = getLearnings('feishu.cn');
  const baselineSave = saveLearnings('optin.example', '## Tip\nUse network tool first.');

  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.path === '/api/search') {
        res.end(JSON.stringify({ observations: [{ id: 55, project: 'huashu-proj', title: 'Prior feishu fix' }] }));
        return;
      }
      if (req.path === '/api/observations/batch') {
        assert.equal(req.jsonBody.countAccess, false);
        res.end(JSON.stringify({ observations: [{ id: 55, project: 'huashu-proj', title: 'Prior feishu fix', text: 'Use /api/v2 endpoint' }] }));
        return;
      }
      if (req.path === '/api/memory/save') {
        res.end(JSON.stringify({ success: true, saved: true }));
        return;
      }
      res.end('{}');
    },
    async ({ baseUrl, requests }) => {
      // Disabled by default: zero requests and identical output
      const offGet = await getLearningsWithMemory('feishu.cn', { workerUrl: baseUrl, project: 'huashu-proj' });
      assert.equal(offGet, baselineGet);
      const offSave = await saveLearningsWithMemory('optin.example', '## Tip\nUse network tool first.', {
        workerUrl: baseUrl,
        project: 'huashu-proj',
      });
      assert.equal(offSave, baselineSave);
      assert.equal(requests.length, 0);

      // Opted in read: enriches with cross-session memory
      const onGet = await getLearningsWithMemory('feishu.cn', {
        claudeMem: { enabled: true, workerUrl: baseUrl, project: 'huashu-proj' },
      });
      assert.ok(onGet.startsWith(baselineGet));
      assert.match(onGet, /跨会话记忆（Claude-Mem · feishu\.cn）/);
      assert.match(onGet, /Use \/api\/v2 endpoint/);
      assert.equal(requests.length, 2);

      // Opted in save: requires allowSave: true and redacts secrets before sending
      const onSave = await saveLearningsWithMemory(
        'optin.example',
        '## Tip\nAvoid _sk-secretkey999_ and <private>secret</private> when calling API.',
        { claudeMem: { enabled: true, allowSave: true, workerUrl: baseUrl, project: 'huashu-proj' } }
      );
      assert.match(onSave, /\[Claude-Mem\]/);
      assert.equal(requests.length, 3);
      assert.equal(requests[2].path, '/api/memory/save');
      assert.ok(!requests[2].rawBody.includes('sk-secretkey999'));
      assert.ok(!requests[2].rawBody.includes('secret'));
    }
  );
});
