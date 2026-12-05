/**
 * Gerador de ZIP mínimo, sem dependência: cada arquivo vai "store" (sem compressão) ou com
 * deflate via `CompressionStream('deflate-raw')` do próprio navegador. Só o necessário para o
 * pacote do relatório de bug: nomes UTF-8, sem ZIP64 (até 4 GB e 65535 arquivos), sem senha.
 */

export interface ZipFileEntry {
  /** Caminho dentro do ZIP (use `/` para pastas). */
  name: string;
  data: Uint8Array | string;
  modifiedAt?: Date;
}

export interface ZipBuildOptions {
  /** Comprime com deflate quando o navegador tem CompressionStream e o resultado fica menor. */
  compress?: boolean;
}

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
/** Bit 11: o nome do arquivo está em UTF-8. */
const FLAG_UTF8_NAME = 0x0800;
const VERSION_NEEDED = 20;

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

/** CRC-32 (o mesmo do ZIP/gzip). */
export function getCrc32(data: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Data e hora no formato do MS-DOS (o ZIP guarda assim; a resolução é de 2 segundos). */
function getDosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

async function compressWithDeflate(data: Uint8Array): Promise<Uint8Array | undefined> {
  if (typeof CompressionStream === 'undefined') return undefined;
  try {
    const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return undefined; // navegador sem deflate-raw: vai sem compressão
  }
}

interface PreparedEntry {
  nameBytes: Uint8Array;
  method: number;
  crc: number;
  compressed: Uint8Array;
  size: number;
  dos: { time: number; date: number };
}

async function prepareZipEntry(entry: ZipFileEntry, compress: boolean): Promise<PreparedEntry> {
  const encoder = new TextEncoder();
  const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
  const deflated = compress && data.length > 0 ? await compressWithDeflate(data) : undefined;
  const useDeflate = deflated !== undefined && deflated.length < data.length;
  return {
    nameBytes: encoder.encode(entry.name.replace(/\\/g, '/').replace(/^\/+/, '')),
    method: useDeflate ? METHOD_DEFLATE : METHOD_STORE,
    crc: getCrc32(data),
    compressed: useDeflate ? deflated : data,
    size: data.length,
    dos: getDosDateTime(entry.modifiedAt ?? new Date()),
  };
}

/** Monta o arquivo .zip inteiro em memória. */
export async function buildZipArchive(entries: ZipFileEntry[], { compress = true }: ZipBuildOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  if (entries.length > 0xffff) throw new Error('ZIP: arquivos demais');
  const prepared = await Promise.all(entries.map((entry) => prepareZipEntry(entry, compress)));
  const localSize = prepared.reduce((sum, entry) => sum + 30 + entry.nameBytes.length + entry.compressed.length, 0);
  const centralSize = prepared.reduce((sum, entry) => sum + 46 + entry.nameBytes.length, 0);
  if (localSize + centralSize > 0xffffffff) throw new Error('ZIP: maior que 4 GB');

  const output = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(output.buffer);
  let offset = 0;
  const localOffsets: number[] = [];

  for (const entry of prepared) {
    localOffsets.push(offset);
    view.setUint32(offset, LOCAL_FILE_HEADER_SIGNATURE, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true);
    view.setUint16(offset + 6, FLAG_UTF8_NAME, true);
    view.setUint16(offset + 8, entry.method, true);
    view.setUint16(offset + 10, entry.dos.time, true);
    view.setUint16(offset + 12, entry.dos.date, true);
    view.setUint32(offset + 14, entry.crc, true);
    view.setUint32(offset + 18, entry.compressed.length, true);
    view.setUint32(offset + 22, entry.size, true);
    view.setUint16(offset + 26, entry.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    output.set(entry.nameBytes, offset + 30);
    output.set(entry.compressed, offset + 30 + entry.nameBytes.length);
    offset += 30 + entry.nameBytes.length + entry.compressed.length;
  }

  const centralOffset = offset;
  prepared.forEach((entry, index) => {
    view.setUint32(offset, CENTRAL_DIRECTORY_SIGNATURE, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true); // feito por: MS-DOS, versão 2.0
    view.setUint16(offset + 6, VERSION_NEEDED, true);
    view.setUint16(offset + 8, FLAG_UTF8_NAME, true);
    view.setUint16(offset + 10, entry.method, true);
    view.setUint16(offset + 12, entry.dos.time, true);
    view.setUint16(offset + 14, entry.dos.date, true);
    view.setUint32(offset + 16, entry.crc, true);
    view.setUint32(offset + 20, entry.compressed.length, true);
    view.setUint32(offset + 24, entry.size, true);
    view.setUint16(offset + 28, entry.nameBytes.length, true);
    // extra, comentário, disco, atributos internos e externos ficam zerados
    view.setUint32(offset + 42, localOffsets[index], true);
    output.set(entry.nameBytes, offset + 46);
    offset += 46 + entry.nameBytes.length;
  });

  view.setUint32(offset, END_OF_CENTRAL_DIRECTORY_SIGNATURE, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, offset - centralOffset, true);
  view.setUint32(offset + 16, centralOffset, true);
  return output;
}
