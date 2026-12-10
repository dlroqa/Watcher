export type Runtime = 'browser' | 'server';
// Operation declarations are unverified metadata and do not authorize execution.
export interface ConnectorOperation { readonly id: string; readonly description: string; readonly effect: 'read-only' | 'writes' | 'unknown'; }
export interface ConnectorOperationV2 extends ConnectorOperation { readonly inputSchema: Readonly<Record<string, unknown>>; readonly outputSchema: Readonly<Record<string, unknown>>; }
export type ConnectorManifest = { readonly id: string; readonly version: 1; readonly environment: Runtime; readonly operations?: readonly ConnectorOperation[] } | { readonly id: string; readonly version: 2; readonly environment: Runtime; readonly implementationRevision: string; readonly operations: readonly ConnectorOperationV2[] };
// Version 2 operation grants must be derived by the trusted host.
export interface OperationExecutionContext extends ExecutionContext { operationGrants: readonly string[]; }
// Authorization data must be supplied by a trusted host, never directly by a requester.
// Inputs and outputs cross a bounded JSON serialization boundary.
// Adapters must honor cancellation; this interface is not a process sandbox.
export interface ExecutionContext { actorId: string; environment: Runtime; grants: readonly string[]; signal: AbortSignal; }
export interface Connector<I = unknown,O = unknown> { execute(input: I, context: ExecutionContext): Promise<O>; }
export interface Message { role: 'user' | 'assistant' | 'system'; content: string; }
export interface InferenceAdapter { stream(model: string, messages: readonly Message[], maxTokens: number, signal: AbortSignal): AsyncIterable<string>; }
// Capability declarations describe an adapter's intended protocol support;
// they are not evidence that an individual engine or model was tested.
export type CapabilityStatus = 'declared' | 'verified' | 'unsupported';
export interface ProviderCapabilities { streaming: CapabilityStatus; modelDiscovery: CapabilityStatus; healthCheck: CapabilityStatus; }
export type ProviderAuthMode = 'bearer' | 'api-key' | 'x-api-key';
export interface ProviderStreamRequest { endpoint?: string; credential?: string; authMode?: ProviderAuthMode; model: string; messages: readonly Message[]; outputLimitParameter: 'max_tokens' | 'max_completion_tokens' | 'none'; maxOutputTokens: number; signal: AbortSignal; }
export interface ProviderDiscoveryRequest { endpoint?: string; credential?: string; authMode?: ProviderAuthMode; discoveryPath?: string | null; after?: string; signal: AbortSignal; }
// The trusted gateway owns registration, health-check policy, quotas and audit;
// adapters validate protocol configuration and use their approved transport.
export interface ProviderModelPage { readonly models: readonly string[]; readonly hasMore: boolean | null; readonly nextAfter: string | null; }
export interface InferenceProvider<Stream,Configuration> { readonly type: string; readonly capabilities: Readonly<ProviderCapabilities>; validateConfiguration(configuration: Configuration): unknown; discover(request: ProviderDiscoveryRequest): Promise<ProviderModelPage>; stream(request: ProviderStreamRequest): Promise<Stream>; check(request: ProviderStreamRequest): Promise<void>; }
export interface MemoryAdapter { recall(query: string, scope: string, tokenBudget: number, signal: AbortSignal): Promise<readonly string[]>; }
