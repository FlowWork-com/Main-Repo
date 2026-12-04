/** Canonical runtime contract for FinNLP across the planning workflow. */
export const FINNLP_AGENT_CONTRACT = Object.freeze({
  id: "finnlp",
  reviewer: "FinNLP core financial agent",
  role: "core_financial_agent",
  executionStage: "after_primary_planner_draft_before_single_bounded_refinement",
  maxPlannerRevisions: 1,
  canOwnWorkflowState: false,
  canApproveActions: false,
  canExecuteTools: false,
  requiresHumanReview: true,
} as const);
