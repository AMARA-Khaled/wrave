/**
 * CDP transports. The engine speaks raw Chrome DevTools Protocol through a CdpChannel
 * and does not care how it reaches the browser:
 *   - HttpCdpTransport: Brave launched with --remote-debugging-port (WebSocket per tab)
 *   - ExtensionCdpTransport: CDP tunnelled through the Wrave extension's chrome.debugger API,
 *     so no special launch flag is needed.
 */

import WebSocket from 'ws';

export interface TargetInfo {
  id: string;
  title: string;
  url: string;
}

export interface CdpChannel {
  call(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<any>;
  isOpen(): boolean;
  close(): void;
  onEvent: ((method: string, params: any) => void) | null;
  onClose: (() => void) | null;
}

export interface CdpTransport {
  readonly kind: 'cdp' | 'extension';
  isAvailable(): Promise<boolean>;
  invalidate(): void;
  listTargets(): Promise<TargetInfo[]>;
  createTarget(url: string, activate: boolean): Promise<TargetInfo>;
  activateTarget(id: string): Promise<void>;
  closeTarget(id: string): Promise<void>;
  connect(id: string): Promise<CdpChannel>;
}

const isAutomatable = (url: string) => !/^(chrome|brave|edge)(-extension)?:|^devtools:|^chrome-untrusted:/.test(url || '');

// ---------------------------------------------------------------------------
// Direct CDP over --remote-debugging-port
// ---------------------------------------------------------------------------

class WsChannel implements CdpChannel {
  onEvent: ((method: string, params: any) => void) | null = null;
  onClose: (() => void) | null = null;
  private nextId = 1;
  private callbacks = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();

  constructor(private ws: WebSocket, label: string) {
    ws.on('message', (raw: any) => {
      let data: any;
      try { data = JSON.parse(raw.toString()); } catch { return; }
      if (data.id !== undefined) {
        const cb = this.callbacks.get(data.id);
        if (!cb) return;
        this.callbacks.delete(data.id);
        clearTimeout(cb.timer);
        if (data.error) cb.reject(new Error(data.error.message));
        else cb.resolve(data.result);
      } else if (data.method) {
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

  call(method: string, params: Record<string, any> = {}, timeoutMs = 20000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.callbacks.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms (page may be frozen by a dialog or heavy script).`));
      }, timeoutMs);
      this.callbacks.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.callbacks.delete(id);
        reject(err);
      }
    });
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    try { this.ws.close(); } catch {}
  }
}

export class HttpCdpTransport implements CdpTransport {
  readonly kind = 'cdp' as const;
  private cache = false;
  private cacheTime = 0;

  constructor(public host = '127.0.0.1', public port = 9222) {}

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  /** Positive results are cached for 10s, negative ones for 1s so a freshly launched browser is picked up quickly. */
  async isAvailable(): Promise<boolean> {
    const ttl = this.cache ? 10000 : 1000;
    if (this.cacheTime && Date.now() - this.cacheTime < ttl) return this.cache;
    try {
      const res = await fetch(`${this.baseUrl}/json/version`, { signal: AbortSignal.timeout(1000) });
      this.cache = res.ok;
    } catch {
      this.cache = false;
    }
    this.cacheTime = Date.now();
    return this.cache;
  }

  invalidate(): void {
    this.cacheTime = 0;
  }

  private async rawTargets(): Promise<any[]> {
    const res = await fetch(`${this.baseUrl}/json/list`);
    return (await res.json()) as any[];
  }

  async listTargets(): Promise<TargetInfo[]> {
    return (await this.rawTargets())
      .filter((t) => t.type === 'page' && isAutomatable(t.url))
      .map((t) => ({ id: t.id, title: t.title, url: t.url }));
  }

  async createTarget(url: string, activate: boolean): Promise<TargetInfo> {
    const res = await fetch(`${this.baseUrl}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const tab = (await res.json()) as any;
    if (activate && tab.id) await this.activateTarget(tab.id);
    return { id: tab.id, url: tab.url, title: tab.title };
  }

  async activateTarget(id: string): Promise<void> {
    await fetch(`${this.baseUrl}/json/activate/${id}`);
  }

  async closeTarget(id: string): Promise<void> {
    await fetch(`${this.baseUrl}/json/close/${id}`);
  }

  async connect(id: string): Promise<CdpChannel> {
    const target = (await this.rawTargets()).find((t) => t.id === id);
    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error(`Tab ${id} not found or has no debugger websocket (another DevTools client may be attached). Call wrave_list_tabs for valid IDs.`);
    }
    const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new WsChannel(ws, id);
  }
}

// ---------------------------------------------------------------------------
// CDP tunnelled through the extension (chrome.debugger)
// ---------------------------------------------------------------------------

export interface ExtensionBridge {
  send(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<any>;
  /** True when the extension is connected and advertises chrome.debugger support. */
  supportsCdp(): boolean;
}

class ExtensionChannel implements CdpChannel {
  onEvent: ((method: string, params: any) => void) | null = null;
  onClose: (() => void) | null = null;
  open = true;

  constructor(private bridge: ExtensionBridge, private tabId: number, private onDispose: () => void) {}

  async call(method: string, params: Record<string, any> = {}, timeoutMs = 20000): Promise<any> {
    if (!this.open) throw new Error(`Debugger detached from tab ${this.tabId}.`);
    try {
      return await this.bridge.send('cdp_send', { tabId: this.tabId, method, params }, timeoutMs);
    } catch (err: any) {
      if (/timed out/.test(err.message)) {
        throw new Error(`CDP command ${method} timed out after ${timeoutMs}ms (page may be frozen by a dialog or heavy script).`);
      }
      throw err;
    }
  }

  isOpen(): boolean {
    return this.open;
  }

  /** Called when the extension reports the debugger detached (tab closed, user cancelled the infobar, idle detach). */
  markClosed(): void {
    if (!this.open) return;
    this.open = false;
    this.onDispose();
    this.onClose?.();
    this.onClose = null;
  }

  close(): void {
    if (!this.open) return;
    this.bridge.send('cdp_detach', { tabId: this.tabId }, 5000).catch(() => {});
    this.markClosed();
  }
}

export class ExtensionCdpTransport implements CdpTransport {
  readonly kind = 'extension' as const;
  private channels = new Map<string, ExtensionChannel>();

  constructor(private bridge: ExtensionBridge) {}

  async isAvailable(): Promise<boolean> {
    return this.bridge.supportsCdp();
  }

  invalidate(): void {}

  async listTargets(): Promise<TargetInfo[]> {
    const tabs = (await this.bridge.send('tabs_list')) as any[];
    // Active tab of the focused window first, so it becomes the default target.
    const sorted = [...tabs].sort((a, b) => Number(!!b.active) - Number(!!a.active));
    return sorted
      .filter((t) => isAutomatable(t.url))
      .map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '' }));
  }

  async createTarget(url: string, activate: boolean): Promise<TargetInfo> {
    const tab = await this.bridge.send('tab_create_raw', { url, active: activate });
    return { id: String(tab.tabId), url: tab.url || url, title: tab.title || '' };
  }

  async activateTarget(id: string): Promise<void> {
    await this.bridge.send('tab_activate', { tabId: id });
  }

  async closeTarget(id: string): Promise<void> {
    this.channels.get(id)?.markClosed();
    await this.bridge.send('tab_close', { tabId: id });
  }

  async connect(id: string): Promise<CdpChannel> {
    const tabId = Number(id);
    if (!Number.isInteger(tabId)) throw new Error(`Invalid tab id "${id}". Call wrave_list_tabs for valid IDs.`);
    await this.bridge.send('cdp_attach', { tabId }, 10000);
    this.channels.get(id)?.markClosed();
    const ch = new ExtensionChannel(this.bridge, tabId, () => {
      if (this.channels.get(id) === ch) this.channels.delete(id);
    });
    this.channels.set(id, ch);
    return ch;
  }

  /** Routes a CDP event pushed by the extension. */
  dispatchEvent(tabId: string | number, method: string, params: any): void {
    this.channels.get(String(tabId))?.onEvent?.(method, params || {});
  }

  dispatchDetach(tabId: string | number): void {
    this.channels.get(String(tabId))?.markClosed();
  }

  /** Extension socket dropped: every channel is gone. */
  detachAll(): void {
    for (const ch of [...this.channels.values()]) ch.markClosed();
  }
}
