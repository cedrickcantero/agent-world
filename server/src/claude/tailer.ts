import { open, stat } from 'node:fs/promises';

export class TranscriptTailer {
  private offset = 0;
  private partial = '';
  private decoder = new TextDecoder('utf-8');

  constructor(private readonly path: string) {}

  get bytesRead(): number { return this.offset; }

  async readNew(): Promise<string[]> {
    let size: number;
    try {
      size = (await stat(this.path)).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      this.offset = 0;
      this.partial = '';
      this.decoder = new TextDecoder('utf-8');
    }
    if (size === this.offset) return [];
    const fh = await open(this.path, 'r');
    try {
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, this.offset);
      this.offset += bytesRead;
      const decoded = this.decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      const chunk = this.partial + decoded;
      const parts = chunk.split('\n');
      this.partial = parts.pop() ?? '';
      return parts.filter((l) => l.length > 0);
    } finally {
      await fh.close();
    }
  }
}
