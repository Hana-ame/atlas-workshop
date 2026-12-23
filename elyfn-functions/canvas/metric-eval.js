/**
 * @file elyfn-functions/canvas/metric-eval.js
 * @description 高频可安装 /fn 组件（PUT /fn/canvas/metric-eval.js, POST /fn/canvas/metric-eval）
 * 指标阈值评估、趋势计算与告警级别判定（配套声明式卡片 decl-metric-monitor）。
 */

module.exports = {
  main: async (input = {}) => {
    const vars = input.vars && typeof input.vars === 'object' ? { ...input.vars } : {};
    const value = Number(input.value ?? vars.value);
    const prevValue = vars.prevValue !== undefined ? Number(vars.prevValue) : null;
    const warnThreshold = Number(input.warnThreshold ?? vars.warnThreshold ?? 80);
    const critThreshold = Number(input.critThreshold ?? vars.critThreshold ?? 95);

    if (!Number.isFinite(value)) {
      return {
        ok: false,
        error: 'metric-eval 需要合法数值 value',
        updatedVars: vars,
      };
    }

    let level = 'ok';
    if (value >= critThreshold) {
      level = 'critical';
    } else if (value >= warnThreshold) {
      level = 'warn';
    }

    const delta = prevValue !== null && Number.isFinite(prevValue) ? Number((value - prevValue).toFixed(4)) : 0;
    const trend = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';

    return {
      ok: true,
      level,
      updatedVars: {
        ...vars,
        value,
        prevValue: value,
        delta,
        trend,
        alertLevel: level,
      },
    };
  },

  testCases: [
    {
      input: { vars: { value: 96, prevValue: 82, warnThreshold: 80, critThreshold: 95 } },
      expected: {
        ok: true,
        level: 'critical',
        updatedVars: {
          value: 96,
          prevValue: 96,
          warnThreshold: 80,
          critThreshold: 95,
          delta: 14,
          trend: 'up',
          alertLevel: 'critical',
        },
      },
    },
  ],
};
