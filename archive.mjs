const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

// Chromium writes an uncompressed root page tree near the end of the PDF.
export async function readPdfPageCount(pdf) {
  const signature = await pdf.slice(0, 8).text();
  const tail = await pdf.slice(-4 * 1024 * 1024).text();
  if (!signature.startsWith("%PDF-") || !/%%EOF\s*$/.test(tail)) throw new Error("PDF 文件不完整。");
  const nodes = tail.matchAll(/(?:^|\n)\d+ \d+ obj[\r\n]+\s*<<\s*\/Type\s+\/Pages\b([^>]{1,32768})>>\s*endobj/g);
  for (const [, properties] of nodes) {
    if (/\/Parent\s/.test(properties)) continue;
    const count = /\/Count\s+(\d+)\b/.exec(properties);
    if (count) return Number(count[1]);
  }
  throw new Error("无法核对 PDF 页数。");
}

async function crc32(blob) {
  let crc = 0xffffffff;
  const reader = blob.stream().getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      for (let i = 0; i < value.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ value[i]) & 255];
    }
    return (crc ^ 0xffffffff) >>> 0;
  } finally {
    reader.releaseLock();
  }
}

// ZIP's STORE method preserves the already compressed PDF streams. Blob
// parts let the browser spool large courses without a full-size buffer copy.
export async function makeZip(entries) {
  if (!entries.length || entries.length >= 65535) throw new Error("ZIP 的文件数量超出范围。");
  const files = [];
  const directory = [];
  const used = new Set();
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let offset = 0;
  let directorySize = 0;
  for (const entry of entries) {
    const { name } = entry;
    const file = entry.blob ?? entry.pdf;
    let filename = name;
    for (let suffix = 2; used.has(filename.toLowerCase()); suffix++) {
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      filename = stem + " (" + suffix + ")" + (dot > 0 ? name.slice(dot) : "");
    }
    used.add(filename.toLowerCase());
    const utf8 = encoder.encode(filename);
    const localLength = 30 + utf8.length;
    const centralLength = 46 + utf8.length;
    if (offset + localLength + file.size + directorySize + centralLength + 22 >= 0xffffffff) {
      throw new Error("ZIP 超过 4 GB，请分两批导出。");
    }
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);          // minimum version
    local.setUint16(6, 0x0800, true);      // UTF-8 names, STORE = 0
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, await crc32(file), true);
    local.setUint32(18, file.size, true);
    local.setUint32(22, file.size, true);
    local.setUint16(26, utf8.length, true);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer, 6, 24).set(new Uint8Array(local.buffer, 4, 24));
    central.setUint32(42, offset, true);
    files.push(local.buffer, utf8, file);
    directory.push(central.buffer, utf8);
    offset += localLength + file.size;
    directorySize += centralLength;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...files, ...directory, end.buffer], { type: "application/zip" });
}
