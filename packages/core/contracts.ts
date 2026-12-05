export type Runtime = 'browser' | 'server';
export interface ConnectorManifest { id: string; version: 1; environment: Runtime; }
// Authorization data must be supplied by a trusted host, never directly by a requester.
// Adapters must honor cancellation; this interface is not a process sandbox.
export interface ExecutionContext { actorId: string; environment: Runtime; grants: readonly string[]; signal: AbortSignal; }
export interface Connector<I = unknown,O = unknown> { execute(input: I, context: ExecutionContext): Promise<O>; }
export interface Message { role: 'user' | 'assistant' | 'system'; content: string; }
export interface InferenceAdapter { stream(model: string, messages: readonly Message[], maxTokens: number, signal: AbortSignal): AsyncIterable<string>; }
export interface MemoryAdapter { recall(query: string, scope: string, tokenBudget: number, signal: AbortSignal): Promise<readonly string[]>; }
