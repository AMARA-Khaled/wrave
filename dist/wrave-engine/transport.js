/**
 * CDP transports. The engine speaks raw Chrome DevTools Protocol through a CdpChannel
 * and does not care how it reaches the browser:
 *   - HttpCdpTransport: Brave launched with --remote-debugging-port (WebSocket per tab)
 *   - ExtensionCdpTransport: CDP tunnelled through the Wrave extension's chrome.debugger API,
 *     so no special launch flag is needed.
 */
import WebSocket from 'ws';
const isAutomatable = (url) => !/^(chrome|brave|edge)(-extension)?:|^devtools:|^chrome-untrusted:/.test(url || '');
// ---------------------------------------------------------------------------
// Direct CDP over --remote-debugging-port
// ---------------------------------------------------------------------------
class WsChannel {
    ws;
    onEvent = null;
    onClose = null;
    nextId = 1;
    callbacks = new Map();
    constructor(ws, label) {
        this.ws = ws;
        ws.on('message', (raw) => {
            let data;
            try {
                data = JSON.parse(raw.toString());
            }
            catch {
                return;
            }
            if (data.id !== undefined) {
                const cb = this.callbacks.get(data.id);
                if (!cb)
                    return;
                this.callbacks.delete(data.id);
                clearTimeout(cb.timer);
                if (data.error)
                    cb.reject(new Error(data.error.message));
                else
                    cb.resolve(data.result);
            }
            else if (data.method) {
                this.onEvent?.(data.method, data.params || {});
            }
        });
        const teardown = () => {
            for (const cb of this.callbacks.values()) {
                clearTimeout(cb.timer);
                cb.reject(new Error(`Connection to tab ${label} closed (tab closed or browser exited).`));
            }
            this.callbacks.clear();
            this.onClose?.();
            this.onClose = null;
        };
        ws.on('close', teardown);
        ws.on('error', teardown);
    }
    call(method, params = {}, timeoutMs = 20000) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.callbacks.delete(id);
                reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms (page may be frozen by a dialog or heavy script).`));
            }, timeoutMs);
            this.callbacks.set(id, { resolve, reject, timer });
            try {
                this.ws.send(JSON.stringify({ id, method, params }));
            }
            catch (err) {
                clearTimeout(timer);
                this.callbacks.delete(id);
                reject(err);
            }
        });
    }
    isOpen() {
        return this.ws.readyState === WebSocket.OPEN;
    }
    close() {
        try {
            this.ws.close();
        }
        catch { }
    }
}
export class HttpCdpTransport {
    host;
    port;
    kind = 'cdp';
    cache = false;
    cacheTime = 0;
    constructor(host = '127.0.0.1', port = 9222) {
        this.host = host;
        this.port = port;
    }
    get baseUrl() {
        return `http://${this.host}:${this.port}`;
    }
    /** Positive results are cached for 10s, negative ones for 1s so a freshly launched browser is picked up quickly. */
    async isAvailable() {
        const ttl = this.cache ? 10000 : 1000;
        if (this.cacheTime && Date.now() - this.cacheTime < ttl)
            return this.cache;
        try {
            const res = await fetch(`${this.baseUrl}/json/version`, { signal: AbortSignal.timeout(1000) });
            this.cache = res.ok;
        }
        catch {
            this.cache = false;
        }
        this.cacheTime = Date.now();
        return this.cache;
    }
    invalidate() {
        this.cacheTime = 0;
    }
    async rawTargets() {
        const res = await fetch(`${this.baseUrl}/json/list`);
        return (await res.json());
    }
    async listTargets() {
        return (await this.rawTargets())
            .filter((t) => t.type === 'page' && isAutomatable(t.url))
            .map((t) => ({ id: t.id, title: t.title, url: t.url }));
    }
    async createTarget(url, activate) {
        const res = await fetch(`${this.baseUrl}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
        const tab = (await res.json());
        if (activate && tab.id)
            await this.activateTarget(tab.id);
        return { id: tab.id, url: tab.url, title: tab.title };
    }
    async activateTarget(id) {
        await fetch(`${this.baseUrl}/json/activate/${id}`);
    }
    async closeTarget(id) {
        await fetch(`${this.baseUrl}/json/close/${id}`);
    }
    async connect(id) {
        const target = (await this.rawTargets()).find((t) => t.id === id);
        if (!target || !target.webSocketDebuggerUrl) {
            throw new Error(`Tab ${id} not found or has no debugger websocket (another DevTools client may be attached). Call wrave_list_tabs for valid IDs.`);
        }
        const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
        await new Promise((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
        });
        return new WsChannel(ws, id);
    }
}
class ExtensionChannel {
    bridge;
    tabId;
    onDispose;
    onEvent = null;
    onClose = null;
    open = true;
    constructor(bridge, tabId, onDispose) {
        this.bridge = bridge;
        this.tabId = tabId;
        this.onDispose = onDispose;
    }
    async call(method, params = {}, timeoutMs = 20000) {
        if (!this.open)
            throw new Error(`Debugger detached from tab ${this.tabId}.`);
        try {
            return await this.bridge.send('cdp_send', { tabId: this.tabId, method, params }, timeoutMs);
        }
        catch (err) {
            if (/timed out/.test(err.message)) {
                throw new Error(`CDP command ${method} timed out after ${timeoutMs}ms (page may be frozen by a dialog or heavy script).`);
            }
            throw err;
        }
    }
    isOpen() {
        return this.open;
    }
    /** Called when the extension reports the debugger detached (tab closed, user cancelled the infobar, idle detach). */
    markClosed() {
        if (!this.open)
            return;
        this.open = false;
        this.onDispose();
        this.onClose?.();
        this.onClose = null;
    }
    close() {
        if (!this.open)
            return;
        this.bridge.send('cdp_detach', { tabId: this.tabId }, 5000).catch(() => { });
        this.markClosed();
    }
}
export class ExtensionCdpTransport {
    bridge;
    kind = 'extension';
    channels = new Map();
    constructor(bridge) {
        this.bridge = bridge;
    }
    async isAvailable() {
        return this.bridge.supportsCdp();
    }
    invalidate() { }
    async listTargets() {
        const tabs = (await this.bridge.send('tabs_list'));
        // Active tab of the focused window first, so it becomes the default target.
        const sorted = [...tabs].sort((a, b) => Number(!!b.active) - Number(!!a.active));
        return sorted
            .filter((t) => isAutomatable(t.url))
            .map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '' }));
    }
    async createTarget(url, activate) {
        const tab = await this.bridge.send('tab_create_raw', { url, active: activate });
        return { id: String(tab.tabId), url: tab.url || url, title: tab.title || '' };
    }
    async activateTarget(id) {
        await this.bridge.send('tab_activate', { tabId: id });
    }
    async closeTarget(id) {
        this.channels.get(id)?.markClosed();
        await this.bridge.send('tab_close', { tabId: id });
    }
    async connect(id) {
        const tabId = Number(id);
        if (!Number.isInteger(tabId))
            throw new Error(`Invalid tab id "${id}". Call wrave_list_tabs for valid IDs.`);
        await this.bridge.send('cdp_attach', { tabId }, 10000);
        this.channels.get(id)?.markClosed();
        const ch = new ExtensionChannel(this.bridge, tabId, () => {
            if (this.channels.get(id) === ch)
                this.channels.delete(id);
        });
        this.channels.set(id, ch);
        return ch;
    }
    /** Routes a CDP event pushed by the extension. */
    dispatchEvent(tabId, method, params) {
        this.channels.get(String(tabId))?.onEvent?.(method, params || {});
    }
    dispatchDetach(tabId) {
        this.channels.get(String(tabId))?.markClosed();
    }
    /** Extension socket dropped: every channel is gone. */
    detachAll() {
        for (const ch of [...this.channels.values()])
            ch.markClosed();
    }
}
//# sourceMappingURL=transport.js.map