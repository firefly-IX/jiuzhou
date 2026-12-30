// tasksource.js — T017 双模式任务/非任务分辨：TaskSource 抽象 + BuiltinTaskSource（自带规则/特征）+ MasterTaskSource（插槽/JSONL）。
// 约束：生命周期事件（task_started/report/closed/reopened/cancelled）只能由 T0 master 或 T1 控制位/任务书/master_report 触发；
// 特征分数只用于归属与切块（class key task:<id>/nontask/unassigned），阈值不能单独触发关闭/清理。
import { existsSync } from 'node:fs';
import { refOf, textOfContent } from './refs.js';
import { extractTaskId, toolCallsOf, parseArgs, currentTaskOf } from './classifier.js';
import { consumeTaskEvents } from './events.js';
import { sanitizeErrorMessage } from './sanitize.js';

export const TASK_SOURCE_API_VERSION = 1;
export const TASK_EVENTS = Object.freeze(['task_started', 'task_report', 'task_closed', 'task_reopened', 'task_cancelled']);
const EVENT_SET = new Set(TASK_EVENTS);

const CONTROL_MAX_CHARS = 4000;
const CONTROL_WINDOW_CHARS = 600;
const CONTROL_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:(?:[A-Z]{1,3}\d{3,}(?:-\d+)?)[ \t]*[·•][ \t]*)?(派活|验收|打回|退回|返工)\s*[：:]([^\n]*)/gm;
const CONTROL_CANCEL_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:(?:[A-Z]{1,3}\d{3,}(?:-\d+)?)[ \t]*[·•][ \t]*)?(取消|暂停|撤回)\s*[：:]([^\n]*)/gm;
const TASK_BOOK_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?任务书\s*[：:]([^\n]*)/gm;
const TASK_END_LINE_RE = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?任务到此结束([^\n]*)/gm;
const SHORT_CONFIRM_RE = /^(好|好的|可以|行|行吧|ok|OK|嗯|嗯嗯|收到)[。.!！~～\s]*$/;
const AGENT_READY_RE = /(就绪|等待验收|等验收|待验收)/;
const OUT_PATH_RE = /(?:^|[\\/])out[\\/]([A-Za-z0-9_-]+)[\\/]/;

function findControl(re, text) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > CONTROL_WINDOW_CHARS) return null;
    return m;
  }
  return null;
}

// 去掉围栏代码块与引用块行：引用/转述里的控制词不是指令位（否决项）。
function stripQuoted(text) {
  let s = String(text).replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/~~~[\s\S]*?~~~/g, ' ');
  s = s.split('\n').map((l) => (/^[ \t]*>/.test(l) ? '' : l)).join('\n');
  return s;
}

const EXCLUDE_RULES = [
  { id: 'source:system-role', test: (m) => m?.role === 'system' || m?.role === 'developer' },
  { id: 'source:context-pack', test: (m, t) => t.startsWith('[context-pack ·') },
  { id: 'source:system-reminder', test: (m, t) => /^\[?<system-reminder/i.test(t) || t.includes('<system-reminder>') },
  { id: 'source:memsearch', test: (m, t) => /^\[memsearch\]/i.test(t) },
  { id: 'source:master-prequel', test: (m, t) => /^\[dsh-master (前情提醒|相关前情)/.test(t) },
  { id: 'source:time-reminder', test: (m, t) => /^Time sampled while preparing turn/i.test(t) || /^当前时间\s*[：:]/i.test(t) },
  { id: 'source:patrol', test: (m, t) => /^(定时巡检|巡检消息)/.test(t) || (t.includes('定时巡检消息') && t.length < 4000) },
  { id: 'source:compressed-summary', test: (m, t) => /^\[(?:compressed|summary|压缩摘要)\b/i.test(t) },
];

export function detectSourceFilter(msg) {
  const text = textOfContent(msg?.content);
  for (const r of EXCLUDE_RULES) {
    if (r.test(msg, text)) return { excluded: true, ruleId: r.id, text };
  }
  return { excluded: false, ruleId: null, text };
}

export function classKeyOfDecision(d) {
  if (d && d.kind === 'task' && d.taskId) return `task:${d.taskId}`;
  return d && d.kind === 'unassigned' ? 'unassigned' : 'nontask';
}

// 账本 messages 行 → class key（gate/tools 切块用）。
export function classKeyOfMessageRow(row) {
  if (!row) return 'nontask';
  if (row.taskId) return `task:${row.taskId}`;
  const a = typeof row.attribution === 'string' ? row.attribution : '';
  if (a === 'unassigned' || a === 'weak' || a.startsWith('unassigned')) return 'unassigned';
  return 'nontask';
}

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

// 特征打分（0–100 原始分；band 映射到任务书置信度区间）。
export function scoreBuiltinFeatures(msg, text, stripped) {
  const ruleIds = [];
  const reasons = [];
  let score = 0;
  const agentSide = msg?.role === 'assistant' || msg?.role === 'tool' || msg?.role === 'function';
  const taskId = extractTaskId(stripped);
  if (taskId) { score += 15; ruleIds.push('strong:task-id'); reasons.push(`task id ${taskId}`); }
  if (OUT_PATH_RE.test(stripped)) { score += 20; ruleIds.push('strong:out-path'); reasons.push('out/<Txxx>/ path'); }
  if (/^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:[A-Z]{1,3}\d{3,}(?:-\d+)?[ \t]*[·•]|G\d+\b)/m.test(stripped)) {
    score += 15; ruleIds.push('strong:task-prefix-or-gate'); reasons.push('task prefix / gate marker');
  }
  if (/任务书\s*[：:]/.test(stripped)) { score += 15; ruleIds.push('strong:task-book'); reasons.push('任务书 line'); }
  if (/(交付物|产物|验收标准|目标|要求|claim)/.test(stripped)) { score += 10; ruleIds.push('strong:deliverable'); reasons.push('deliverable / requirement words'); }

  if (/(帮我|麻烦|请你|需要你|把.{1,30}改成|实现|重构|修复|修改|排查|调研|测试|部署|发布|提交|推送|编写|撰写|检查)/.test(stripped)) {
    score += 20; ruleIds.push('directive:imperative'); reasons.push('imperative directive word');
  }
  if (/(派活|验收|打回|退回|返工|任务到此结束)/.test(stripped)) { score += 10; ruleIds.push('directive:task-word'); reasons.push('task control word (non-control position)'); }
  if (/[?？]\s*$/.test(stripped) || /(为什么|怎么|如何|吗|呢|什么|能不能解释|讨论)/.test(stripped)) {
    score -= 15; ruleIds.push('nontask:question'); reasons.push('question / discussion');
  }
  if (/(你好|谢谢|哈哈|在吗|早上好|晚上好|天气|无聊|聊聊天)/.test(stripped)) {
    score -= 25; ruleIds.push('nontask:smalltalk'); reasons.push('small talk');
  }
  if (agentSide || /(已产出|已修复|已提交|已推送|测试通过|全绿|就绪|等待验收|回报|产物路径|阻塞|回滚)/.test(stripped)) {
    score += 5; ruleIds.push('agent:weak'); reasons.push('agent side / weak status word');
  }
  const calls = toolCallsOf(msg);
  if (calls.some((c) => /^(write|edit|apply_patch|patch|bash|pwsh|shell|run|exec|test|build|install|commit|push|deploy|diff)/i.test(c.name))
    || /(运行|执行).{0,20}(命令|测试|脚本)|npm test|git (?:commit|push)|diff\b|日志/.test(stripped)) {
    score += 15; ruleIds.push('behavior:tool-or-command'); reasons.push('tool / command / diff evidence');
  }

  // 否决项（一票否决：绝不触发事件；打分压到低档）
  let veto = null;
  const originalText = String(text);
  const hasControlInOriginal = /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:(?:[A-Z]{1,3}\d{3,}(?:-\d+)?)[ \t]*[·•][ \t]*)?(派活|验收|打回|退回|返工|取消|暂停|撤回|任务书|任务到此结束)\s*[：:]?/m.test(originalText);
  const hasControlInStripped = stripped !== originalText && /^[ \t]*(?:\[[^\]\n]{0,200}\][ \t]*)?(?:(?:[A-Z]{1,3}\d{3,}(?:-\d+)?)[ \t]*[·•][ \t]*)?(派活|验收|打回|退回|返工|取消|暂停|撤回|任务书|任务到此结束)\s*[：:]?/m.test(stripped);
  if (originalText.length > CONTROL_MAX_CHARS) { veto = 'veto:long-text'; }
  else if (hasControlInOriginal && !hasControlInStripped) { veto = 'veto:quoted-control'; }
  else if (/(不是任务|不要|不用|别|算了|取消|停止|结束)/.test(stripped)) { veto = 'veto:negation'; }
  else if (/(规则|分类器|讨论一下|举例|示例|例如|假设).{0,12}(任务|派活|验收|任务号)/.test(stripped)) { veto = 'veto:meta'; }
  if (veto) {
    ruleIds.push(veto); reasons.push(`veto ${veto}`);
    score = Math.min(score, 20);
  }
  return { raw: clamp(score, 0, 100), taskId, ruleIds, reasons, veto };
}

// 映射到任务书置信度区间：T2 75–90 / T3 50–75 / T4 20–50 / T5 0–20（T1 控制位另给 95–100，T0 master=100）。
export function bandConfidence(raw) {
  if (raw >= 75) return clamp(raw, 75, 90);
  if (raw >= 50) return clamp(raw, 50, 75);
  if (raw >= 20) return clamp(raw, 20, 50);
  return clamp(raw, 0, 20);
}

function parseControl(msg, text, stripped, state) {
  if (!msg || msg?.role !== 'user') return null;
  if (text.length > CONTROL_MAX_CHARS) return null;
  // 引用/代码块里的控制词不算指令位
  const effective = stripped;
  const line = findControl(CONTROL_LINE_RE, effective);
  if (line) {
    const kind = line[1];
    const rest = line[2] || '';
    const taskId = extractTaskId(rest) || state.currentTask || null;
    if (!taskId) return null;
    if (kind === '派活') return { event: 'task_started', taskId, attribution: 'dispatch', ruleId: 'T1:control-dispatch' };
    if (kind === '验收') {
      if (/(打回|退回|返工)/.test(rest)) return { event: 'task_reopened', taskId, attribution: 'message-parse', ruleId: 'T1:control-accept-reopen' };
      if (/通过|完成/.test(rest)) return { event: 'task_closed', taskId, attribution: 'message-parse', ruleId: 'T1:control-accept-close' };
    } else if (kind === '打回' || kind === '退回' || kind === '返工') {
      return { event: 'task_reopened', taskId, attribution: 'message-parse', ruleId: 'T1:control-reopen' };
    }
    return null;
  }
  const cancel = findControl(CONTROL_CANCEL_RE, effective);
  if (cancel) {
    const taskId = extractTaskId(cancel[2] || '') || state.currentTask || null;
    if (taskId) return { event: 'task_cancelled', taskId, attribution: 'message-parse', ruleId: 'T1:control-cancel' };
    return null;
  }
  const book = findControl(TASK_BOOK_LINE_RE, effective);
  if (book) {
    const taskId = extractTaskId(book[1] || '') || null;
    if (taskId) return { event: 'task_started', taskId, attribution: 'dispatch', ruleId: 'T1:task-book' };
  }
  const end = findControl(TASK_END_LINE_RE, effective);
  if (end) {
    const taskId = extractTaskId(end[1] || '') || state.currentTask || null;
    if (taskId) return { event: 'task_closed', taskId, attribution: 'message-parse', ruleId: 'T1:task-end' };
  }
  return null;
}

function isAgentReadyMessage(msg) {
  if (!msg) return null;
  const calls = toolCallsOf(msg);
  const report = calls.find((c) => c.name === 'master_report');
  if (report) {
    const args = parseArgs(report.args);
    if (typeof args.state === 'string' && /^(就绪|等待验收|待验收)$/.test(args.state.trim())) return true;
  }
  if (msg.role === 'assistant') {
    const t = textOfContent(msg.content);
    return AGENT_READY_RE.test(t);
  }
  if (msg.role === 'tool' || msg.role === 'function') {
    const t = textOfContent(msg.content);
    return AGENT_READY_RE.test(t);
  }
  return null;
}

export class BuiltinTaskSource {
  constructor() { this.name = 'builtin'; this.apiVersion = TASK_SOURCE_API_VERSION; }
  ready() { return true; }
  // 纯分类（不落账）。state: {currentTask, skipRefs:Set, taskLinks}
  classify({ sessionId, messages, state = {}, now = Date.now() } = {}) {
    const skip = state.skipRefs instanceof Set ? state.skipRefs : new Set(Array.isArray(state.skipRefs) ? state.skipRefs : []);
    const decisions = [];
    const events = [];
    const openSet = new Set();
    if (state.currentTask) openSet.add(state.currentTask);
    for (const l of Array.isArray(state.taskLinks) ? state.taskLinks : []) {
      if (l && (l.state === 'open' || l.state === 'reopened')) openSet.add(l.taskId);
    }
    let currentTask = state.currentTask ?? currentTaskOfLinks(state.taskLinks, openSet);
    let lastAgentReady = false;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      const ref = refOf(msg);
      const isUser = msg?.role === 'user';
      const readyFlag = isAgentReadyMessage(msg);
      if (readyFlag !== null) lastAgentReady = readyFlag;

      if (skip.has(ref)) {
        if (isUser) lastAgentReady = false;
        continue;
      }
      const st = { currentTask };
      const src = detectSourceFilter(msg);

      if (src.excluded) {
        decisions.push({
          ref, kind: 'nontask', taskId: null, event: null, confidence: 0,
          reasons: [`excluded source ${src.ruleId}`], ruleIds: [src.ruleId],
          attribution: 'nontask',
        });
        if (isUser) lastAgentReady = false;
        continue;
      }

      const text = src.text;
      const stripped = stripQuoted(text);

      if (isUser) {
        // T1：控制位 / 任务书 / 任务到此结束 / 取消
        const ctl = parseControl(msg, text, stripped, st);
        if (ctl) {
          const conf = ctl.ruleId === 'T1:control-dispatch' || ctl.ruleId === 'T1:task-book' ? 100 : 95;
          decisions.push({
            ref, kind: 'task', taskId: ctl.taskId, event: ctl.event, confidence: conf,
            reasons: [`T1 control: ${ctl.ruleId}`], ruleIds: [ctl.ruleId], attribution: ctl.attribution,
          });
          events.push({ event: ctl.event, taskId: ctl.taskId, ref, attribution: ctl.attribution, source: 'builtin', confidence: conf });
          applySimState(ctl.event, ctl.taskId, openSet);
          currentTask = pickCurrent(openSet);
          lastAgentReady = false;
          continue;
        }
        // T1：短确认（仅 open 任务 + 上一轮 agent 就绪/等待验收）
        if (SHORT_CONFIRM_RE.test(stripped.trim()) && currentTask && lastAgentReady) {
          const taskId = currentTask;
          const ctl = { event: 'task_closed', taskId, attribution: 'short-confirm', ruleId: 'T1:short-confirm-close' };
          decisions.push({
            ref, kind: 'task', taskId, event: 'task_closed', confidence: 90,
            reasons: ['short confirmation', 'open task', 'previous agent reported ready/awaiting acceptance'],
            ruleIds: ['T1:short-confirm-close', 'context:open-task', 'context:agent-ready'], attribution: 'short-confirm',
          });
          events.push({ event: 'task_closed', taskId, ref, attribution: 'short-confirm', source: 'builtin', confidence: 90 });
          applySimState(ctl.event, taskId, openSet);
          currentTask = pickCurrent(openSet);
          lastAgentReady = false;
          continue;
        }
        // 特征评分（不能触发生命周期事件）
        const feat = scoreBuiltinFeatures(msg, text, stripped);
        const conf = bandConfidence(feat.raw);
        let kind; let taskId; let attribution;
        if (feat.veto) { kind = 'nontask'; taskId = null; attribution = 'nontask'; }
        else if (feat.raw >= 75) {
          taskId = feat.taskId || currentTask || null;
          if (taskId) { kind = 'task'; attribution = feat.taskId ? 'classifier' : 'inherited'; }
          else { kind = 'unassigned'; attribution = 'unassigned'; }
        } else if (feat.raw >= 40) {
          if (currentTask) { kind = 'task'; taskId = currentTask; attribution = 'inherited'; }
          else { kind = 'unassigned'; taskId = null; attribution = 'unassigned'; }
        } else { kind = 'nontask'; taskId = null; attribution = 'nontask'; }
        decisions.push({
          ref, kind, taskId, event: null, confidence: conf, score: feat.raw,
          reasons: feat.reasons, ruleIds: feat.ruleIds, attribution,
        });
        if (kind === 'task' && taskId) {
          // 仅弱继承/高分归属：不改变 openSet（不凭空开启任务）
          if (!openSet.has(taskId) && feat.raw >= 75) openSet.add(taskId);
          currentTask = currentTask || taskId;
        }
        lastAgentReady = false;
        continue;
      }

      // assistant / tool / function 消息：master_report 工具调用算 T1 task_report；其余继承 open 任务或 nontask
      const calls = toolCallsOf(msg);
      const report = calls.find((c) => c.name === 'master_report');
      if (report) {
        const args = parseArgs(report.args);
        const taskId = (typeof args.task === 'string' && args.task) || currentTask || null;
        if (taskId) {
          decisions.push({
            ref, kind: 'task', taskId, event: 'task_report', confidence: 95,
            reasons: ['T1 master_report tool param'], ruleIds: ['T1:master-report-tool'], attribution: 'tool-param',
          });
          events.push({ event: 'task_report', taskId, ref, attribution: 'tool-param', source: 'builtin', confidence: 95 });
          if (!openSet.has(taskId)) openSet.add(taskId);
          currentTask = taskId;
        } else {
          decisions.push({ ref, kind: 'unassigned', taskId: null, event: null, confidence: 20, reasons: ['master_report without task'], ruleIds: ['tool:master-report-no-task'], attribution: 'unassigned' });
        }
        continue;
      }
      if (currentTask) {
        decisions.push({ ref, kind: 'task', taskId: currentTask, event: null, confidence: 60, reasons: ['agent/tool message inherits open task'], ruleIds: ['context:inherit-agent'], attribution: 'inherited' });
      } else {
        decisions.push({ ref, kind: 'nontask', taskId: null, event: null, confidence: 10, reasons: ['agent/tool message without open task'], ruleIds: ['nontask:agent'], attribution: 'nontask' });
      }
    }
    return {
      source: 'builtin', degraded: false,
      decisions, events,
      statePatch: { currentTask },
      ready: true,
    };
  }
}

function applySimState(event, taskId, openSet) {
  if (event === 'task_started' || event === 'task_reopened' || event === 'task_report') openSet.add(taskId);
  else if (event === 'task_closed' || event === 'task_cancelled') openSet.delete(taskId);
}

function pickCurrent(openSet) {
  if (openSet.size === 0) return null;
  const arr = Array.from(openSet);
  return arr[arr.length - 1];
}

function currentTaskOfLinks(taskLinks, openSet) {
  const links = Array.isArray(taskLinks) ? taskLinks : [];
  for (let i = links.length - 1; i >= 0; i--) {
    if (links[i] && (links[i].state === 'open' || links[i].state === 'reopened')) return links[i].taskId;
  }
  if (openSet && openSet.size > 0) return Array.from(openSet)[openSet.size - 1];
  return null;
}

export function readMasterSlot(globalObj = globalThis) {
  let slot;
  try { slot = globalObj?.__DSH_MASTER_TASK_SOURCE__; } catch { return { ok: false, reason: 'slot-unreadable' }; }
  if (!slot || typeof slot !== 'object') return { ok: false, reason: 'slot-missing' };
  if (slot.apiVersion !== TASK_SOURCE_API_VERSION) return { ok: false, reason: `slot-api-mismatch:${String(slot.apiVersion)}` };
  if (typeof slot.classify !== 'function') return { ok: false, reason: 'slot-classify-missing' };
  if (typeof slot.ready === 'function') {
    try { if (!slot.ready()) return { ok: false, reason: 'slot-not-ready' }; }
    catch { return { ok: false, reason: 'slot-ready-threw' }; }
  }
  return { ok: true, slot };
}

export class MasterTaskSource {
  constructor({ globalObj = globalThis } = {}) { this.name = 'master'; this.apiVersion = TASK_SOURCE_API_VERSION; this.globalObj = globalObj; }
  ready() { return readMasterSlot(this.globalObj).ok; }
  // strict=false（auto 路径由上层决定是否降级）；strict=true 不可用返回 degraded fail-closed。
  async classify({ sessionId, messages, state = {}, now = Date.now(), cfg = null, ledger = null } = {}) {
    const slotInfo = readMasterSlot(this.globalObj);
    if (slotInfo.ok) {
      try {
        const raw = await Promise.resolve(slotInfo.slot.classify({ sessionId, messages, state, now }));
        const decisions = [];
        const events = [];
        const list = Array.isArray(raw?.decisions) ? raw.decisions : [];
        for (const d of list) {
          if (!d || typeof d !== 'object') continue;
          const kind = d.kind === 'task' || d.kind === 'unassigned' ? d.kind : 'nontask';
          const rawEvent = EVENT_SET.has(d.event) ? d.event : null;
          const taskId = typeof d.taskId === 'string' && d.taskId ? d.taskId : null;
          const decision = {
            ref: typeof d.ref === 'string' ? d.ref : null,
            kind: kind === 'task' && !taskId ? 'unassigned' : kind,
            taskId, event: rawEvent,
            confidence: typeof d.confidence === 'number' ? clamp(d.confidence, 0, 100) : 100,
            score: typeof d.score === 'number' ? d.score : 100,
            reasons: Array.isArray(d.reasons) ? d.reasons.map(String) : [],
            ruleIds: Array.isArray(d.ruleIds) ? d.ruleIds.map(String) : ['T0:master-slot'],
            attribution: typeof d.attribution === 'string' ? d.attribution : 'master-slot',
          };
          decisions.push(decision);
          if (decision.event && decision.taskId) {
            events.push({ event: decision.event, taskId: decision.taskId, ref: decision.ref, attribution: decision.attribution, source: 'master', confidence: decision.confidence });
          }
        }
        for (const e of Array.isArray(raw?.events) ? raw.events : []) {
          if (!e || !EVENT_SET.has(e.event) || !e.taskId) continue;
          if (!decisions.some((d) => d.ref && d.ref === e.ref && d.event === e.event && d.taskId === e.taskId)) {
            events.push({ event: e.event, taskId: e.taskId, ref: typeof e.ref === 'string' ? e.ref : null, attribution: e.attribution || 'master-slot', source: 'master', confidence: 100 });
          }
        }
        return { source: 'master', degraded: false, decisions, events, statePatch: raw?.statePatch ?? {}, ready: true, mode: 'slot' };
      } catch (e) {
        return { source: 'master', degraded: true, decisions: [], events: [], statePatch: {}, ready: false, mode: 'slot', error: sanitizeErrorMessage(e), reason: 'slot-classify-threw' };
      }
    }
    if (slotInfo.reason !== 'slot-missing') {
      // 槽存在但版本不匹配/未就绪/不可读：不把旧版本槽当作可用 master
    }
    if (cfg?.taskEventsFile && existsSync(cfg.taskEventsFile) && ledger) {
      try {
        const res = consumeTaskEvents({ filePath: cfg.taskEventsFile, ledger, now });
        const events = [];
        const decisions = [];
        for (const ev of res.events) {
          if (!ev || !EVENT_SET.has(ev.event) || !ev.taskId) continue;
          events.push({ event: ev.event, taskId: ev.taskId, ref: null, attribution: 'master-jsonl', source: 'master', confidence: 100, state: ev.state ?? null });
          decisions.push({
            ref: null, kind: 'task', taskId: ev.taskId, event: ev.event, confidence: 100, score: 100,
            reasons: ['master jsonl event'], ruleIds: ['T0:master-jsonl'], attribution: 'master-jsonl', state: ev.state ?? null,
          });
        }
        return { source: 'master', degraded: false, decisions, events, statePatch: {}, ready: true, mode: 'jsonl' };
      } catch (e) {
        return { source: 'master', degraded: true, decisions: [], events: [], statePatch: {}, ready: false, mode: 'jsonl', error: sanitizeErrorMessage(e), reason: 'jsonl-read-failed' };
      }
    }
    return { source: 'master', degraded: true, decisions: [], events: [], statePatch: {}, ready: false, mode: 'none', reason: slotInfo.reason || 'master-unavailable' };
  }
}

export function resolveTaskSourceMode({ cfg = {}, ledger = null, sessionId = null, globalObj = globalThis } = {}) {
  const configured = cfg.taskSource === 'master' || cfg.taskSource === 'builtin' ? cfg.taskSource : 'auto';
  const slotInfo = readMasterSlot(globalObj);
  const fileOk = !!(cfg.taskEventsFile && existsSync(cfg.taskEventsFile));
  const masterMode = slotInfo.ok ? 'slot' : (fileOk ? 'jsonl' : 'none');
  const masterAvailable = masterMode !== 'none';
  if (configured === 'builtin') return { configured, source: 'builtin', degraded: false, fallback: null, reason: 'configured-builtin', masterMode, masterAvailable, failClosed: false };
  if (configured === 'master') {
    if (masterAvailable) return { configured, source: 'master', degraded: false, fallback: null, reason: masterMode === 'slot' ? 'master-slot' : 'master-jsonl', masterMode, masterAvailable, failClosed: false };
    return { configured, source: 'master', degraded: true, fallback: null, reason: slotInfo.reason || 'master-unavailable', masterMode, masterAvailable: false, failClosed: true };
  }
  if (masterAvailable) return { configured, source: 'master', degraded: false, fallback: null, reason: masterMode === 'slot' ? 'master-slot' : 'master-jsonl', masterMode, masterAvailable, failClosed: false };
  return { configured, source: 'builtin', degraded: false, fallback: 'builtin', reason: slotInfo.reason || 'master-unavailable', masterMode, masterAvailable: false, failClosed: false };
}

function recordSourceAudit(ledger, sessionId, type, payload, now) {
  try {
    ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, type, JSON.stringify(payload), now);
  } catch { /* audit best-effort */ }
}

function persistSourceState(ledger, sessionId, mode, now) {
  const state = {
    configured: mode.configured, source: mode.source, degraded: !!mode.degraded,
    fallback: mode.fallback ?? null, reason: mode.reason ?? null, apiVersion: TASK_SOURCE_API_VERSION, at: now,
  };
  const prevRaw = ledger.getAccount(sessionId, 'task_source_state');
  let prev = null;
  try { prev = prevRaw ? JSON.parse(prevRaw) : null; } catch { prev = null; }
  const changed = !prev || prev.source !== state.source || prev.configured !== state.configured
    || !!prev.degraded !== state.degraded || (prev.fallback ?? null) !== state.fallback || (prev.reason ?? null) !== state.reason;
  if (changed) {
    ledger.setAccount(sessionId, 'task_source_state', JSON.stringify(state));
    if (mode.fallback === 'builtin') {
      recordSourceAudit(ledger, sessionId, 'task_source_fallback', { configured: mode.configured, fallback: 'builtin', reason: state.reason, masterMode: mode.masterMode }, now);
    } else if (mode.degraded) {
      recordSourceAudit(ledger, sessionId, 'task_source_degraded', { configured: mode.configured, source: 'master', reason: state.reason }, now);
    }
  }
  // global 状态（供无 session 的 status 查询）
  const globalRaw = ledger.getAccount('*', 'task_source_state');
  let gPrev = null;
  try { gPrev = globalRaw ? JSON.parse(globalRaw) : null; } catch { gPrev = null; }
  if (!gPrev || gPrev.source !== state.source || gPrev.configured !== state.configured || !!gPrev.degraded !== state.degraded || (gPrev.fallback ?? null) !== state.fallback) {
    ledger.setAccount('*', 'task_source_state', JSON.stringify(state));
  }
}

function insertLifecycleEvent(ledger, sessionId, type, payload, now) {
  ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
    .run(sessionId, type, JSON.stringify(payload), now);
}

// 应用分类结果到账本：归属列、task_links、事件、审计；返回生命周期事件（调用方交 cleaner）。
export async function applyTaskClassification({
  sessionId, messages, ledger, cfg = {}, now = Date.now(), globalObj = globalThis,
} = {}) {
  ledger.ensureSession(sessionId);
  ledger.ingestMessages(sessionId, messages);
  const mode = resolveTaskSourceMode({ cfg, ledger, sessionId, globalObj });
  persistSourceState(ledger, sessionId, mode, now);

  // 重分类待办：清空本请求消息的归属后重新分类
  let pendingReclassify = false;
  try {
    if (ledger.getAccount(sessionId, 'reclassify_pending')) {
      pendingReclassify = true;
      ledger.setAccount(sessionId, 'reclassify_pending', null);
    }
  } catch { /* ignore */ }

  if (pendingReclassify) {
    const upd = ledger.db.prepare('UPDATE messages SET task_id = NULL, attribution = NULL WHERE session_id = ? AND ref = ?');
    for (const m of messages) upd.run(sessionId, refOf(m));
  }

  const attributed = new Set();
  for (const m of messages) {
    const row = ledger.messageByRef(sessionId, refOf(m));
    if (row && (row.taskId !== null || row.attribution !== null)) attributed.add(refOf(m));
  }

  const links = ledger.listTaskLinksBySession(sessionId);
  const state = { currentTask: currentTaskOf(ledger, sessionId), taskLinks: links, skipRefs: attributed };
  const builtin = new BuiltinTaskSource();
  const master = new MasterTaskSource({ globalObj });

  let active;
  let hint = null;
  if (mode.source === 'master') {
    const res = await master.classify({ sessionId, messages, state, now, cfg, ledger });
    active = res;
    if (active.degraded && mode.configured === 'master') {
      // 严格 master：生命周期 fail-closed（不清理、不计任务归属）；builtin 仅作 hint 审计
      // 槽存在但 classify 抛错/失败时，把实际 degraded 状态和原因落账并记 task_source_degraded 审计。
      persistSourceState(ledger, sessionId, { ...mode, source: 'master', degraded: true, reason: active.reason || mode.reason || 'master-classify-failed' }, now);
      try { hint = builtin.classify({ sessionId, messages, state, now }); } catch { hint = null; }
      active.decisions = [];
      active.events = [];
    } else if (!active.degraded) {
      // 冲突时 master 赢；builtin 只作 hint 审计
      try { hint = builtin.classify({ sessionId, messages, state, now }); } catch { hint = null; }
      if (active.mode !== 'jsonl' && hint) {
        for (const hd of hint.decisions) {
          if (!hd.ref) continue;
          const md = active.decisions.find((d) => d.ref === hd.ref);
          if (!md) continue;
          const conflict = (md.event || null) !== (hd.event || null) || (md.taskId || null) !== (hd.taskId || null)
            || (md.kind || null) !== (hd.kind || null);
          if (conflict) {
            recordSourceAudit(ledger, sessionId, 'task_source_conflict', {
              ref: hd.ref, master: { kind: md.kind, taskId: md.taskId, event: md.event, confidence: md.confidence },
              hint: { kind: hd.kind, taskId: hd.taskId, event: hd.event, confidence: hd.confidence, ruleIds: hd.ruleIds },
              winner: 'master',
            }, now);
          }
        }
      }
    } else {
      // auto 下 master 出错降级 builtin
      active = builtin.classify({ sessionId, messages, state, now });
      active.source = 'builtin'; active.degraded = false; active.fallback = 'builtin';
      persistSourceState(ledger, sessionId, { ...mode, source: 'builtin', degraded: false, fallback: 'builtin', reason: active.reason || 'master-classify-failed' }, now);
    }
  } else {
    active = builtin.classify({ sessionId, messages, state, now });
  }

  const hintByRef = new Map();
  if (hint) for (const hd of hint.decisions) if (hd.ref) hintByRef.set(hd.ref, hd);

  const events = [];
  let applied = 0;
  let appliedEvents = 0;
  let unassigned = 0;
  const pendingTaskLinks = new Map(); // taskId → state override to keep simulation consistent

  for (const d of Array.isArray(active.decisions) ? active.decisions : []) {
    // ref null 的决定（jsonl 等）：仅把 lifecycle 事件应用到任务链接，不写消息归属
    if (!d.ref) {
      if (d.event && d.taskId) {
        applyLifecycle({ ledger, sessionId, ev: { event: d.event, taskId: d.taskId, ref: null, attribution: d.attribution || 'master', source: active.source, confidence: d.confidence ?? 100 }, now });
        events.push({ event: d.event, taskId: d.taskId, ref: null, attribution: d.attribution || 'master', source: active.source, confidence: d.confidence ?? 100, state: d.state ?? null });
        appliedEvents += 1;
        recordSourceAudit(ledger, sessionId, 'task_audit', {
          ref: null, source: active.source, kind: d.kind, taskId: d.taskId, event: d.event,
          confidence: d.confidence, score: d.score ?? d.confidence, ruleIds: d.ruleIds ?? [], reasons: d.reasons ?? [], attribution: d.attribution ?? null,
        }, now);
      }
      continue;
    }
    if (attributed.has(d.ref) && !pendingReclassify) continue;
    // 同 ref 多条（极少）：取第一条
    if (attributed.has(d.ref) && pendingReclassify && applied > 0) {
      // reclassify 后再遇同 ref 仍允许覆盖（不重复计数）
    }
    const attributionStore = d.kind === 'task' && d.taskId ? (d.attribution || 'inherited') : (d.kind === 'unassigned' ? 'unassigned' : 'nontask');
    ledger.setMessageTask(sessionId, d.ref, d.kind === 'task' ? (d.taskId ?? null) : null, attributionStore);
    applied += 1;
    const hd = hintByRef.get(d.ref);
    recordSourceAudit(ledger, sessionId, 'task_audit', {
      ref: d.ref, source: active.source, kind: d.kind, taskId: d.taskId ?? null, event: d.event ?? null,
      confidence: d.confidence, score: d.score ?? d.confidence,
      ruleIds: d.ruleIds ?? [], reasons: d.reasons ?? [], attribution: d.attribution ?? null,
      ...(hd ? { hint: { kind: hd.kind, taskId: hd.taskId ?? null, event: hd.event ?? null, confidence: hd.confidence, ruleIds: hd.ruleIds ?? [] } } : {}),
    }, now);
    if (d.event && d.taskId) {
      applyLifecycle({ ledger, sessionId, ev: { event: d.event, taskId: d.taskId, ref: d.ref, attribution: d.attribution || 'message-parse', source: active.source, confidence: d.confidence ?? 95 }, now });
      events.push({ event: d.event, taskId: d.taskId, ref: d.ref, attribution: d.attribution || 'message-parse', source: active.source, confidence: d.confidence ?? 95, state: d.state ?? null });
      appliedEvents += 1;
    } else if (d.kind === 'task' && d.taskId) {
      const cur = ledger.getTaskLink(sessionId, d.taskId);
      if (cur) ledger.setTaskLink(sessionId, d.taskId, { lastRef: d.ref });
    } else if (d.kind !== 'task') {
      unassigned += 1;
      insertLifecycleEvent(ledger, sessionId, 'unassigned', { ref: d.ref, kind: d.kind }, now);
    }
  }

  // 处理 Master 返回的 events 里没带 ref 的（jsonl 已带 ref:null → 上面 decisions 已处理；slot raw events 去重后在这里）
  for (const ev of Array.isArray(active.events) ? active.events : []) {
    if (!ev || !EVENT_SET.has(ev.event) || !ev.taskId) continue;
    if (ev.ref && attributed.has(ev.ref) && !pendingReclassify) continue;
    if (events.some((e) => e.event === ev.event && e.taskId === ev.taskId && (e.ref ?? null) === (ev.ref ?? null))) continue;
    if (ev.ref && (Array.isArray(active.decisions) ? active.decisions : []).some((d) => d.ref === ev.ref && d.event === ev.event && d.taskId === ev.taskId)) continue;
    applyLifecycle({ ledger, sessionId, ev: { ...ev, source: ev.source || active.source, attribution: ev.attribution || 'master' }, now });
    events.push({ ...ev, source: ev.source || active.source, attribution: ev.attribution || 'master' });
    appliedEvents += 1;
    recordSourceAudit(ledger, sessionId, 'task_audit', {
      ref: ev.ref ?? null, source: active.source, kind: 'task', taskId: ev.taskId, event: ev.event,
      confidence: ev.confidence ?? 100, score: 100, ruleIds: ['T0:master-event'], reasons: ['master event'], attribution: ev.attribution || 'master',
    }, now);
  }

  if (unassigned > 0) {
    const prev = Number(ledger.getAccount(sessionId, 'unassigned_count') ?? 0);
    ledger.setAccount(sessionId, 'unassigned_count', prev + unassigned);
  }
  return {
    source: active.source, degraded: !!active.degraded, fallback: mode.fallback ?? active.fallback ?? null,
    configured: mode.configured, mode: active.mode ?? mode.masterMode,
    processed: applied, appliedEvents, unassigned, events,
    decisions: Array.isArray(active.decisions) ? active.decisions.length : 0,
  };
}

function applyLifecycle({ ledger, sessionId, ev, now }) {
  const { event, taskId, ref, attribution } = ev;
  const cur = ledger.getTaskLink(sessionId, taskId);
  insertLifecycleEvent(ledger, sessionId, event, {
    taskId, ref: ref ?? null, attribution: attribution || null, source: ev.source || null, confidence: ev.confidence ?? null,
    ...(event === 'task_report' && ev.state ? { state: ev.state } : {}),
  }, now);
  if (event === 'task_started') {
    ledger.setTaskLink(sessionId, taskId, { firstRef: cur?.firstRef ?? ref ?? null, lastRef: ref ?? cur?.lastRef ?? null, state: cur?.state === 'reopened' ? 'reopened' : 'open' });
  } else if (event === 'task_report') {
    ledger.setTaskLink(sessionId, taskId, { firstRef: cur?.firstRef ?? ref ?? null, lastRef: ref ?? cur?.lastRef ?? null, state: cur?.state ?? 'open' });
  } else if (event === 'task_closed') {
    ledger.setTaskLink(sessionId, taskId, { firstRef: cur?.firstRef ?? ref ?? null, lastRef: ref ?? cur?.lastRef ?? null, state: 'closed' });
  } else if (event === 'task_reopened') {
    ledger.setTaskLink(sessionId, taskId, { firstRef: cur?.firstRef ?? ref ?? null, lastRef: ref ?? cur?.lastRef ?? null, state: 'reopened' });
  } else if (event === 'task_cancelled') {
    ledger.setTaskLink(sessionId, taskId, { firstRef: cur?.firstRef ?? ref ?? null, lastRef: ref ?? cur?.lastRef ?? null, state: 'cancelled' });
  }
}

export async function reclassifyMessages({ sessionId, messages, ledger, cfg = {}, now = Date.now(), globalObj = globalThis } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    if (sessionId) ledger.setAccount(sessionId, 'reclassify_pending', '1');
    return { ok: true, pending: true, reason: 'messages-required: reclassify will run on next request' };
  }
  const upd = ledger.db.prepare('UPDATE messages SET task_id = NULL, attribution = NULL WHERE session_id = ? AND ref = ?');
  for (const m of messages) upd.run(sessionId, refOf(m));
  const res = await applyTaskClassification({ sessionId, messages, ledger, cfg, now, globalObj });
  return { ok: true, ...res };
}

export function taskSourceStatus({ ledger = null, cfg = {}, sessionId = null, globalObj = globalThis } = {}) {
  const configured = cfg?.taskSource === 'master' || cfg?.taskSource === 'builtin' ? cfg.taskSource : 'auto';
  let state = null;
  if (ledger) {
    try {
      const raw = ledger.getAccount(sessionId || '*', 'task_source_state');
      state = raw ? JSON.parse(raw) : null;
    } catch { state = null; }
    if (!state && sessionId) {
      try {
        const raw = ledger.getAccount('*', 'task_source_state');
        state = raw ? JSON.parse(raw) : null;
      } catch { state = null; }
    }
  }
  const slotInfo = readMasterSlot(globalObj);
  const fileOk = !!(cfg?.taskEventsFile && existsSync(cfg.taskEventsFile));
  const masterAvailable = slotInfo.ok || fileOk;
  let source = state?.source ?? null;
  let degraded = state?.degraded ?? false;
  let fallback = state?.fallback ?? null;
  let reason = state?.reason ?? null;
  if (!source) {
    if (configured === 'builtin') { source = 'builtin'; }
    else if (configured === 'master') { source = 'master'; degraded = !masterAvailable; reason = masterAvailable ? 'master-available' : (slotInfo.reason || 'master-unavailable'); }
    else if (masterAvailable) { source = 'master'; reason = slotInfo.ok ? 'master-slot' : 'master-jsonl'; }
    else { source = 'builtin'; fallback = 'builtin'; reason = slotInfo.reason || 'master-unavailable'; }
  }
  return {
    configured, source, degraded: !!degraded, fallback, reason,
    apiVersion: TASK_SOURCE_API_VERSION, masterAvailable,
    slot: slotInfo.ok ? 'available' : slotInfo.reason,
    updatedAt: state?.at ?? null,
  };
}

export async function runBuiltinClassify({ sessionId, messages, state = {}, now = Date.now() } = {}) {
  return new BuiltinTaskSource().classify({ sessionId, messages, state, now });
}
