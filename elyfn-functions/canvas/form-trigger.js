/**
 * @file elyfn-functions/canvas/form-trigger.js
 * @description 高频可安装 /fn 组件（PUT /fn/canvas/form-trigger.js, POST /fn/canvas/form-trigger）
 * 表单字段校验、去空格归一化与结构化载荷拼装（配套声明式卡片 decl-form-trigger）。
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function sanitizeRecord(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

module.exports = {
  main: async (input = {}) => {
    const vars = sanitizeRecord(input.vars || input);
    const required = Array.isArray(input.required)
      ? input.required.map(String)
      : Array.isArray(vars.required)
        ? vars.required.map(String)
        : ['title'];

    const missing = [];
    for (const key of required) {
      const val = vars[key];
      if (val === undefined || val === null || String(val).trim() === '') {
        missing.push(key);
      }
    }

    if (missing.length > 0) {
      return {
        ok: false,
        error: `缺少必填字段: ${missing.join(', ')}`,
        updatedVars: {
          ...vars,
          formValid: false,
          formError: `缺少必填字段: ${missing.join(', ')}`,
        },
      };
    }

    const submittedAt = Number(input.now) || Date.now();
    return {
      ok: true,
      updatedVars: {
        ...vars,
        formValid: true,
        formError: '',
        submittedAt,
        status: 'submitted',
      },
      payload: {
        nodeId: input.nodeId || null,
        data: vars,
        submittedAt,
      },
    };
  },

  testCases: [
    {
      input: { vars: { title: '  发布 v161  ', owner: 'alice' }, required: ['title', 'owner'], now: 1700000000000 },
      expected: {
        ok: true,
        updatedVars: {
          title: '发布 v161',
          owner: 'alice',
          formValid: true,
          formError: '',
          submittedAt: 1700000000000,
          status: 'submitted',
        },
        payload: {
          nodeId: null,
          data: { title: '发布 v161', owner: 'alice' },
          submittedAt: 1700000000000,
        },
      },
    },
    {
      input: { vars: { title: '' }, required: ['title'] },
      expected: {
        ok: false,
        error: '缺少必填字段: title',
        updatedVars: {
          title: '',
          formValid: false,
          formError: '缺少必填字段: title',
        },
      },
    },
  ],
};
