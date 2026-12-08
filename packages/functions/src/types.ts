/**
 * Function schema types for RayfinClient.
 *
 * AUTO-GENERATED — do not edit manually.
 * Re-generated automatically when function source files change.
 *
 * If this file is not updating automatically, run:
 *   rayfin dev functions apply
 *
 * The schema is a closed object type: only the function names listed
 * below are accepted by RayfinClient.functions.<name>.invoke(...).
 * Adding, renaming, or changing the signature of a udf.func() call
 * regenerates this file and surfaces type errors at every consumer.
 *
 * IMPORTANT: This file must NOT import any Node.js packages — it is
 * resolved by the frontend app's TypeScript compiler.
 */

export type AppFunctionsSchema = {
  agentTurn: {
    input: { request: { conversationId?: undefined | string; items: { kind: 'message' | 'function_output' | 'approval'; text?: undefined | string; callId?: undefined | string; output?: undefined | string; approvalRequestId?: undefined | string; approve?: undefined | false | true; reason?: undefined | string }[] } };
    output: { conversationId: string; responseId: string; status: 'completed' | 'failed' | 'incomplete'; events: { kind: 'assistant' | 'mcp_call' | 'function_call' | 'approval_request' | 'notice'; id?: undefined | string; name?: undefined | string; serverLabel?: undefined | string; argsJson?: undefined | string; text?: undefined | string; failed?: undefined | false | true }[]; inputTokens: number; outputTokens: number; errorCode?: undefined | string; errorMessage?: undefined | string };
  };
  listCapacities: {
    input: Record<string, never>;
    output: { ok: boolean; code: string; message: string; capacities: { id: string; name: string; sku: string; region: string; state: string }[] };
  };
  fabricIq: {
    input: { request: { tool: string; argsJson: string; summaryOnly?: undefined | false | true } };
    output: { ok: boolean; code: string; message: string; text: string; truncated: boolean };
  };
  allowedModels: {
    input: Record<string, never>;
    output: { mode: 'list' | 'all' | 'not-configured'; ids: string[] };
  };
  buildInfo: {
    input: Record<string, never>;
    output: { version: string; commit: string };
  };
  capacityEventsStatus: {
    input: Record<string, never>;
    output: { configured: boolean; database: string; message: string; serverTimeMs: number };
  };
  capacityEventOperations: {
    input: { request: { model: string; fromUtc: string; toUtc: string } };
    output: { ok: boolean; code: string; message: string; operations: { startUtc: string; durationMs: number; cuSeconds: number; delayMs: number }[]; truncated: boolean; database: string };
  };
};
