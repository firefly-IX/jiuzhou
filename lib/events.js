// events.js — 可选只读兼容：消费 dsh-master 的 task-events.jsonl（只读，不写它）。
// 消息解析（classifier）为主路径；事件文件为辅路径，两条路径都能触发任务关闭/打回。
import { readFileSync, existsSync } from 'node:fs';
import { hashText } from './refs.js';

function offsetKey(filePath) {
  return 'events_offset:' + hashText(String(filePath)).slice(0, 12);
}

// 只读 tail：从 offset 起读新行；只推进到最后一个完整行，防止半行被吞。
export function readTaskEvents(filePath, { offset = 0 } = {}) {
  if (!filePath || !existsSync(filePath)) return { offset, events: [], nextOffset: offset };
  let buf;
  try { buf = readFileSync(filePath); } catch { return { offset, events: [], nextOffset: offset }; }
  const start = Math.max(0, Math.min(offset, buf.length));
  const text = buf.subarray(start).toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
  const events = [];
  for (const line of complete.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const ev = JSON.parse(t);
      if (ev && typeof ev === 'object') events.push(ev);
    } catch { /* skip malformed line */ }
  }
  const nextOffset = lastNl >= 0 ? start + Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8') : start;
  return { offset, events, nextOffset };
}

export function normalizeTaskEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const type = ev.event ?? ev.type ?? null;
  const taskId = ev.task ?? ev.taskId ?? ev.task_id ?? null;
  if (!taskId) return null;
  if (type === 'task_closed') return { event: 'task_closed', taskId, raw: ev };
  if (type === 'task_reopened') return { event: 'task_reopened', taskId, raw: ev };
  if (type === 'task_started') return { event: 'task_started', taskId, raw: ev };
  if (type === 'task_report') return { event: 'task_report', taskId, state: ev.state ?? null, raw: ev };
  if (type === 'task_cancelled') return { event: 'task_cancelled', taskId, raw: ev };
  return null;
}

// 消费事件文件：只读。返回已由文件触发的事件（调用方交给 cleaner）。
// 在账本 accounts 里记录 offset（key=events_offset:<hash>），跨轮不重复处理。
export function consumeTaskEvents({ filePath, ledger, now = Date.now() }) {
  const key = offsetKey(filePath);
  const offset = Number(ledger.getAccount('__global__', key) ?? 0);
  const { events, nextOffset } = readTaskEvents(filePath, { offset });
  const out = [];
  for (const raw of events) {
    const ev = normalizeTaskEvent(raw);
    if (!ev) continue;
    ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
      .run('__events__', null, `file:${ev.event}`, JSON.stringify({ taskId: ev.taskId, state: ev.state ?? null }), now);
    out.push(ev);
  }
  if (nextOffset !== offset) ledger.setAccount('__global__', key, nextOffset);
  return { events: out, offset: nextOffset };
}
