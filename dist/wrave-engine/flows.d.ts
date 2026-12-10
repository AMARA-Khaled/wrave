/**
 * Saved flows: named, reusable wrave_batch step lists with {{placeholders}}.
 * Stored as JSON on disk so every Wrave process (stdio or server) shares them.
 */
export interface FlowStep {
    tool: string;
    args?: Record<string, any>;
    optional?: boolean;
    /** wait_for args proving the step worked; the step is retried if not met. */
    expect?: Record<string, any>;
    retries?: number;
}
export interface SavedFlow {
    name: string;
    description?: string;
    steps: FlowStep[];
    params: string[];
    createdAt: string;
    updatedAt: string;
    runs: number;
    lastRunMs?: number;
}
export declare function defaultFlowsPath(): string;
/** Every {{name}} placeholder used anywhere in the steps, in first-seen order. */
export declare function extractParams(value: any, found?: string[]): string[];
/** Replaces placeholders. A string that is exactly "{{x}}" takes the param's raw type (boolean/number stay typed). */
export declare function substitute(value: any, params: Record<string, any>): any;
export declare class FlowStore {
    file: string;
    constructor(file?: string);
    private read;
    private write;
    private key;
    list(): SavedFlow[];
    get(name: string): SavedFlow | undefined;
    save(name: string, steps: any[], description?: string): SavedFlow;
    recordRun(name: string, ms: number): void;
    delete(name: string): boolean;
}
//# sourceMappingURL=flows.d.ts.map