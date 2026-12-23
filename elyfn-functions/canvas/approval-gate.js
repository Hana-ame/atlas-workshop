/**
 * @file elyfn-functions/canvas/approval-gate.js
 * @description 高频可安装 /fn 组件（PUT /fn/canvas/approval-gate.js, POST /fn/canvas/approval-gate）
 * 审批流状态裁决与审计轨迹记录（配套声明式卡片 decl-approval-gate）。
 */

module.exports = {
  main: async (input = {}) => {
    const vars = input.vars && typeof input.vars === 'object' ? { ...input.vars } : {};
    const actionRaw =
      input.action ??
      (input.trigger && input.trigger.kind === 'click' ? input.trigger.buttonId : undefined) ??
      vars.decision ??
      '';
    const action = String(actionRaw).trim().toLowerCase();
    const reviewer = String(input.actor || vars.reviewer || 'anonymous').trim();
    const comment = String(input.comment ?? vars.comment ?? '').trim();
    const ts = Number(input.now) || Date.now();

    let decision = 'pending';
    if (action === 'approve' || action === 'approved' || action === 'pass') {
      decision = 'approved';
    } else if (action === 'reject' || action === 'rejected' || action === 'deny') {
      decision = 'rejected';
    } else if (action === 'reset') {
      decision = 'pending';
    } else {
      return {
        ok: false,
        error: `未知审批动作: ${action || '(空)'}（仅支持 approve / reject / reset）`,
        updatedVars: vars,
      };
    }

    const prevLog = Array.isArray(vars.auditLog) ? vars.auditLog : [];
    const entry = { decision, reviewer, comment, ts };
    const auditLog = [...prevLog.slice(-19), entry];

    return {
      ok: true,
      decision,
      updatedVars: {
        ...vars,
        decision,
        status: decision,
        reviewer,
        reviewedAt: ts,
        auditLog,
      },
    };
  },

  testCases: [
    {
      input: { action: 'approve', actor: 'alice', comment: 'LGTM', now: 1700000001000, vars: {} },
      expected: {
        ok: true,
        decision: 'approved',
        updatedVars: {
          decision: 'approved',
          status: 'approved',
          reviewer: 'alice',
          reviewedAt: 1700000001000,
          auditLog: [{ decision: 'approved', reviewer: 'alice', comment: 'LGTM', ts: 1700000001000 }],
        },
      },
    },
  ],
};
