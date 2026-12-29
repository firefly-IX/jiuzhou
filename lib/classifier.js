// classifier.js — 任务归属（impl §3.2，消息解析 V1）：派活/工具参数/验收关闭/打回/无信号审计。
// 不改 dsh-master 任何文件；事件先记入账本 block_events，调用方据此触发清理。
import { refOf, textOfContent } from './refs.js';

const TASK_ID_RE = /\b[A-Z]{1,3}\d{3,}(?:-\d+)?\b/g;
const OUT_PATH_RE = /(?:^|[\\/])out[\\/]([A-Za-z0-9_-]+)[\\/]/;

export function extractTaskId(text) {
  if (!text) return null;
  const s = String(text);
  const pathHit = OUT_PATH_RE.exec(s);
  if (pathHit) {
    const m = /^[A-Z]{1,3}\d{3,}(?:-\d+)?$/.exec(pathHit[1]);
    if (m) return pathHit[1];
  }
  const hits = s.match(TASK_ID_RE);
  return hits && hits.length > 0 ? hits[0] : null;
}

export function toolCallsOf(msg) {
  const out = [];
  const m = msg || {};
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const fn = tc?.function || tc;
      if (fn && typeof fn.name === 'string') {
        out.push({ name: fn.name, args: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) });
      }
    }
  }
  if (m.function_call && typeof m.function_call.name === 'string') {
    out.push({ name: m.function_call.name, args: typeof m.function_call.arguments === 'string' ? m.function_call.arguments : JSON.stringify(m.function_call.arguments ?? {}) });
  }
  if (typeof m.name === 'string' && m.name) {
    const args = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    out.push({ name: m.name, args });
  }
  return out;
}

export function parseArgs(argsText) {
  try {
    const o = JSON.parse(argsText);
    return o && typeof o === 'object' ? o : {};
  } catch {
    const o = {};
    const tm = /["']?task["']?\s*[:=：]\s*["']?([A-Za-z0-9_-]+)/.exec(argsText);
    if (tm) o.task = tm[1];
    const sm = /["']?state["']?\s*[:=：]\s*["']?([^\s"',}]+)/.exec(argsText);
    if (sm) o.state = sm[1];
    return o;
  }
}

// T010/D3：任务控制消息判定边界（可解释）——
// 只有「明确的控制消息」才允许触发 task_started / task_closed / task_reopened：
//   1) role === 'user'（工具调用 master_report 另按 tool-param 处理）；
//   2) 整条文本长度 ≤ CONTROL_MAX_CHARS（真实派活/验收消息 < 4000 字；长记忆/长粘贴正文不判控制）；
//   3) 命令关键词必须位于「指令位」：行首（允许 [dsh-master 消息 ...] 信封前缀、Txxx · 任务前缀与前导空白），
//      不允许 markdown 列表/引用（如 "- 验收："、"…派活：…" 正文）等装饰；
//   4) 命令关键词所在的命令行位于消息前 CONTROL_WINDOW_CHARS 字符内；
//   5) 任务号只从该命令行文本解析（其次回退 state.currentTask），不从正文/标题扫描；
//   6) 取消全文散落匹配（如正文里的「验收通过」、正文里的「派活：」不再触发事件）。
const CONTROL_MAX_CHARS = 4000;
const CONTROL_WINDOW_CHARS = 600;
const CONTROL_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:(?:[A-Z]{1,3}\d{3,}(?:-\d+)?)[ \t]*[·•][ \t]*)?(派活|验收|打回|退回|返工)\s*[：:]([^\n]*)/gm;
const TASK_BOOK_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?任务书\s*[：:]([^\n]*)/gm;
const TASK_END_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?任务到此结束([^\n]*)/gm;

function findControlLine(re, text) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > CONTROL_WINDOW_CHARS) return null;
    return m;
  }
  return null;
}

// 单条消息分类（纯函数，不落账）。
// state = { currentTask }；返回 { taskId, event, attribution, statePatch }
export function classifyMessage(msg, state = {}) {
  const text = typeof msg?.content === 'string' ? msg.content : textOfContent(msg?.content);
  const calls = toolCallsOf(msg);
  const isUser = msg?.role === 'user' || msg?.role === undefined;
  const controlOk = isUser && text.length <= CONTROL_MAX_CHARS;

  // 1) 派活（新任务）：控制位「派活：Txxx…」
  if (controlOk) {
    const dispatch = findControlLine(CONTROL_LINE_RE, text);
    if (dispatch && dispatch[1] === '派活') {
      const taskId = extractTaskId(dispatch[2] || '') || state.currentTask || null;
      if (taskId) {
        return { taskId, event: 'task_started', attribution: 'dispatch', statePatch: { currentTask: taskId } };
      }
    }
    const book = findControlLine(TASK_BOOK_LINE_RE, text);
    if (book) {
      const taskId = extractTaskId(book[1] || '') || null;
      if (taskId) {
        return { taskId, event: 'task_started', attribution: 'dispatch', statePatch: { currentTask: taskId } };
      }
    }
  }

  // 2) master_report 工具调用（task 参数归属；state=完成 只记事件不立即清）
  const reportCall = calls.find((c) => c.name === 'master_report');
  if (reportCall) {
    const args = parseArgs(reportCall.args);
    const taskId = (typeof args.task === 'string' && args.task) || state.currentTask || null;
    return {
      taskId,
      event: 'task_report',
      attribution: taskId ? 'tool-param' : 'unassigned',
      reportState: typeof args.state === 'string' ? args.state : null,
      statePatch: taskId ? { currentTask: taskId } : {},
    };
  }

  // 3) 验收 / 打回 / 退回 / 返工 / 任务到此结束：只认控制位命令行
  if (controlOk) {
    const line = findControlLine(CONTROL_LINE_RE, text);
    if (line) {
      const kind = line[1];
      const rest = line[2] || '';
      const taskId = extractTaskId(rest) || state.currentTask || null;
      if (taskId) {
        if (kind === '验收') {
          if (/(打回|退回|返工)/.test(rest)) {
            return { taskId, event: 'task_reopened', attribution: 'message-parse', statePatch: { currentTask: taskId } };
          }
          if (/通过|完成/.test(rest)) {
            return { taskId, event: 'task_closed', attribution: 'message-parse', statePatch: { currentTask: null } };
          }
        } else if (kind === '打回' || kind === '退回' || kind === '返工') {
          return { taskId, event: 'task_reopened', attribution: 'message-parse', statePatch: { currentTask: taskId } };
        } else if (kind === '派活') {
          return { taskId, event: 'task_started', attribution: 'dispatch', statePatch: { currentTask: taskId } };
        }
      }
    }
    const endLine = findControlLine(TASK_END_LINE_RE, text);
    if (endLine) {
      const taskId = extractTaskId(endLine[1] || '') || state.currentTask || null;
      if (taskId) {
        return { taskId, event: 'task_closed', attribution: 'message-parse', statePatch: { currentTask: null } };
      }
    }
  }

  // 4) 同会话继承当前任务
  if (state.currentTask) {
    return { taskId: state.currentTask, event: null, attribution: 'inherited', statePatch: {} };
  }
  return { taskId: null, event: null, attribution: 'unassigned', statePatch: {} };
}

export function currentTaskOf(ledger, sessionId) {
  const links = ledger.listTaskLinksBySession(sessionId);
  for (let i = links.length - 1; i >= 0; i--) {
    if (links[i].state === 'open' || links[i].state === 'reopened') return links[i].taskId;
  }
  return null;
}

function recordEvent(ledger, sessionId, blockId, type, payload, now) {
  ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, blockId, type, JSON.stringify(payload), now);
}

// 归因 + 落账；返回本次新识别的事件列表（调用方据此触发 cleaner）。
export function attributeMessages({ sessionId, messages, ledger, now = Date.now() }) {
  ledger.ensureSession(sessionId);
  // 幂等 ingest：调用方（intercept）已 ingest 过也不重复；这里兜底测试/直接调用。
  ledger.ingestMessages(sessionId, messages);
  const state = { currentTask: currentTaskOf(ledger, sessionId) };
  const events = [];
  let processed = 0;
  let unassigned = 0;
  for (const msg of messages) {
    const ref = refOf(msg);
    const existing = ledger.messageByRef(sessionId, ref);
    if (existing && (existing.taskId !== null || existing.attribution !== null)) {
      // T016 隔离：已归因消息幂等跳过，不把 state.currentTask 拨回历史消息的任务
      // （重放旧消息时旧 dispatch/验收 不能把当前任务从 T2 拉回已关闭的 T1）。
      continue;
    }
    const c = classifyMessage(msg, state);
    processed += 1;
    if (c.statePatch && 'currentTask' in c.statePatch) state.currentTask = c.statePatch.currentTask;
    ledger.setMessageTask(sessionId, ref, c.taskId, c.attribution);
    if (c.event) {
      const payload = { taskId: c.taskId, ref, attribution: c.attribution };
      if (c.reportState) payload.state = c.reportState;
      recordEvent(ledger, sessionId, null, c.event, payload, now);
      events.push({ event: c.event, taskId: c.taskId, ref, attribution: c.attribution, state: c.reportState ?? null });
      if (c.taskId) {
        const cur = ledger.getTaskLink(sessionId, c.taskId);
        if (c.event === 'task_started') {
          ledger.setTaskLink(sessionId, c.taskId, { firstRef: cur?.firstRef ?? ref, lastRef: ref, state: cur?.state === 'reopened' ? 'reopened' : 'open' });
        } else if (c.event === 'task_report') {
          ledger.setTaskLink(sessionId, c.taskId, { firstRef: cur?.firstRef ?? ref, lastRef: ref, state: cur?.state ?? 'open' });
        } else if (c.event === 'task_closed') {
          ledger.setTaskLink(sessionId, c.taskId, { firstRef: cur?.firstRef ?? ref, lastRef: ref, state: 'closed' });
          // T016 隔离：关闭当前任务后按账本重算当前任务（若有其他 open/reopened 任务则继续继承它们，而不是变成 unassigned）。
          state.currentTask = currentTaskOf(ledger, sessionId);
        } else if (c.event === 'task_reopened') {
          ledger.setTaskLink(sessionId, c.taskId, { firstRef: cur?.firstRef ?? ref, lastRef: ref, state: 'reopened' });
        }
      }
    } else if (c.taskId) {
      const cur = ledger.getTaskLink(sessionId, c.taskId);
      if (cur) ledger.setTaskLink(sessionId, c.taskId, { lastRef: ref });
    } else {
      unassigned += 1;
      recordEvent(ledger, sessionId, null, 'unassigned', { ref }, now);
    }
  }
  if (unassigned > 0) {
    const prev = Number(ledger.getAccount(sessionId, 'unassigned_count') ?? 0);
    ledger.setAccount(sessionId, 'unassigned_count', prev + unassigned);
  }
  return { processed, unassigned, events, currentTask: state.currentTask };
}
