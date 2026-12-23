/**
 * @file elyfn-functions/canvas/json-transform.js
 * @description 高频可安装 /fn 组件（PUT /fn/canvas/json-transform.js, POST /fn/canvas/json-transform）
 * 通用结构化数据提取、过滤与聚合（替代画布内零散的数据处理内联脚本）。
 */

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

function getByPath(obj, pathStr) {
  if (!pathStr) return obj;
  const parts = String(pathStr).split('.').filter(Boolean);
  let cur = obj;
  for (const seg of parts) {
    if (FORBIDDEN.has(seg) || cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

module.exports = {
  main: async (input = {}) => {
    const vars = input.vars && typeof input.vars === 'object' ? { ...input.vars } : {};
    const source = input.data ?? vars.data ?? input.upstreamOutputs ?? {};
    const extractPath = String(input.path ?? vars.path ?? '').trim();
    const filterKey = String(input.filterKey ?? vars.filterKey ?? '').trim();
    const filterEquals = input.filterEquals ?? vars.filterEquals;
    const sumKey = String(input.sumKey ?? vars.sumKey ?? '').trim();

    let result = getByPath(source, extractPath);
    if (Array.isArray(result) && filterKey) {
      result = result.filter((item) => getByPath(item, filterKey) === filterEquals);
    }

    const summary = {};
    if (Array.isArray(result)) {
      summary.count = result.length;
      if (sumKey) {
        summary.sum = result.reduce((acc, item) => {
          const n = Number(getByPath(item, sumKey));
          return Number.isFinite(n) ? acc + n : acc;
        }, 0);
      }
    }

    return {
      ok: true,
      result,
      summary,
      updatedVars: {
        ...vars,
        transformed: result,
        transformSummary: summary,
      },
    };
  },

  testCases: [
    {
      input: {
        data: {
          items: [
            { status: 'open', cost: 10 },
            { status: 'closed', cost: 50 },
            { status: 'open', cost: 25 },
          ],
        },
        path: 'items',
        filterKey: 'status',
        filterEquals: 'open',
        sumKey: 'cost',
      },
      expected: {
        ok: true,
        result: [
          { status: 'open', cost: 10 },
          { status: 'open', cost: 25 },
        ],
        summary: { count: 2, sum: 35 },
        updatedVars: {
          transformed: [
            { status: 'open', cost: 10 },
            { status: 'open', cost: 25 },
          ],
          transformSummary: { count: 2, sum: 35 },
        },
      },
    },
  ],
};
