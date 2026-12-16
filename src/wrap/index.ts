/** `undogen/wrap`: undo for the tools of another MCP server (experimental). */
export { planTools, describePlan, resultKeysFor, type McpTool, type ToolPlan, type ToolOverrides, type ToolCallTemplate, type ArgSource, type ToolStrategy } from './plans.js';
export {
  ToolSession,
  ToolRefusedError,
  ToolReplayBlockedError,
  ToolCutOffError,
  ToolUndoError,
  ToolConflictError,
  ToolDependencyError,
  resultData,
  type ToolEntry,
  type ToolCall,
  type CallUpstream,
  type ToolSessionOptions,
  type ToolApprovalContext,
} from './session.js';
export { createWrapServer, listAllTools, type WrapOptions } from './server.js';
export { verifyTools, type WrapFixtures, type WrapResult, type WrapOutcome, type WrapVerifyReport } from './verify.js';
