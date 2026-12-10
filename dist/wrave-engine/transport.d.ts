/**
 * CDP transports. The engine speaks raw Chrome DevTools Protocol through a CdpChannel
 * and does not care how it reaches the browser:
 *   - HttpCdpTransport: Brave launched with --remote-debugging-port (WebSocket per tab)
 *   - ExtensionCdpTransport: CDP tunnelled through the Wrave extension's chrome.debugger API,
 *     so no special launch flag is needed.
 */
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
export declare class HttpCdpTransport implements CdpTransport {
    host: string;
    port: number;
    readonly kind: "cdp";
    private cache;
    private cacheTime;
    constructor(host?: string, port?: number);
    get baseUrl(): string;
    /** Positive results are cached for 10s, negative ones for 1s so a freshly launched browser is picked up quickly. */
    isAvailable(): Promise<boolean>;
    invalidate(): void;
    private rawTargets;
    listTargets(): Promise<TargetInfo[]>;
    createTarget(url: string, activate: boolean): Promise<TargetInfo>;
    activateTarget(id: string): Promise<void>;
    closeTarget(id: string): Promise<void>;
    connect(id: string): Promise<CdpChannel>;
}
export interface ExtensionBridge {
    send(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<any>;
    /** True when the extension is connected and advertises chrome.debugger support. */
    supportsCdp(): boolean;
}
export declare class ExtensionCdpTransport implements CdpTransport {
    private bridge;
    readonly kind: "extension";
    private channels;
    constructor(bridge: ExtensionBridge);
    isAvailable(): Promise<boolean>;
    invalidate(): void;
    listTargets(): Promise<TargetInfo[]>;
    createTarget(url: string, activate: boolean): Promise<TargetInfo>;
    activateTarget(id: string): Promise<void>;
    closeTarget(id: string): Promise<void>;
    connect(id: string): Promise<CdpChannel>;
    /** Routes a CDP event pushed by the extension. */
    dispatchEvent(tabId: string | number, method: string, params: any): void;
    dispatchDetach(tabId: string | number): void;
    /** Extension socket dropped: every channel is gone. */
    detachAll(): void;
}
//# sourceMappingURL=transport.d.ts.map