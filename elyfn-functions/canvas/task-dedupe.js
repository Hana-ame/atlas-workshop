/**
 * @file elyfn-functions/canvas/task-dedupe.js
 * @description 高频可安装 /fn 组件（PUT /fn/canvas/task-dedupe.js, POST /fn/canvas/task-dedupe）
 * 待办任务列表合并、按标题去重与完成率统计（替代画布内联待办记忆脚本）。
 */

function normalizeTask(item) {
  if (typeof item === 'string') {
    const t = item.trim();
    return t ? { title: t, done: false } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const title = String(item.title ?? item.text ?? '').trim();
  if (!title) return null;
  return {
    title,
    done: Boolean(item.done),
  };
}

module.exports = {
  main: async (input = {}) => {
    const vars = input.vars && typeof input.vars === 'object' ? { ...input.vars } : {};
    const existing = Array.isArray(vars.tasks) ? vars.tasks : [];
    const incoming = Array.isArray(input.incoming)
      ? input.incoming
      : Array.isArray(vars.incoming)
        ? vars.incoming
        : [];

    const byKey = new Map();
    for (const raw of [...existing, ...incoming]) {
      const task = normalizeTask(raw);
      if (!task) continue;
      const key = task.title.toLowerCase();
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, task);
      } else {
        byKey.set(key, { title: prev.title, done: prev.done || task.done });
      }
    }

    const tasks = Array.from(byKey.values());
    const doneCount = tasks.filter((t) => t.done).length;
    const pendingCount = tasks.length - doneCount;

    return {
      ok: true,
      tasks,
      stats: { total: tasks.length, done: doneCount, pending: pendingCount },
      updatedVars: {
        ...vars,
        tasks,
        incoming: [],
        doneCount,
        pendingCount,
      },
    };
  },

  testCases: [
    {
      input: {
        vars: { tasks: [{ title: '联调 /fn', done: false }] },
        incoming: [{ title: '联调 /fn', done: true }, '整理部署手册'],
      },
      expected: {
        ok: true,
        tasks: [
          { title: '联调 /fn', done: true },
          { title: '整理部署手册', done: false },
        ],
        stats: { total: 2, done: 1, pending: 1 },
        updatedVars: {
          tasks: [
            { title: '联调 /fn', done: true },
            { title: '整理部署手册', done: false },
          ],
          incoming: [],
          doneCount: 1,
          pendingCount: 1,
        },
      },
    },
  ],
};
