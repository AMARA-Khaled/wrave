/**
 * MCP tool catalogue and result formatting for Wrave.
 * Descriptions are written for the calling model: they steer it toward the
 * fewest-round-trip workflow (snapshot -> act by @ref -> batch).
 */
import { McpToolDefinition } from './types.js';
export declare const SERVER_INSTRUCTIONS = "Wrave drives the user's real Brave browser.\nFast workflow (every tool call costs a full model turn, so minimise calls):\n1. For a task done before, call wrave_run_flow (saved flows are listed in its description): one call does the whole task.\n2. Otherwise do the task in as few wrave_batch calls as possible. Steps may use short tool names (\"click\", \"find\", \"type_text\").\n   Mark flaky steps (popups, cookie banners) \"optional\": true; give clicks that open something an \"expect\" (e.g. {\"selector\": \"div[role=textbox]\"}) so they are retried if the app ignored them. Write the parts that change as {{placeholders}} with their values in params, and add save_as: \"<task name>\": the task runs now and the next time is a single wrave_run_flow call.\n3. To locate something, use wrave_find with its visible text (e.g. a contact or chat name) instead of reading a whole snapshot. It returns @refs you can click immediately.\n4. wrave_open_tab and wrave_navigate return a page snapshot: interactive elements are listed as @1, @2, ... Target elements by @ref, CSS selector, or text:Visible Label.\n5. tab_id is optional everywhere: it defaults to the tab you last opened or used.\n6. Prefer wrave_find / wrave_get_text / wrave_get_snapshot over screenshots: much faster and cheaper.\n7. Actions wait for the page to settle automatically. Use wrave_wait_for (inside the batch) only for slow async content, e.g. wait_for text \"Results\".";
export interface FlowSummary {
    name: string;
    params: string[];
    description?: string;
}
export declare function getToolsDefinition(flows?: FlowSummary[]): McpToolDefinition[];
/** Renders a snapshot as compact text: one line per element (~5x fewer tokens than pretty JSON). */
export declare function formatSnapshot(s: any, includeBoxes?: boolean): string;
/** Renders wrave_find results. */
export declare function formatFind(r: any, includeBoxes?: boolean): string;
//# sourceMappingURL=tool-definitions.d.ts.map