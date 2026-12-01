export function decodeLrc(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

export function parseLyrics(value, source) {
  const raw = value.replace(/^\uFEFF/, '').replace(/\0/g, '').trim();
  const offset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw)?.[1] || 0) / 1000;
  const timed = new Map();
  const plain = [];
  const timestamp = /\[(\d{1,4}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g;

  for (let row of raw.split(/\r\n|\n|\r/)) {
    row = row.replace(/^(?:\s*\[[a-z][\w-]*:[^\]]*\])+\s*/i, '');
    const stamps = [...row.matchAll(timestamp)];
    if (!stamps.length) {
      plain.push(row.trim());
      continue;
    }
    const line = row.replace(timestamp, '').replace(/<\d{1,4}:[0-5]\d(?:[.:]\d{1,3})?>/g, '').trim();
    for (const [, minutes, seconds, fraction = ''] of stamps) {
      const start = Math.max(0, Math.round((Number(minutes) * 60 + Number(seconds) - offset) * 1000) + Number(fraction.padEnd(3, '0')));
      const lines = timed.get(start) || [];
      if (line && !lines.includes(line)) lines.push(line);
      timed.set(start, lines);
    }
  }

  const lines = [...timed].sort(([a], [b]) => a - b).map(([ms, group]) => ({ time: ms / 1000, text: group.join('\n') }));
  if (lines.some(line => line.text)) return { source, lines, text: '' };
  const text = plain.join('\n').trim();
  return { source: text ? source : '', lines: [], text };
}
