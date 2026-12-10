/**
 * Wrave Model Context Protocol (MCP) Server (TypeScript)
 * Exposes Wrave browser automation to AI harnesses (Claude Code, Antigravity, Codex, OpenCode).
 * Supports SSE, Stdio, and HTTP POST JSON-RPC 2.0 with Bearer token authentication.
 * Includes Extension WebSocket bridge for fallback automation when CDP is not enabled.
 */
import WebSocket from 'ws';
import { WraveCdpEngine } from './cdp-engine.js';
import { FlowStore } from './flows.js';
import { McpServerOptions, McpToolDefinition, JsonRpcRequest, JsonRpcResponse } from './types.js';
/** Settings the extension reports on connect (and whenever they change). */
interface ExtensionInfo {
    version: string;
    /** chrome.debugger tunnel available and enabled ("Fast mode" in the options page). */
    cdp: boolean;
    allowJsExec: boolean;
    allowCookies: boolean;
    gatePasswords: boolean;
}
export declare class WraveMcpServer {
    port: number;
    host: string;
    authToken: string;
    requireAuth: boolean;
    /** Direct CDP over --remote-debugging-port. */
    cdpEngine: WraveCdpEngine;
    /** CDP tunnelled through the extension's chrome.debugger (no launch flag needed). */
    extEngine: WraveCdpEngine;
    flows: FlowStore;
    private extTransport;
    private sseSessions;
    private server;
    private wss;
    extensionSocket: WebSocket | null;
    extensionInfo: ExtensionInfo;
    private pendingBridgeRequests;
    private bridgeMessageId;
    private lastBridgeTabId;
    constructor(options?: McpServerOptions);
    getToolsDefinition(): McpToolDefinition[];
    isExtensionConnected(): boolean;
    sendBridgeCommand(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<any>;
    /** Wires a freshly upgraded /extension WebSocket: replies, CDP events, settings updates. */
    private attachExtensionSocket;
    /**
     * Resolve the tab a tool call targets. An explicit tab_id becomes the new default;
     * otherwise the last used tab is reused, falling back to the active / most recent page tab.
     */
    private resolveTab;
    /** CDP port first (fastest, no infobar), then the extension's debugger tunnel. */
    private pickEngine;
    handleMcpToolCall(name: string, args?: Record<string, any>, _callerName?: string): Promise<any>;
    private snapshotOpts;
    /** Appends a formatted snapshot to an action result when requested. */
    private withSnapshot;
    private callEngineTool;
    /** Legacy extension path (old extension, or "Fast mode" turned off): content-script based, limited tool set. */
    private callBridgeTool;
    /** Runs several tool calls sequentially inside one MCP round trip. */
    private runBatch;
    /** Runs a saved flow with {{param}} substitution. */
    private runFlow;
    handleRpcMessage(msg: JsonRpcRequest, callerName?: string): Promise<JsonRpcResponse | null>;
    start(): Promise<{
        port: number;
        host: string;
        sseUrl: string;
        token: string;
    }>;
    startBridgeOnly(port?: number, host?: string): Promise<boolean>;
    stop(): void;
}
export {};
//# sourceMappingURL=mcp-server.d.ts.map