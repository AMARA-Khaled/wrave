/**
 * Wrave Model Context Protocol (MCP) Server (TypeScript)
 * Exposes Wrave browser automation to AI harnesses (Claude Code, Antigravity, Codex, OpenCode).
 * Supports SSE, Stdio, and HTTP POST JSON-RPC 2.0 with Bearer token authentication.
 * Includes Extension WebSocket bridge for fallback automation when CDP is not enabled.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { WraveCdpEngine, normalizeUrl } from './cdp-engine.js';
import { ExtensionCdpTransport } from './transport.js';
import { FlowStore, substitute, extractParams } from './flows.js';
import { getToolsDefinition, formatSnapshot, formatFind, SERVER_INSTRUCTIONS } from './tool-definitions.js';
/** Compact (non-indented) serialization: indentation alone roughly doubles token cost. */
function compact(value) {
    if (typeof value === 'string')
        return value;
    if (value === undefined)
        return 'undefined';
    try {
        return JSON.stringify(value) ?? String(value);
    }
    catch {
        return String(value);
    }
}
const DEFAULT_EXTENSION_INFO = { version: 'unknown', cdp: false, allowJsExec: true, allowCookies: true, gatePasswords: true };
/** Lets batch/flow steps use short names: "click" -> "wrave_click". */
const toolName = (t) => (t && !t.startsWith('wrave_') ? `wrave_${t}` : t);
export class WraveMcpServer {
    port;
    host;
    authToken;
    requireAuth;
    /** Direct CDP over --remote-debugging-port. */
    cdpEngine;
    /** CDP tunnelled through the extension's chrome.debugger (no launch flag needed). */
    extEngine;
    flows;
    extTransport;
    sseSessions;
    server = null;
    wss = null;
    extensionSocket = null;
    extensionInfo = { ...DEFAULT_EXTENSION_INFO };
    pendingBridgeRequests;
    bridgeMessageId = 1;
    lastBridgeTabId = null;
    constructor(options = {}) {
        this.port = options.port || 8282;
        this.host = options.host || '127.0.0.1';
        this.authToken = options.authToken || crypto.randomBytes(16).toString('hex');
        this.requireAuth = options.requireAuth ?? false;
        this.cdpEngine = new WraveCdpEngine(options.cdpOptions || {});
        this.extTransport = new ExtensionCdpTransport({
            send: (method, params, timeoutMs) => this.sendBridgeCommand(method, params, timeoutMs),
            supportsCdp: () => this.isExtensionConnected() && this.extensionInfo.cdp,
        });
        this.extEngine = new WraveCdpEngine(options.cdpOptions || {}, this.extTransport);
        this.flows = new FlowStore(options.flowsFile);
        this.sseSessions = new Map();
        this.pendingBridgeRequests = new Map();
    }
    getToolsDefinition() {
        let flows = [];
        try {
            flows = this.flows.list();
        }
        catch { }
        return getToolsDefinition(flows);
    }
    isExtensionConnected() {
        return !!(this.extensionSocket && this.extensionSocket.readyState === WebSocket.OPEN);
    }
    async sendBridgeCommand(method, params = {}, timeoutMs = 15000) {
        if (!this.isExtensionConnected()) {
            throw new Error('Extension bridge is not connected.');
        }
        const id = this.bridgeMessageId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingBridgeRequests.delete(id);
                reject(new Error(`Bridge command "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pendingBridgeRequests.set(id, {
                resolve: (val) => { clearTimeout(timer); resolve(val); },
                reject: (err) => { clearTimeout(timer); reject(err); },
            });
            this.extensionSocket.send(JSON.stringify({ id, method, params }));
        });
    }
    /** Wires a freshly upgraded /extension WebSocket: replies, CDP events, settings updates. */
    attachExtensionSocket(ws) {
        if (this.extensionSocket && this.extensionSocket !== ws) {
            try {
                this.extensionSocket.close();
            }
            catch { }
        }
        this.extensionSocket = ws;
        this.extensionInfo = { ...DEFAULT_EXTENSION_INFO };
        this.extTransport.detachAll();
        ws.on('message', (data) => {
            let parsed;
            try {
                parsed = JSON.parse(data.toString());
            }
            catch {
                return;
            }
            if (parsed.id !== undefined && this.pendingBridgeRequests.has(parsed.id)) {
                const { resolve, reject } = this.pendingBridgeRequests.get(parsed.id);
                this.pendingBridgeRequests.delete(parsed.id);
                if (parsed.error)
                    reject(new Error(parsed.error));
                else
                    resolve(parsed.result);
                return;
            }
            switch (parsed.type) {
                case 'cdp_event':
                    this.extTransport.dispatchEvent(parsed.tabId, parsed.method, parsed.params);
                    break;
                case 'cdp_detach':
                    this.extTransport.dispatchDetach(parsed.tabId);
                    break;
                case 'register':
                case 'settings': {
                    const caps = Array.isArray(parsed.capabilities) ? parsed.capabilities : this.extensionInfo.cdp ? ['cdp'] : [];
                    const s = parsed.settings || {};
                    this.extensionInfo = {
                        version: parsed.version || this.extensionInfo.version,
                        cdp: caps.includes('cdp'),
                        allowJsExec: s.allowJsExec ?? this.extensionInfo.allowJsExec,
                        allowCookies: s.allowCookies ?? this.extensionInfo.allowCookies,
                        gatePasswords: s.gatePasswords ?? this.extensionInfo.gatePasswords,
                    };
                    this.extEngine.gatePasswords = this.extensionInfo.gatePasswords;
                    if (!this.extensionInfo.cdp)
                        this.extTransport.detachAll();
                    break;
                }
            }
        });
        ws.on('close', () => {
            if (this.extensionSocket === ws) {
                this.extensionSocket = null;
                this.extTransport.detachAll();
            }
        });
    }
    /**
     * Resolve the tab a tool call targets. An explicit tab_id becomes the new default;
     * otherwise the last used tab is reused, falling back to the active / most recent page tab.
     */
    async resolveTab(e, args) {
        if (args.tab_id !== undefined && args.tab_id !== null && args.tab_id !== '') {
            e.defaultTabId = String(args.tab_id);
            return e.defaultTabId;
        }
        if (e.defaultTabId && e.hasLiveSession(e.defaultTabId))
            return e.defaultTabId;
        const tabs = await e.listTabs();
        if (e.defaultTabId && tabs.some((t) => String(t.id) === e.defaultTabId))
            return e.defaultTabId;
        const page = tabs.find((t) => /^https?:|^file:/.test(t.url)) || tabs[0];
        if (!page)
            throw new Error('No open tabs. Use wrave_open_tab first.');
        e.defaultTabId = String(page.id);
        return e.defaultTabId;
    }
    /** CDP port first (fastest, no infobar), then the extension's debugger tunnel. */
    async pickEngine() {
        if (await this.cdpEngine.isCdpAvailable())
            return this.cdpEngine;
        if (await this.extEngine.isCdpAvailable())
            return this.extEngine;
        return null;
    }
    async handleMcpToolCall(name, args = {}, _callerName = 'AI Harness') {
        name = toolName(name);
        switch (name) {
            case 'wrave_batch': return this.runBatch(args);
            case 'wrave_run_flow': return this.runFlow(args);
            case 'wrave_save_flow': {
                const flow = this.flows.save(args.name, args.steps, args.description);
                return { status: 'saved', name: flow.name, params: flow.params, steps: flow.steps.length, file: this.flows.file };
            }
            case 'wrave_list_flows': {
                const flows = this.flows.list();
                if (flows.length === 0)
                    return 'No saved flows yet. Run a wrave_batch with save_as, or call wrave_save_flow.';
                return flows.map((f) => `${f.name}${f.params.length ? ` (params: ${f.params.join(', ')})` : ''}: ${f.description || `${f.steps.length} steps`}${f.lastRunMs ? ` [last run ${f.lastRunMs}ms, ${f.runs} runs]` : ''}`).join('\n');
            }
            case 'wrave_get_flow': {
                const flow = this.flows.get(args.name);
                if (!flow)
                    throw new Error(`No flow named "${args.name}".`);
                return flow;
            }
            case 'wrave_delete_flow':
                return { status: this.flows.delete(args.name) ? 'deleted' : 'not_found', name: args.name };
        }
        const engine = await this.pickEngine();
        if (engine) {
            try {
                return await this.callEngineTool(engine, name, args);
            }
            catch (err) {
                if (/fetch failed|ECONNREFUSED|socket hang up/i.test(err.message || ''))
                    engine.invalidateAvailability();
                throw err;
            }
        }
        if (this.isExtensionConnected()) {
            return this.callBridgeTool(name, args);
        }
        throw new Error('Brave is not connected. Open Brave with the Wrave extension loaded (enable "Fast mode" in its options for full tool access), or start Brave with --remote-debugging-port=9222.');
    }
    snapshotOpts(args) {
        return {
            maxElements: args.max_elements,
            viewportOnly: args.viewport_only,
            dismissDialogs: args.dismiss_popups,
            filter: args.filter,
        };
    }
    /** Appends a formatted snapshot to an action result when requested. */
    async withSnapshot(e, tabId, result, args, defaultOn) {
        const want = args.snapshot ?? defaultOn;
        if (!want)
            return result;
        const snap = await e.getSnapshot(tabId, this.snapshotOpts(args));
        return `${compact(result)}\n${formatSnapshot(snap)}`;
    }
    async callEngineTool(e, name, args) {
        const target = () => (args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : args.selector);
        // Respect the extension's own security toggles when driving the browser through it.
        if (e.transport.kind === 'extension') {
            if (name === 'wrave_execute_script' && !this.extensionInfo.allowJsExec) {
                throw new Error('JavaScript execution is disabled in Wrave extension security settings.');
            }
            if (name === 'wrave_get_cookies' && !this.extensionInfo.allowCookies) {
                throw new Error('Cookie access is disabled in Wrave extension security settings.');
            }
        }
        switch (name) {
            case 'wrave_list_tabs': {
                const tabs = await e.listTabs();
                return tabs.map((t) => ({ ...t, ...(String(t.id) === e.defaultTabId ? { default: true } : {}) }));
            }
            case 'wrave_open_tab': {
                if (!args.url)
                    throw new Error('url is required');
                const tab = await e.openTab(args.url, args.activate !== false);
                e.defaultTabId = tab.id;
                return this.withSnapshot(e, tab.id, { tab_id: tab.id, status: 'opened' }, args, true);
            }
            case 'wrave_close_tab': {
                const res = await e.closeTab(String(args.tab_id));
                if (e.defaultTabId === String(args.tab_id))
                    e.defaultTabId = null;
                return res;
            }
            case 'wrave_focus_tab':
                e.defaultTabId = String(args.tab_id);
                return await e.focusTab(e.defaultTabId);
        }
        const tabId = await this.resolveTab(e, args);
        switch (name) {
            case 'wrave_navigate': {
                let res;
                if (args.action === 'back')
                    res = await e.goHistory(tabId, -1, args.timeout_ms);
                else if (args.action === 'forward')
                    res = await e.goHistory(tabId, 1, args.timeout_ms);
                else if (args.action === 'reload')
                    res = await e.reloadTab(tabId);
                else if (args.url)
                    res = await e.navigate(tabId, args.url, args.timeout_ms || 15000);
                else
                    throw new Error('Provide url or action (back | forward | reload).');
                return this.withSnapshot(e, tabId, res, args, true);
            }
            case 'wrave_reload_tab':
                return await e.reloadTab(tabId, args.ignore_cache);
            case 'wrave_get_tab_state':
                return await e.getTabState(tabId);
            case 'wrave_get_snapshot':
                return formatSnapshot(await e.getSnapshot(tabId, this.snapshotOpts(args)), !!args.include_boxes);
            case 'wrave_find': {
                if (args.wait_ms) {
                    try {
                        await e.waitFor(tabId, { text: args.query, timeoutMs: Number(args.wait_ms) });
                    }
                    catch { }
                }
                return formatFind(await e.find(tabId, args.query, args.limit), !!args.include_boxes);
            }
            case 'wrave_get_text': {
                const r = await e.getText(tabId, args.selector, args.max_chars);
                return `Page: ${r.title}\nURL: ${r.url}\n\n${r.text}${r.truncated ? `\n\n[truncated at ${args.max_chars || 8000} chars; pass a larger max_chars or a selector]` : ''}`;
            }
            case 'wrave_get_dom_tree':
                return await e.getDomTree(tabId, args.max_depth || 4);
            case 'wrave_get_accessibility_tree':
                return await e.getAccessibilityTree(tabId, args.max_nodes || 400);
            case 'wrave_take_screenshot': {
                const format = args.format === 'png' ? 'png' : 'jpeg';
                const shot = await e.takeScreenshot(tabId, format, args.quality || 70, !!args.full_page);
                return { _isImage: true, mimeType: `image/${shot.format}`, data: shot.dataBase64 };
            }
            case 'wrave_click': {
                const res = await e.click(tabId, target());
                res.wait = await e.waitForIdle(tabId);
                return this.withSnapshot(e, tabId, res, args, false);
            }
            case 'wrave_click_and_read':
                return formatSnapshot(await e.clickAndRead(tabId, target(), this.snapshotOpts(args)));
            case 'wrave_double_click':
                return await e.doubleClick(tabId, target());
            case 'wrave_hover':
                return await e.hover(tabId, target());
            case 'wrave_type_text':
                return await e.typeText(tabId, args.selector, String(args.text ?? ''), !!args.clear_first);
            case 'wrave_type_and_submit': {
                const res = await e.typeAndSubmit(tabId, args.selector, String(args.text ?? ''), args.clear_first !== false, args.submit_key || 'Enter');
                return this.withSnapshot(e, tabId, res, args, false);
            }
            case 'wrave_press_key': {
                const n = Math.min(Math.max(1, Number(args.repeat) || 1), 100);
                for (let i = 0; i < n; i++)
                    await e.pressKey(tabId, args.key);
                return { key: args.key, times: n, status: 'pressed' };
            }
            case 'wrave_select_option':
                return await e.selectOption(tabId, args.selector, args.value);
            case 'wrave_fill_form': {
                const res = await e.fillForm(tabId, args.fields, args.submit);
                return this.withSnapshot(e, tabId, res, args, false);
            }
            case 'wrave_scroll_page':
                return await e.scrollPage(tabId, { deltaX: args.delta_x, deltaY: args.delta_y, selector: args.selector, to: args.to });
            case 'wrave_wait_for':
                return await e.waitFor(tabId, { selector: args.selector, text: args.text, gone: !!args.gone, timeoutMs: args.timeout_ms });
            case 'wrave_execute_script':
                return await e.executeScript(tabId, args.script);
            case 'wrave_get_cookies':
                return await e.getCookies(tabId);
            case 'wrave_print_to_pdf': {
                const pdf = await e.printToPdf(tabId);
                const outPath = args.path || path.join(os.tmpdir(), `wrave-${tabId.slice(0, 8)}-${Date.now()}.pdf`);
                await fs.promises.writeFile(outPath, Buffer.from(pdf.dataBase64, 'base64'));
                return { status: 'saved', path: outPath, bytes: Buffer.byteLength(pdf.dataBase64, 'base64') };
            }
            case 'wrave_get_console_logs':
                return await e.getConsoleLogs(tabId, !!args.clear);
            default:
                throw new Error(`Unknown tool "${name}".`);
        }
    }
    /** Legacy extension path (old extension, or "Fast mode" turned off): content-script based, limited tool set. */
    async callBridgeTool(name, args) {
        if (args.tab_id !== undefined && args.tab_id !== null && args.tab_id !== '')
            this.lastBridgeTabId = args.tab_id;
        const tabId = args.tab_id ?? this.lastBridgeTabId ?? undefined;
        const target = { selector: args.selector || '', x: args.x, y: args.y };
        switch (name) {
            case 'wrave_list_tabs':
                return await this.sendBridgeCommand('tabs_list');
            case 'wrave_open_tab': {
                const res = await this.sendBridgeCommand('tab_create', { url: normalizeUrl(args.url), active: args.activate !== false });
                if (res && res.tabId !== undefined)
                    this.lastBridgeTabId = res.tabId;
                return `${compact({ tab_id: res.tabId, status: 'opened' })}\n${formatSnapshot(res)}`;
            }
            case 'wrave_navigate': {
                if (!args.url)
                    throw new Error('Back/forward needs Fast mode: enable it in the Wrave extension options.');
                const res = await this.sendBridgeCommand('page_navigate', { tabId, url: normalizeUrl(args.url) }, 20000);
                return res && res.elements ? formatSnapshot(res) : res;
            }
            case 'wrave_close_tab':
                if (this.lastBridgeTabId === args.tab_id)
                    this.lastBridgeTabId = null;
                return await this.sendBridgeCommand('tab_close', { tabId: args.tab_id });
            case 'wrave_focus_tab':
                return await this.sendBridgeCommand('tab_activate', { tabId: args.tab_id });
            case 'wrave_reload_tab':
                return await this.sendBridgeCommand('tab_reload', { tabId, ignore_cache: args.ignore_cache });
            case 'wrave_get_tab_state':
                return await this.sendBridgeCommand('tab_get_state', { tabId });
            case 'wrave_take_screenshot': {
                const format = args.format === 'png' ? 'png' : 'jpeg';
                const shot = await this.sendBridgeCommand('page_screenshot', { tabId, format });
                const dataBase64 = shot.dataUrl ? shot.dataUrl.replace(/^data:image\/\w+;base64,/, '') : (shot.dataBase64 || '');
                return { _isImage: true, mimeType: `image/${format}`, data: dataBase64 };
            }
            case 'wrave_get_dom_tree':
                return await this.sendBridgeCommand('page_get_dom', { tabId, html: !!args.html });
            case 'wrave_get_text': {
                const res = await this.sendBridgeCommand('page_get_dom', { tabId, html: false });
                const max = args.max_chars || 8000;
                const text = String(res?.content || '').replace(/\n\s*\n+/g, '\n').trim();
                return text.length > max ? `${text.slice(0, max)}\n\n[truncated at ${max} chars]` : text;
            }
            case 'wrave_get_snapshot':
                return formatSnapshot(await this.sendBridgeCommand('page_get_snapshot', { tabId }), !!args.include_boxes);
            case 'wrave_click':
                return await this.sendBridgeCommand('page_click', { tabId, ...target });
            case 'wrave_click_and_read':
                return formatSnapshot(await this.sendBridgeCommand('page_click_and_read', { tabId, ...target }));
            case 'wrave_type_text':
                return await this.sendBridgeCommand('page_type_text', { tabId, selector: args.selector || '', text: args.text || '', clear_first: !!args.clear_first });
            case 'wrave_type_and_submit':
                return await this.sendBridgeCommand('page_type_and_submit', { tabId, selector: args.selector || '', text: args.text || '', clear_first: args.clear_first !== false, submit_key: args.submit_key || 'Enter' });
            case 'wrave_press_key':
                return await this.sendBridgeCommand('page_press_key', { tabId, key: args.key });
            case 'wrave_scroll_page':
                return await this.sendBridgeCommand('page_scroll', { tabId, selector: args.selector, deltaX: args.delta_x || 0, deltaY: args.delta_y ?? 600 });
            case 'wrave_execute_script':
                return await this.sendBridgeCommand('page_execute_js', { tabId, script: args.script });
            case 'wrave_get_cookies':
                return await this.sendBridgeCommand('page_get_cookies', { tabId });
            default:
                throw new Error(`Tool "${name}" needs Fast mode: enable it in the Wrave extension options (or launch Brave with --remote-debugging-port=9222).`);
        }
    }
    /** Runs several tool calls sequentially inside one MCP round trip. */
    async runBatch(args, label = 'batch') {
        const template = args.steps;
        if (!Array.isArray(template) || template.length === 0)
            throw new Error('steps must be a non-empty array of {tool, args}.');
        if (template.length > 50)
            throw new Error('A batch can contain at most 50 steps.');
        // {{placeholders}} are filled from params for this run; the unfilled template is what save_as stores.
        const used = extractParams(template);
        const params = args.params || {};
        const missing = used.filter((p) => params[p] === undefined);
        if (missing.length) {
            throw new Error(`Steps use {{${missing.join('}}, {{')}}} but params does not provide ${missing.length === 1 ? 'it' : 'them'}. Pass params: {${missing.map((m) => `"${m}": ...`).join(', ')}}.`);
        }
        const steps = used.length ? substitute(template, params) : template;
        const lines = [];
        let failed = false;
        const started = Date.now();
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i] || {};
            const tool = toolName(String(step.tool || step.name || ''));
            const stepArgs = { ...(step.args || step.arguments || {}) };
            if (stepArgs.tab_id === undefined && args.tab_id !== undefined)
                stepArgs.tab_id = args.tab_id;
            const t0 = Date.now();
            try {
                if (['wrave_batch', 'wrave_run_flow', 'wrave_save_flow'].includes(tool))
                    throw new Error(`${tool} cannot run inside a batch.`);
                // expect: a wait_for condition that proves the step worked. If it does not show up, retry the step
                // (e.g. a click that landed before a single-page app finished hydrating).
                const expect = step.expect && typeof step.expect === 'object' ? step.expect : null;
                const attempts = expect ? Math.min(Math.max(1, Number(step.retries ?? 2) + 1), 6) : 1;
                let res;
                let note = '';
                for (let attempt = 1; attempt <= attempts; attempt++) {
                    res = await this.handleMcpToolCall(tool, stepArgs);
                    if (!expect)
                        break;
                    try {
                        await this.handleMcpToolCall('wrave_wait_for', {
                            timeout_ms: 4000,
                            ...expect,
                            ...(stepArgs.tab_id !== undefined ? { tab_id: stepArgs.tab_id } : {}),
                        });
                        if (attempt > 1)
                            note = ` (succeeded on attempt ${attempt})`;
                        break;
                    }
                    catch (err) {
                        if (attempt === attempts)
                            throw new Error(`expected condition not met after ${attempts} attempt(s): ${err.message}`);
                    }
                }
                const rendered = res && res._isImage ? '(image omitted inside batch; call wrave_take_screenshot directly)' : compact(res);
                lines.push(`[${i + 1}] ${tool} (${Date.now() - t0}ms)${note}: ${rendered}`);
            }
            catch (err) {
                if (step.optional) {
                    lines.push(`[${i + 1}] ${tool}: skipped (optional): ${err.message}`);
                    continue;
                }
                failed = true;
                lines.push(`[${i + 1}] ${tool}: ERROR ${err.message}`);
                if (args.stop_on_error !== false) {
                    if (i < steps.length - 1)
                        lines.push(`Stopped; ${steps.length - i - 1} remaining step(s) skipped.`);
                    break;
                }
            }
        }
        if (args.snapshot_after) {
            try {
                lines.push('--- final snapshot ---');
                lines.push(compact(await this.handleMcpToolCall('wrave_get_snapshot', args.tab_id !== undefined ? { tab_id: args.tab_id } : {})));
            }
            catch (err) {
                lines.push(`snapshot failed: ${err.message}`);
            }
        }
        const ms = Date.now() - started;
        if (args.save_as) {
            if (failed) {
                lines.push(`Not saved as flow "${args.save_as}" because a step failed.`);
            }
            else {
                try {
                    const flow = this.flows.save(args.save_as, template, args.description);
                    lines.push(`Saved as flow "${flow.name}"${flow.params.length ? ` (params: ${flow.params.join(', ')})` : ''}. Re-run with wrave_run_flow.`);
                }
                catch (err) {
                    lines.push(`Could not save flow: ${err.message}`);
                }
            }
        }
        lines.push(`(${label} ${failed ? 'finished with errors' : 'ok'} in ${ms}ms)`);
        return { _text: lines.join('\n'), _isError: failed, _ms: ms };
    }
    /** Runs a saved flow with {{param}} substitution. */
    async runFlow(args) {
        const flow = this.flows.get(args.name);
        if (!flow) {
            const names = this.flows.list().map((f) => f.name);
            throw new Error(`No flow named "${args.name}".${names.length ? ` Saved flows: ${names.join(', ')}` : ' No flows saved yet.'}`);
        }
        const params = args.params || {};
        const missing = flow.params.filter((p) => params[p] === undefined);
        if (missing.length)
            throw new Error(`Flow "${flow.name}" needs params: ${missing.join(', ')}`);
        const res = await this.runBatch({
            steps: flow.steps,
            params,
            tab_id: args.tab_id,
            snapshot_after: args.snapshot_after,
            stop_on_error: true,
        }, `flow "${flow.name}"`);
        if (!res._isError)
            this.flows.recordRun(flow.name, res._ms);
        return res;
    }
    async handleRpcMessage(msg, callerName = 'AI Harness') {
        const { id, method, params = {} } = msg;
        if (method === 'initialize') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: '2024-11-05',
                    capabilities: {
                        tools: { listChanged: false },
                    },
                    serverInfo: {
                        name: 'wrave-mcp-server',
                        version: '1.4.0',
                    },
                    instructions: SERVER_INSTRUCTIONS,
                },
            };
        }
        if (method === 'notifications/initialized') {
            return null;
        }
        if (method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }
        if (method === 'tools/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    tools: this.getToolsDefinition(),
                },
            };
        }
        if (method === 'tools/call') {
            const toolName = params.name;
            const toolArgs = (params.arguments || {});
            try {
                const toolResult = await this.handleMcpToolCall(toolName, toolArgs, callerName);
                const content = [];
                let isError = false;
                if (toolResult && toolResult._isImage) {
                    content.push({
                        type: 'image',
                        data: toolResult.data,
                        mimeType: toolResult.mimeType || 'image/png',
                    });
                }
                else if (toolResult && typeof toolResult._text === 'string') {
                    content.push({ type: 'text', text: toolResult._text });
                    isError = !!toolResult._isError;
                }
                else {
                    content.push({ type: 'text', text: compact(toolResult) });
                }
                return {
                    jsonrpc: '2.0',
                    id,
                    result: { content, isError },
                };
            }
            catch (err) {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: `Tool error [${toolName}]: ${err.message}` }],
                        isError: true,
                    },
                };
            }
        }
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method "${method}" not found` },
        };
    }
    start() {
        return new Promise((resolve, reject) => {
            this.server = http.createServer(async (req, res) => {
                const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
                const hostHeader = (req.headers.host || '').toLowerCase();
                // 1. DNS Rebinding Protection: Host header MUST point to loopback/localhost
                if (hostHeader && !hostHeader.startsWith('127.0.0.1') && !hostHeader.startsWith('localhost') && !hostHeader.startsWith('::1')) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Forbidden: Invalid Host header' }));
                    return;
                }
                // 2. Strict Origin / CORS Protection:
                // Allow requests without Origin (CLI, Antigravity, Claude, curl) or from loopback / browser extensions.
                // Block cross-origin requests originating from external browser webpages.
                const origin = req.headers.origin;
                if (origin) {
                    const isAllowedOrigin = origin.startsWith('chrome-extension://') ||
                        origin.startsWith('moz-extension://') ||
                        origin.startsWith('http://127.0.0.1') ||
                        origin.startsWith('https://127.0.0.1') ||
                        origin.startsWith('http://localhost') ||
                        origin.startsWith('https://localhost');
                    if (!isAllowedOrigin) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Forbidden: Cross-origin access from external web pages is blocked.' }));
                        return;
                    }
                    res.setHeader('Access-Control-Allow-Origin', origin);
                }
                else {
                    res.setHeader('Access-Control-Allow-Origin', '*');
                }
                res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD');
                res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, mcp-session-id, x-session-id');
                res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Authorization, Mcp-Session-Id, mcp-session-id, x-session-id');
                if (req.method === 'OPTIONS') {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                // Token authentication if requireAuth is enabled
                if (this.requireAuth) {
                    const authHeader = req.headers.authorization || '';
                    const queryToken = parsedUrl.searchParams.get('token');
                    const token = authHeader.replace(/^Bearer\s+/i, '') || queryToken;
                    if (token !== this.authToken) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing token' }));
                        return;
                    }
                }
                const acceptsSse = (req.headers.accept || '').includes('text/event-stream');
                const wantsJson = (req.headers.accept || '').includes('application/json');
                // SSE Endpoint (MCP Specification) - supports both /mcp/sse and /mcp
                if (req.method === 'GET' && (parsedUrl.pathname === '/mcp/sse' || (parsedUrl.pathname === '/mcp' && (acceptsSse || !wantsJson)))) {
                    const sessionId = crypto.randomBytes(8).toString('hex');
                    const hostHeader = req.headers.host || `${this.host}:${this.port}`;
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream',
                        'Cache-Control': 'no-cache',
                        'Connection': 'keep-alive',
                        'Access-Control-Allow-Origin': '*',
                        'Mcp-Session-Id': sessionId,
                        'mcp-session-id': sessionId,
                        'Access-Control-Expose-Headers': 'Mcp-Session-Id, mcp-session-id',
                    });
                    this.sseSessions.set(sessionId, res);
                    // Inform MCP client of message endpoint with full absolute URL
                    res.write(`event: endpoint\ndata: http://${hostHeader}/mcp/message?sessionId=${sessionId}\n\n`);
                    const heartbeat = setInterval(() => {
                        try {
                            res.write(': ping\n\n');
                        }
                        catch { }
                    }, 15000);
                    req.on('close', () => {
                        clearInterval(heartbeat);
                        this.sseSessions.delete(sessionId);
                    });
                    return;
                }
                // Health / Diagnostic Endpoint (JSON)
                if (req.method === 'GET' && (parsedUrl.pathname === '/health' || (parsedUrl.pathname === '/mcp' && wantsJson))) {
                    const cdpAvailable = await this.cdpEngine.isCdpAvailable();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        status: 'running',
                        name: 'wrave-mcp-server',
                        version: '1.4.0',
                        securityMode: this.cdpEngine?.securityMode || 'ask_validation',
                        cdpConnected: cdpAvailable,
                        extensionConnected: this.isExtensionConnected(),
                        extensionFastMode: this.isExtensionConnected() && this.extensionInfo.cdp,
                        extensionVersion: this.isExtensionConnected() ? this.extensionInfo.version : undefined,
                        tools: this.getToolsDefinition().map(t => t.name),
                    }));
                    return;
                }
                // HTTP JSON-RPC Endpoint (Supports Streamable HTTP, direct POST, and SSE message routing)
                if (req.method === 'POST' && (parsedUrl.pathname === '/mcp' || parsedUrl.pathname === '/mcp/message' || parsedUrl.pathname === '/mcp/sse')) {
                    let body = '';
                    req.on('data', (chunk) => (body += chunk));
                    req.on('end', async () => {
                        try {
                            const msg = JSON.parse(body);
                            const rpcRes = await this.handleRpcMessage(msg, 'HTTP Client');
                            const sessionId = req.headers['mcp-session-id'] ||
                                req.headers['x-session-id'] ||
                                parsedUrl.searchParams.get('sessionId') ||
                                (this.sseSessions.size === 1 ? Array.from(this.sseSessions.keys())[0] : null) ||
                                crypto.randomBytes(8).toString('hex');
                            const sseRes = sessionId ? this.sseSessions.get(sessionId) : null;
                            if (sseRes && rpcRes) {
                                try {
                                    sseRes.write(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`);
                                }
                                catch { }
                            }
                            res.setHeader('Access-Control-Allow-Origin', '*');
                            res.setHeader('Mcp-Session-Id', sessionId);
                            res.setHeader('mcp-session-id', sessionId);
                            res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, mcp-session-id');
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify(rpcRes || { jsonrpc: '2.0', id: null, result: {} }));
                        }
                        catch (err) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({
                                jsonrpc: '2.0',
                                id: null,
                                error: { code: -32700, message: err.message },
                            }));
                        }
                    });
                    return;
                }
                res.writeHead(404);
                res.end('Not found');
            });
            this.wss = new WebSocketServer({ noServer: true });
            this.server.on('upgrade', (req, socket, head) => {
                const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || this.host}`);
                const wsHost = (req.headers.host || '').toLowerCase();
                if (wsHost && !wsHost.startsWith('127.0.0.1') && !wsHost.startsWith('localhost') && !wsHost.startsWith('::1')) {
                    socket.destroy();
                    return;
                }
                const wsOrigin = (req.headers.origin || '').toLowerCase();
                if (wsOrigin) {
                    const isAllowedWsOrigin = wsOrigin.startsWith('chrome-extension://') ||
                        wsOrigin.startsWith('moz-extension://') ||
                        wsOrigin.startsWith('http://127.0.0.1') ||
                        wsOrigin.startsWith('https://127.0.0.1') ||
                        wsOrigin.startsWith('http://localhost') ||
                        wsOrigin.startsWith('https://localhost');
                    if (!isAllowedWsOrigin) {
                        socket.destroy();
                        return;
                    }
                }
                if (parsedUrl.pathname === '/extension') {
                    this.wss.handleUpgrade(req, socket, head, (ws) => this.attachExtensionSocket(ws));
                }
                else {
                    socket.destroy();
                }
            });
            this.server.listen(this.port, this.host, () => {
                resolve({
                    port: this.port,
                    host: this.host,
                    sseUrl: `http://${this.host}:${this.port}/mcp/sse`,
                    token: this.authToken,
                });
            });
            this.server.on('error', reject);
        });
    }
    startBridgeOnly(port = 8282, host = '127.0.0.1') {
        return new Promise((resolve) => {
            this.server = http.createServer((req, res) => {
                const hostHeader = (req.headers.host || '').toLowerCase();
                if (hostHeader && !hostHeader.startsWith('127.0.0.1') && !hostHeader.startsWith('localhost') && !hostHeader.startsWith('::1')) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Forbidden: Invalid Host header' }));
                    return;
                }
                const origin = req.headers.origin;
                if (origin) {
                    const isAllowedOrigin = origin.startsWith('chrome-extension://') ||
                        origin.startsWith('moz-extension://') ||
                        origin.startsWith('http://127.0.0.1') ||
                        origin.startsWith('https://127.0.0.1') ||
                        origin.startsWith('http://localhost') ||
                        origin.startsWith('https://localhost');
                    if (!isAllowedOrigin) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Forbidden' }));
                        return;
                    }
                    res.setHeader('Access-Control-Allow-Origin', origin);
                }
                else {
                    res.setHeader('Access-Control-Allow-Origin', '*');
                }
                const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || host}`);
                if (parsedUrl.pathname === '/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'running', mode: 'stdio-bridge' }));
                    return;
                }
                res.writeHead(404);
                res.end('Not found');
            });
            this.wss = new WebSocketServer({ noServer: true });
            this.server.on('upgrade', (req, socket, head) => {
                const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || host}`);
                const wsHost = (req.headers.host || '').toLowerCase();
                if (wsHost && !wsHost.startsWith('127.0.0.1') && !wsHost.startsWith('localhost') && !wsHost.startsWith('::1')) {
                    socket.destroy();
                    return;
                }
                const wsOrigin = (req.headers.origin || '').toLowerCase();
                if (wsOrigin) {
                    const isAllowedWsOrigin = wsOrigin.startsWith('chrome-extension://') ||
                        wsOrigin.startsWith('moz-extension://') ||
                        wsOrigin.startsWith('http://127.0.0.1') ||
                        wsOrigin.startsWith('https://127.0.0.1') ||
                        wsOrigin.startsWith('http://localhost') ||
                        wsOrigin.startsWith('https://localhost');
                    if (!isAllowedWsOrigin) {
                        socket.destroy();
                        return;
                    }
                }
                if (parsedUrl.pathname === '/extension') {
                    this.wss.handleUpgrade(req, socket, head, (ws) => this.attachExtensionSocket(ws));
                }
                else {
                    socket.destroy();
                }
            });
            this.server.on('error', () => {
                resolve(false);
            });
            this.server.listen(port, host, () => {
                resolve(true);
            });
        });
    }
    stop() {
        if (this.wss) {
            try {
                this.wss.close();
            }
            catch { }
        }
        if (this.server) {
            try {
                this.server.close();
            }
            catch { }
        }
        for (const res of this.sseSessions.values()) {
            try {
                res.end();
            }
            catch { }
        }
        this.sseSessions.clear();
    }
}
//# sourceMappingURL=mcp-server.js.map