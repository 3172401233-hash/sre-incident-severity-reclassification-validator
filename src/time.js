export function parseTime(value, field = 'time') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`时间字段 ${field} 缺失或不是字符串`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`时间字段 ${field} 无法解析: ${value}`);
  }
  return ms;
}

export function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatDurationZh(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分`);
  if (hours === 0 && secs > 0) parts.push(`${secs} 秒`);
  return parts.length > 0 ? parts.join(' ') : '0 秒';
}
