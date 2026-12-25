import { StringDecoder } from 'node:string_decoder';

export interface Utf8StreamDecoder {
  write(bytes: Uint8Array): string;
  end(): string;
}

export function createUtf8StreamDecoder(): Utf8StreamDecoder {
  const decoder = new StringDecoder('utf8');
  return {
    write(bytes: Uint8Array): string {
      return decoder.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    },
    end(): string {
      return decoder.end();
    },
  };
}
