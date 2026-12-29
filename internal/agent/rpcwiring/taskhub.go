package rpcwiring

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/taskhub"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func registerTaskHubRead[Req, Resp any](
	d *Dispatcher,
	r client.ReadRegistrar,
	action string,
	optional bool,
	fn func(ctx context.Context, th *taskhub.Manager, req Req) (Resp, error),
) {
	r.RegisterRead(action, 0, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		th := d.taskHub()
		if th == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "task hub not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, raw, optional)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := fn(ctx, th, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
	})
}

func registerTaskHubWrite[Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	fn func(ctx context.Context, th *taskhub.Manager, req Req) (Resp, error),
) {
	r.RegisterSignedWrite(action, 0, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		th := d.taskHub()
		if th == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "task hub not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, env.Payload, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := fn(ctx, th, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
	})
}

func requireField(val, fieldName string) (string, *protocol.RPCError) {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fieldName + " is required"}
	}
	return trimmed, nil
}

func (d *Dispatcher) registerTaskHubHandlers(tc *client.TunnelClient) {
	// --- Read handlers (11) ---
	registerTaskHubRead(d, tc, protocol.ActionListBots, true, func(ctx context.Context, th *taskhub.Manager, req struct {
		ProjectRoot string `json:"project_root"`
	}) (*protocol.ListBotsResponse, error) {
		return th.ListBots(ctx, req.ProjectRoot)
	})
	registerTaskHubRead(d, tc, protocol.ActionListTasks, true, func(ctx context.Context, th *taskhub.Manager, req protocol.ListTasksRequest) (*protocol.ListTasksResponse, error) {
		return th.ListTasks(ctx, req)
	})
	registerTaskHubRead(d, tc, protocol.ActionGetTaskDetail, false, func(ctx context.Context, th *taskhub.Manager, req protocol.GetTaskDetailRequest) (*protocol.TaskDetailResponse, error) {
		id, rpcErr := requireField(req.TaskID, "task_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.GetTaskDetail(ctx, id)
	})
	registerTaskHubRead(d, tc, protocol.ActionListWorktrees, true, func(ctx context.Context, th *taskhub.Manager, req protocol.ListWorktreesRequest) (*protocol.ListWorktreesResponse, error) {
		return th.ListWorktrees(ctx, req.ProjectRoot)
	})
	registerTaskHubRead(d, tc, protocol.ActionGetBotMemory, false, func(ctx context.Context, th *taskhub.Manager, req protocol.GetBotMemoryRequest) (*protocol.BotMemoryResponse, error) {
		botID, rpcErr := requireField(req.BotID, "bot_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.GetBotMemory(ctx, req.ScopeRoot, botID)
	})
	registerTaskHubRead(d, tc, protocol.ActionGetTaskMetrics, true, func(ctx context.Context, th *taskhub.Manager, req protocol.GetTaskMetricsRequest) (*protocol.TaskMetricsResponse, error) {
		return th.GetTaskMetrics(ctx, req)
	})
	registerTaskHubRead(d, tc, protocol.ActionListTaskGroups, true, func(ctx context.Context, th *taskhub.Manager, req protocol.ListTaskGroupsRequest) (*protocol.ListTaskGroupsResponse, error) {
		return th.ListTaskGroups(ctx, req)
	})
	registerTaskHubRead(d, tc, protocol.ActionGetTaskGroupDetail, false, func(ctx context.Context, th *taskhub.Manager, req protocol.GetTaskGroupDetailRequest) (*protocol.TaskGroupDetailResponse, error) {
		id, rpcErr := requireField(req.TaskGroupID, "task_group_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.GetTaskGroupDetail(ctx, id)
	})
	client.RegisterEmptyRead(tc, protocol.ActionGetBotSchema, 0, func(_ context.Context) (protocol.BotSchemaResponse, *protocol.RPCError) {
		th := d.taskHub()
		if th == nil {
			return protocol.BotSchemaResponse{}, &protocol.RPCError{Code: protocol.ErrInternal, Message: "task hub not configured"}
		}
		return th.GetBotSchema(), nil
	})
	registerTaskHubRead(d, tc, protocol.ActionListTaskHubDrafts, true, func(ctx context.Context, th *taskhub.Manager, req protocol.ListTaskHubDraftsRequest) (*protocol.ListTaskHubDraftsResponse, error) {
		return th.ListTaskHubDrafts(ctx, req)
	})
	registerTaskHubRead(d, tc, protocol.ActionGetTaskHubDraft, false, func(ctx context.Context, th *taskhub.Manager, req protocol.GetTaskHubDraftRequest) (*protocol.GetTaskHubDraftResponse, error) {
		id, rpcErr := requireField(req.JobID, "job_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.GetTaskHubDraft(ctx, id)
	})

	// --- Signed Write handlers (21) ---
	registerTaskHubWrite(d, tc, protocol.ActionCreateTask, func(ctx context.Context, th *taskhub.Manager, req protocol.CreateTaskRequest) (*taskhub.Task, error) {
		return th.CreateTask(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionCancelTask, func(ctx context.Context, th *taskhub.Manager, req protocol.CancelTaskRequest) (*taskhub.Task, error) {
		id, rpcErr := requireField(req.TaskID, "task_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.CancelTask(ctx, id, req.Reason)
	})
	registerTaskHubWrite(d, tc, protocol.ActionRetryTask, func(ctx context.Context, th *taskhub.Manager, req protocol.RetryTaskRequest) (*taskhub.Task, error) {
		id, rpcErr := requireField(req.TaskID, "task_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.RetryTask(ctx, id)
	})
	registerTaskHubWrite(d, tc, protocol.ActionResumeTask, func(ctx context.Context, th *taskhub.Manager, req protocol.ResumeTaskRequest) (*taskhub.Task, error) {
		id, rpcErr := requireField(req.TaskID, "task_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.ResumeTask(ctx, id, req.Note)
	})
	registerTaskHubWrite(d, tc, protocol.ActionResolveTaskAsk, func(ctx context.Context, th *taskhub.Manager, req protocol.ResolveTaskAskRequest) (*taskhub.Task, error) {
		if _, rpcErr := requireField(req.AskID, "ask_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.ResolveAsk(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionTrustBot, func(ctx context.Context, th *taskhub.Manager, req protocol.TrustBotRequest) (*protocol.BotSummary, error) {
		if _, rpcErr := requireField(req.BotID, "bot_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.TrustBot(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionSetBotEnabled, func(ctx context.Context, th *taskhub.Manager, req protocol.SetBotEnabledRequest) (map[string]any, error) {
		if _, rpcErr := requireField(req.BotID, "bot_id"); rpcErr != nil {
			return nil, rpcErr
		}
		if err := th.SetBotEnabled(ctx, req); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil
	})
	registerTaskHubWrite(d, tc, protocol.ActionInitBotPack, func(ctx context.Context, th *taskhub.Manager, req protocol.InitBotPackRequest) (*protocol.ListBotsResponse, error) {
		if _, rpcErr := requireField(req.Pack, "pack"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.InitPack(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionCleanupWorktree, func(ctx context.Context, th *taskhub.Manager, req protocol.CleanupWorktreeRequest) (map[string]any, error) {
		if _, rpcErr := requireField(req.WorktreePath, "worktree_path"); rpcErr != nil {
			return nil, rpcErr
		}
		if err := th.CleanupWorktree(ctx, req); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil
	})
	registerTaskHubWrite(d, tc, protocol.ActionSaveBotMemory, func(ctx context.Context, th *taskhub.Manager, req protocol.SaveBotMemoryRequest) (*protocol.BotMemoryResponse, error) {
		if _, rpcErr := requireField(req.BotID, "bot_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.SaveBotMemory(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionArchiveTasks, func(ctx context.Context, th *taskhub.Manager, req protocol.ArchiveTasksRequest) (*protocol.ArchiveTasksResponse, error) {
		return th.ArchiveTasks(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionCreateTaskGroup, func(ctx context.Context, th *taskhub.Manager, req protocol.CreateTaskGroupRequest) (*protocol.TaskGroupSummary, error) {
		return th.CreateTaskGroup(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionApproveTaskGroup, func(ctx context.Context, th *taskhub.Manager, req protocol.ApproveTaskGroupRequest) (*protocol.TaskGroupSummary, error) {
		if _, rpcErr := requireField(req.TaskGroupID, "task_group_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.ApproveTaskGroup(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionUpdateTaskGroup, func(ctx context.Context, th *taskhub.Manager, req protocol.UpdateTaskGroupRequest) (*protocol.TaskGroupSummary, error) {
		if _, rpcErr := requireField(req.TaskGroupID, "task_group_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.UpdateTaskGroup(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionCancelTaskGroup, func(ctx context.Context, th *taskhub.Manager, req protocol.CancelTaskGroupRequest) (*protocol.TaskGroupSummary, error) {
		if _, rpcErr := requireField(req.TaskGroupID, "task_group_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.CancelTaskGroup(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionArchiveTaskGroup, func(ctx context.Context, th *taskhub.Manager, req protocol.ArchiveTaskGroupRequest) (*protocol.TaskGroupSummary, error) {
		if _, rpcErr := requireField(req.TaskGroupID, "task_group_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.ArchiveTaskGroup(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionStartTaskHubDraft, func(ctx context.Context, th *taskhub.Manager, req protocol.StartTaskHubDraftRequest) (*protocol.StartTaskHubDraftResponse, error) {
		if d.guard != nil {
			if rpcErr := d.guard.ValidateEffort(req.Effort); rpcErr != nil {
				return nil, rpcErr
			}
			cli := strings.TrimSpace(req.CLI)
			scopeRoot := strings.TrimSpace(req.ScopeRoot)
			if cli != "" {
				if rpcErr := d.guard.ValidateCLIAndPath(cli, ""); rpcErr != nil {
					return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
				}
				if rpcErr := d.guard.ValidateModel(cli, strings.TrimSpace(req.Model)); rpcErr != nil {
					return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
				}
			}
			if scopeRoot != "" {
				if rpcErr := d.guard.ValidateCLIAndPath("", scopeRoot); rpcErr != nil {
					return nil, rpcErr
				}
			}
		}
		return th.StartTaskHubDraft(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionCancelTaskHubDraft, func(ctx context.Context, th *taskhub.Manager, req protocol.CancelTaskHubDraftRequest) (*protocol.CancelTaskHubDraftResponse, error) {
		id, rpcErr := requireField(req.JobID, "job_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.CancelTaskHubDraft(ctx, id)
	})
	registerTaskHubWrite(d, tc, protocol.ActionRetryTaskHubDraft, func(ctx context.Context, th *taskhub.Manager, req protocol.RetryTaskHubDraftRequest) (*protocol.RetryTaskHubDraftResponse, error) {
		if _, rpcErr := requireField(req.JobID, "job_id"); rpcErr != nil {
			return nil, rpcErr
		}
		if d.guard != nil {
			if req.Effort != nil {
				if rpcErr := d.guard.ValidateEffort(*req.Effort); rpcErr != nil {
					return nil, rpcErr
				}
			}
			if cli := strings.TrimSpace(req.CLI); cli != "" {
				if rpcErr := d.guard.ValidateCLIAndPath(cli, ""); rpcErr != nil {
					return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
				}
				if req.Model != nil {
					if rpcErr := d.guard.ValidateModel(cli, strings.TrimSpace(*req.Model)); rpcErr != nil {
						return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
					}
				}
			}
		}
		return th.RetryTaskHubDraft(ctx, req)
	})
	registerTaskHubWrite(d, tc, protocol.ActionApplyTaskHubDraft, func(ctx context.Context, th *taskhub.Manager, req protocol.ApplyTaskHubDraftRequest) (*protocol.ApplyTaskHubDraftResponse, error) {
		if _, rpcErr := requireField(req.JobID, "job_id"); rpcErr != nil {
			return nil, rpcErr
		}
		return th.ApplyTaskHubDraft(ctx, req, "owner")
	})
	registerTaskHubWrite(d, tc, protocol.ActionDismissTaskHubDraft, func(ctx context.Context, th *taskhub.Manager, req protocol.DismissTaskHubDraftRequest) (*protocol.DismissTaskHubDraftResponse, error) {
		id, rpcErr := requireField(req.JobID, "job_id")
		if rpcErr != nil {
			return nil, rpcErr
		}
		return th.DismissTaskHubDraft(ctx, id)
	})
}
