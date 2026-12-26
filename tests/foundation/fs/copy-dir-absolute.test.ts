import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyDirAbsolute } from '../../../src/foundation/fs/copy-dir.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('copyDirAbsolute fidelity (FS-FIDELITY)', () => {
  it('preserves arbitrary bytes, executable mode, empty/nested dirs, and relative symlinks', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('copy-dir-absolute-'));
    try {
      const srcDir = path.join(root, 'src');
      const dstDir = path.join(root, 'dst');
      const nested = path.join(srcDir, 'level1', 'level2');
      fs.mkdirSync(nested, { recursive: true });
      fs.mkdirSync(path.join(srcDir, 'empty-dir'));

      const bytes = Buffer.from([
        0x00, 0xff, 0xfe, 0x80, 0x01, 0x7f, 0x81, 0xc0, 0xed, 0xfe, 0x0a, 0x00,
      ]);
      fs.writeFileSync(path.join(srcDir, 'raw.bin'), bytes);
      const scriptPath = path.join(nested, 'run.sh');
      fs.writeFileSync(scriptPath, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(scriptPath, 0o755);
      fs.symlinkSync('raw.bin', path.join(srcDir, 'link-to-raw'));

      await copyDirAbsolute(srcDir, dstDir);

      expect(Buffer.compare(fs.readFileSync(path.join(dstDir, 'raw.bin')), bytes)).toBe(0);
      const dstMode = fs.statSync(path.join(dstDir, 'level1', 'level2', 'run.sh')).mode;
      expect(dstMode & 0o111).toBe(0o111);
      expect(dstMode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(dstDir, 'empty-dir')).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(dstDir, 'level1', 'level2')).isDirectory()).toBe(true);

      const dstLink = path.join(dstDir, 'link-to-raw');
      expect(fs.lstatSync(dstLink).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(dstLink)).toBe(fs.readlinkSync(path.join(srcDir, 'link-to-raw')));
    } finally {
      await cleanupTempDir(root);
    }
  });

  it('rejects a non-directory source path', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('copy-dir-absolute-'));
    try {
      const filePath = path.join(root, 'plain-file');
      fs.writeFileSync(filePath, 'not a directory');
      await expect(copyDirAbsolute(filePath, path.join(root, 'dst'))).rejects.toThrow(/not a directory/);
    } finally {
      await cleanupTempDir(root);
    }
  });
});
