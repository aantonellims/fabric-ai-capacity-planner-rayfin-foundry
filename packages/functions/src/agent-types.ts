/**
 * Transport between the browser and the `agentTurn` function. Plain types on purpose:
 * the function runtime and the frontend both import them, and Rayfin type generation reads them.
 *
 * One `agentTurn` call is one model round (one POST to the agent's Responses endpoint). The browser
 * runs the tool loop: it executes function calls and answers approval requests, then calls again.
 */

export type AgentInputKind = 'message' | 'function_output' | 'approval';

export interface AgentInputItem {
  kind: AgentInputKind;
  /** message: the user's text. */
  text?: string;
  /** function_output: id of the function call being answered. */
  callId?: string;
  /** function_output: the tool result as a JSON string. */
  output?: string;
  /** approval: id of the approval request being answered. */
  approvalRequestId?: string;
  /** approval: the decision. */
  approve?: boolean;
  /** approval: shown to the agent when denied. */
  reason?: string;
}

export interface AgentTurnRequest {
  /** Omit to start a new conversation. */
  conversationId?: string;
  items: AgentInputItem[];
}

export type AgentEventKind = 'assistant' | 'mcp_call' | 'function_call' | 'approval_request' | 'notice';

export interface AgentEvent {
  kind: AgentEventKind;
  /** function_call: the call id. approval_request: the approval request id. */
  id?: string;
  /** Tool name. */
  name?: string;
  /** MCP server label, for mcp_call and approval_request. */
  serverLabel?: string;
  /** Tool arguments as a JSON string. */
  argsJson?: string;
  /** assistant: the text. mcp_call: the first characters of the result. notice: the message. */
  text?: string;
  /** mcp_call: the tool call failed. */
  failed?: boolean;
}

export type AgentTurnStatus = 'completed' | 'failed' | 'incomplete';

export interface AgentTurnResult {
  conversationId: string;
  responseId: string;
  status: AgentTurnStatus;
  events: AgentEvent[];
  inputTokens: number;
  outputTokens: number;
  errorCode?: string;
  errorMessage?: string;
}
