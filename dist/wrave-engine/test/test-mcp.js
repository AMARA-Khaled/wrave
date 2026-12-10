/**
 * Automated Verification Suite for Wrave MCP & CDP Automation Engine (TypeScript)
 */
import assert from 'node:assert';
import http from 'node:http';
import { WraveMcpServer } from '../mcp-server.js';
import { normalizeUrl } from '../cdp-engine.js';
import { formatSnapshot, formatFind } from '../tool-definitions.js';
import { extractParams, substitute } from '../flows.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
async function runTestSuite() {
    console.log('🧪 Starting Wrave MCP Automated Test Suite...\n');
    const testPort = 8299;
    const testToken = 'wrave-test-token-xyz789';
    const server = new WraveMcpServer({
        port: testPort,
        host: '127.0.0.1',
        authToken: testToken,
        requireAuth: true,
        flowsFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrave-test-flows-')), 'flows.json'),
        cdpOptions: {
            host: '127.0.0.1',
            port: 9222,
            securityMode: 'ask_validation',
        },
    });
    const info = await server.start();
    console.log(`[PASS] Server started on port ${info.port}`);
    try {
        // 1. Test /health endpoint
        const health = (await fetch(`http://127.0.0.1:${testPort}/health`, {
            headers: { Authorization: `Bearer ${testToken}` },
        }).then((r) => r.json()));
        assert.strictEqual(health.status, 'running');
        assert.strictEqual(health.securityMode, 'ask_validation');
        console.log('[PASS] /health endpoint verified');
        // 2. Test 401 Unauthorized on missing/bad token
        const unauthRes = await fetch(`http://127.0.0.1:${testPort}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.strictEqual(unauthRes.status, 401, 'Expected 401 on unauthenticated request');
        console.log('[PASS] Bearer token security enforcement verified (401 on unauthorized)');
        // 3. Test MCP initialize handshake
        const initRes = (await fetch(`http://127.0.0.1:${testPort}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${testToken}`,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 10,
                method: 'initialize',
                params: {
                    protocolVersion: '2024-11-05',
                    capabilities: {},
                    clientInfo: { name: 'antigravity-test', version: '1.0' },
                },
            }),
        }).then((r) => r.json()));
        assert.strictEqual(initRes.result.serverInfo.name, 'wrave-mcp-server');
        assert.strictEqual(initRes.result.protocolVersion, '2024-11-05');
        console.log('[PASS] MCP initialize protocol handshake verified');
        // 4. Test tools/list
        const toolsRes = (await fetch(`http://127.0.0.1:${testPort}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${testToken}`,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
        }).then((r) => r.json()));
        assert(Array.isArray(toolsRes.result.tools));
        assert(toolsRes.result.tools.length >= 10, 'Expected at least 10 tools');
        const toolNames = new Set(toolsRes.result.tools.map((t) => t.name));
        assert(toolNames.has('wrave_list_tabs'));
        assert(toolNames.has('wrave_open_tab'));
        assert(toolNames.has('wrave_close_tab'));
        assert(toolNames.has('wrave_focus_tab'));
        assert(toolNames.has('wrave_reload_tab'));
        assert(toolNames.has('wrave_get_tab_state'));
        assert(toolNames.has('wrave_click'));
        assert(toolNames.has('wrave_type_text'));
        assert(toolNames.has('wrave_take_screenshot'));
        assert(toolNames.has('wrave_get_dom_tree'));
        assert(toolNames.has('wrave_get_accessibility_tree'));
        assert(toolNames.has('wrave_execute_script'));
        assert(toolNames.has('wrave_get_cookies'));
        assert(toolNames.has('wrave_get_snapshot'), 'Missing wrave_get_snapshot');
        assert(toolNames.has('wrave_click_and_read'), 'Missing wrave_click_and_read');
        assert(toolNames.has('wrave_type_and_submit'), 'Missing wrave_type_and_submit');
        for (const t of ['wrave_navigate', 'wrave_get_text', 'wrave_wait_for', 'wrave_fill_form', 'wrave_select_option', 'wrave_hover', 'wrave_batch']) {
            assert(toolNames.has(t), `Missing ${t}`);
        }
        for (const t of toolsRes.result.tools) {
            if (!['wrave_close_tab', 'wrave_focus_tab'].includes(t.name)) {
                assert(!(t.inputSchema.required || []).includes('tab_id'), `${t.name} should not require tab_id`);
            }
        }
        assert(typeof initRes.result.instructions === 'string' && initRes.result.instructions.includes('wrave_batch'), 'Expected server instructions');
        console.log(`[PASS] tools/list returned ${toolsRes.result.tools.length} browser automation primitives (tab_id optional, batch/navigate/form tools present)`);
        // 4b. Batch validation and error reporting (no browser needed)
        const batchRes = (await fetch(`http://127.0.0.1:${testPort}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'wrave_batch', arguments: { steps: [{ tool: 'wrave_batch' }, { tool: 'wrave_list_tabs' }] } } }),
        }).then((r) => r.json()));
        assert.strictEqual(batchRes.result.isError, true);
        assert(batchRes.result.content[0].text.includes('wrave_batch cannot run inside a batch'), batchRes.result.content[0].text);
        assert(batchRes.result.content[0].text.includes('1 remaining step(s) skipped'));
        console.log('[PASS] wrave_batch stops on first error and reports skipped steps');
        // 4c. Pure helpers
        assert.strictEqual(normalizeUrl('example.com'), 'https://example.com');
        assert.strictEqual(normalizeUrl('localhost:3000/x'), 'http://localhost:3000/x');
        assert.strictEqual(normalizeUrl('http://a.b'), 'http://a.b');
        assert.strictEqual(normalizeUrl('about:blank'), 'about:blank');
        assert.strictEqual(normalizeUrl('example.com:8080/p'), 'https://example.com:8080/p');
        const snapText = formatSnapshot({
            title: 'T', url: 'https://x', total: 3, truncated: true,
            elements: [
                { ref: '@1', tag: 'input', type: 'email', placeholder: 'Email', value: 'a@b.c' },
                { ref: '@2', tag: 'a', text: 'Next', href: '/next' },
            ],
        });
        assert(snapText.includes('@1 input[email] placeholder="Email" value="a@b.c"'), snapText);
        assert(snapText.includes('@2 link "Next" -> /next'), snapText);
        assert(snapText.includes('2 of 3 elements shown'), snapText);
        console.log('[PASS] normalizeUrl and compact snapshot formatting verified');
        const findText = formatFind({
            query: 'project updates', title: 'Inbox', total: 2,
            matches: [{ ref: '@81', tag: 'div', role: 'button', text: 'Project Updates · 2h', matched: 'Project Updates' }],
        });
        assert(findText.includes('Find "project updates" on Inbox: 2 matches'), findText);
        assert(findText.includes('@81 button "Project Updates · 2h" matched="Project Updates"'), findText);
        assert(findText.includes('(1 more;'), findText);
        console.log('[PASS] wrave_find result formatting verified');
        // 4d. Saved flows: placeholders, typed substitution, save/run/list/delete via MCP
        assert.deepStrictEqual(extractParams([{ args: { text: '{{message}} to {{ who }}', on: '{{flag}}' } }]), ['message', 'who', 'flag']);
        assert.deepStrictEqual(substitute({ a: '{{flag}}', b: 'hi {{name}}!' }, { flag: true, name: 'Bo' }), { a: true, b: 'hi Bo!' });
        const call = async (name, args) => (await server.handleRpcMessage({
            jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name, arguments: args },
        })).result;
        const saved = await call('wrave_save_flow', {
            name: 'Send DM',
            description: 'Send a DM',
            steps: [
                { tool: 'navigate', args: { url: 'instagram.com/direct/inbox', tab_id: '123' } },
                { tool: 'find', args: { query: '{{chat}}' } },
                { tool: 'type_and_submit', args: { selector: 'text:Message', text: '{{message}}' }, optional: true },
            ],
        });
        assert.strictEqual(saved.isError, false, saved.content[0].text);
        const stored = server.flows.get('send dm');
        assert.deepStrictEqual(stored.params, ['chat', 'message']);
        assert.strictEqual(stored.steps[0].args.tab_id, undefined, 'tab_id must be stripped from saved flows');
        assert.strictEqual(stored.steps[2].optional, true);
        const listed = await call('wrave_list_flows', {});
        assert(listed.content[0].text.includes('Send DM (params: chat, message)'), listed.content[0].text);
        const toolsAfter = server.getToolsDefinition().find((t) => t.name === 'wrave_run_flow');
        assert(toolsAfter.description.includes('"Send DM" (chat, message)'), toolsAfter.description);
        const missing = await call('wrave_run_flow', { name: 'send dm', params: { chat: 'x' } });
        assert.strictEqual(missing.isError, true);
        assert(missing.content[0].text.includes('needs params: message'), missing.content[0].text);
        const unknown = await call('wrave_run_flow', { name: 'nope' });
        assert(unknown.content[0].text.includes('Saved flows: Send DM'), unknown.content[0].text);
        // save_as refuses to save a failing batch
        const failedSave = await call('wrave_batch', { steps: [{ tool: 'wrave_batch' }], save_as: 'broken' });
        assert(failedSave.content[0].text.includes('Not saved as flow "broken"'), failedSave.content[0].text);
        assert.strictEqual(server.flows.get('broken'), undefined);
        const del = await call('wrave_delete_flow', { name: 'Send DM' });
        assert(del.content[0].text.includes('deleted'));
        console.log('[PASS] saved flows: params, typed substitution, tab_id stripping, save/list/run/delete, save_as guard');
        // 5. Test SSE stream handshake and bidirectional message routing
        const controller = new AbortController();
        const sseResponse = await fetch(`http://127.0.0.1:${testPort}/mcp/sse?token=${testToken}`, {
            signal: controller.signal,
        });
        assert.strictEqual(sseResponse.status, 200);
        assert.strictEqual(sseResponse.headers.get('content-type'), 'text/event-stream');
        assert(sseResponse.headers.get('mcp-session-id'), 'Expected Mcp-Session-Id header in SSE response');
        const reader = sseResponse.body.getReader();
        const { value: chunkVal } = await reader.read();
        const chunkStr = new TextDecoder().decode(chunkVal);
        assert(chunkStr.includes('event: endpoint'), 'Expected endpoint event in SSE');
        assert(chunkStr.includes('http://'), 'Expected absolute http:// URL in endpoint event');
        assert(chunkStr.includes('sessionId='), 'Expected sessionId in endpoint event');
        console.log('[PASS] MCP Server-Sent Events (SSE) stream handshake verified with absolute URL & Mcp-Session-Id header');
        // Extract sessionId
        const sessionMatch = chunkStr.match(/sessionId=([a-f0-9]+)/);
        assert(sessionMatch && sessionMatch[1], 'Could not extract sessionId');
        const sessionId = sessionMatch[1];
        // Send JSON-RPC message over POST
        const postRes = await fetch(`http://127.0.0.1:${testPort}/mcp/message?sessionId=${sessionId}&token=${testToken}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' }),
        });
        assert(postRes.status === 200 || postRes.status === 202, `Expected status 200 or 202, got ${postRes.status}`);
        assert(postRes.headers.get('mcp-session-id'), 'Expected Mcp-Session-Id header in POST response');
        // Read response from SSE stream
        const { value: respChunk } = await reader.read();
        const respStr = new TextDecoder().decode(respChunk);
        assert(respStr.includes('event: message'), 'Expected message event in SSE');
        assert(respStr.includes('"id":42') || respStr.includes('"id": 42'), 'Expected RPC response id 42 on SSE stream');
        console.log('[PASS] MCP bidirectional SSE request/response cycle verified');
        controller.abort(); // Close stream
        // 6. Test Cross-Origin Protection (CORS block on external web origins)
        const evilCorsRes = await fetch(`http://127.0.0.1:${testPort}/health`, {
            headers: {
                Authorization: `Bearer ${testToken}`,
                Origin: 'https://malicious-site.com',
            },
        });
        assert.strictEqual(evilCorsRes.status, 403, 'Expected 403 Forbidden when external web origin tries to access MCP server');
        console.log('[PASS] Cross-Origin Protection verified (403 on external web origins)');
        // 7. Test Extension / Local Origin allowance
        const extCorsRes = await fetch(`http://127.0.0.1:${testPort}/health`, {
            headers: {
                Authorization: `Bearer ${testToken}`,
                Origin: 'chrome-extension://nclefkjmjjpdanmpmhdghbnhlihffnno',
            },
        });
        assert.strictEqual(extCorsRes.status, 200, 'Expected 200 OK for chrome-extension origin');
        console.log('[PASS] Trusted extension origin allowance verified (200 for chrome-extension://)');
        // 8. Test DNS Rebinding Protection (raw Host header spoofing rejected with 403)
        const rawStatus = await new Promise((resolve, reject) => {
            const r = http.request({
                host: '127.0.0.1',
                port: testPort,
                path: '/health',
                headers: {
                    Authorization: `Bearer ${testToken}`,
                    Host: 'evil-attacker.com',
                },
            }, (res) => resolve(res.statusCode || 0));
            r.on('error', reject);
            r.end();
        });
        assert.strictEqual(rawStatus, 403, 'Expected 403 Forbidden on invalid Host header');
        console.log('[PASS] DNS Rebinding Protection verified (403 on invalid Host header)');
        console.log('\n🎉 ALL WRAVE MCP INTEGRATION & SECURITY TESTS PASSED SUCCESSFULLY!\n');
    }
    finally {
        server.stop();
        console.log('[PASS] Server cleanly shut down.');
    }
}
runTestSuite().catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
});
//# sourceMappingURL=test-mcp.js.map