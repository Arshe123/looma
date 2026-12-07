import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { TextDecoder } from 'node:util';
import type { Result } from '../../../shared/types/Result';
import { withFileWriteLock } from './fileWriteLock';
import { readTextOutline, readTextWindow, writeTextPatches } from './viewportFileService';

export interface TextFileChunk {
  content: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  done: boolean;
}

export interface WriteMarkdownOptions {
  allowEmptyContent?: boolean;
}

const MAX_TEXT_CHUNK_BYTES = 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const unsupportedText = {
  success: false,
  errorCode: 'UNSUPPORTED_TEXT_ENCODING',
  error: '此文件不是受支持的 UTF-8 文本。为保护原文件，已阻止编辑和保存。',
} as const;
const decodeText = (bytes: Buffer): string | undefined => {
  if (bytes.includes(0)) return undefined;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return undefined;
  }
};
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const writeFileAtomically = async (filePath: string, content: string) => {
  const directory = path.dirname(filePath);
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.looma-tmp`);
  const handle = await fs.open(temporaryPath, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const currentMode = (await fs.stat(filePath)).mode;
    await fs.chmod(temporaryPath, currentMode);
    await fs.rename(temporaryPath, filePath);
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
};

const getCompleteUtf8Length = (buffer: Buffer, requestedLength: number, reachedEnd: boolean) => {
  if (reachedEnd || requestedLength <= 0) return requestedLength;

  let sequenceStart = requestedLength - 1;
  while (sequenceStart >= 0 && (buffer[sequenceStart] & 0xc0) === 0x80) sequenceStart -= 1;
  if (sequenceStart < 0) return requestedLength;

  const lead = buffer[sequenceStart];
  const sequenceLength = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const sequenceEnd = sequenceStart + sequenceLength;
  if (sequenceEnd <= requestedLength) return requestedLength;
  return sequenceEnd <= buffer.length ? sequenceEnd : sequenceStart;
};

export const fileService = {
  readTextOutline,
  readTextWindow,
  writeTextPatches,
  async readMarkdown(filePath: string): Promise<Result<string>> {
    try {
      const content = decodeText(await fs.readFile(filePath));
      if (content === undefined) return unsupportedText;
      return { success: true, data: content };
    } catch (error: any) {
      return { success: false, error: `Failed to read file: ${error.message}` };
    }
  },

  async readTextChunk(filePath: string, offset = 0, length = 256 * 1024): Promise<Result<TextFileChunk>> {
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    const safeLength = Number.isSafeInteger(length)
      ? Math.min(Math.max(length, 1), MAX_TEXT_CHUNK_BYTES)
      : 256 * 1024;
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;

    try {
      handle = await fs.open(filePath, 'r');
      const stats = await handle.stat();
      const start = Math.min(safeOffset, stats.size);
      const bytesToRead = Math.min(safeLength + 3, stats.size - start);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, start);
      const requestedBytes = Math.min(safeLength, bytesRead);
      const reachedEnd = start + requestedBytes >= stats.size;
      const completeLength = getCompleteUtf8Length(buffer, requestedBytes, reachedEnd);
      const nextOffset = start + completeLength;
      const content = decodeText(buffer.subarray(0, completeLength));
      if (content === undefined) return unsupportedText;

      return {
        success: true,
        data: {
          content,
          offset: start,
          nextOffset,
          totalBytes: stats.size,
          done: nextOffset >= stats.size,
        },
      };
    } catch (error: any) {
      return { success: false, error: `Failed to read file chunk: ${error.message}` };
    } finally {
      await handle?.close().catch(() => {});
    }
  },

  async readFileBase64(filePath: string): Promise<Result<string>> {
    try {
      const content = await fs.readFile(filePath, 'base64');
      const ext = filePath.split('.').pop()?.toLowerCase();
      let mimeType = 'application/octet-stream';
      
      if (ext) {
        const mimeMap: Record<string, string> = {
          'png': 'image/png',
          'jpg': 'image/jpeg',
          'jpeg': 'image/jpeg',
          'gif': 'image/gif',
          'webp': 'image/webp',
          'svg': 'image/svg+xml',
          'mp4': 'video/mp4',
          'webm': 'video/webm',
          'ogg': 'video/ogg'
        };
        mimeType = mimeMap[ext] || mimeType;
      }
      
      return { success: true, data: `data:${mimeType};base64,${content}` };
    } catch (error: any) {
      return { success: false, error: `Failed to read file: ${error.message}` };
    }
  },

  async getFileStats(filePath: string): Promise<Result<{ size: number }>> {
    try {
      const stats = await fs.stat(filePath);
      return { success: true, data: { size: stats.size } };
    } catch (error: any) {
      return { success: false, error: `Failed to read file stats: ${error.message}` };
    }
  },

  async copyImageToNoteAssets(noteFilePath: string, sourceFilePath: string): Promise<Result<{ relativePath: string; fileName: string }>> {
    try {
      if (!noteFilePath || !sourceFilePath) {
        return { success: false, error: 'Note path and image path are required.' };
      }

      const extension = path.extname(sourceFilePath).toLowerCase();
      if (!SUPPORTED_IMAGE_EXTENSIONS.has(extension)) {
        return { success: false, error: `Unsupported image type: ${extension || 'unknown'}` };
      }

      const sourceStats = await fs.stat(sourceFilePath);
      if (!sourceStats.isFile()) {
        return { success: false, error: 'Selected image path is not a file.' };
      }

      const noteDirectory = path.dirname(noteFilePath);
      const assetsDirectory = path.join(noteDirectory, 'assets');
      await fs.mkdir(assetsDirectory, { recursive: true });

      const originalName = path.basename(sourceFilePath);
      const baseName = path.basename(originalName, extension);
      let fileName = originalName;
      let destination = path.join(assetsDirectory, fileName);
      let suffix = 1;

      while (true) {
        if (path.resolve(sourceFilePath) === path.resolve(destination)) break;
        try {
          await fs.copyFile(sourceFilePath, destination, 1);
          break;
        } catch (error: any) {
          if (error?.code !== 'EEXIST') throw error;
          fileName = `${baseName}-${suffix}${extension}`;
          destination = path.join(assetsDirectory, fileName);
          suffix += 1;
        }
      }

      return {
        success: true,
        data: {
          relativePath: path.relative(noteDirectory, destination).split(path.sep).join('/'),
          fileName,
        },
      };
    } catch (error: any) {
      return { success: false, error: `Failed to import image: ${error.message}` };
    }
  },

  async writeMarkdown(
    filePath: string,
    content: string,
    expectedContent?: string,
    options?: WriteMarkdownOptions,
  ): Promise<Result<void>> {
    return withFileWriteLock(filePath, async () => {
      try {
        const current = decodeText(await fs.readFile(filePath));
        if (current === undefined || content.includes('\0')) return unsupportedText;
        if (expectedContent !== undefined) {
          if (current !== expectedContent) {
            return {
              success: false,
              error: '文件已被 Agent 或其他程序修改，已阻止旧编辑器内容覆盖磁盘。',
              errorCode: 'FILE_CHANGED_ON_DISK',
            };
          }
        }
        if (current.length > 0 && content.length === 0 && !options?.allowEmptyContent) {
          return {
            success: false,
            error: '已阻止将非空笔记自动保存为空文件。请先备份内容，再执行明确的清空操作。',
            errorCode: 'EMPTY_FILE_WRITE_BLOCKED',
          };
        }
        if (current === content) return { success: true };
        await writeFileAtomically(filePath, content);
        return { success: true };
      } catch (error: any) {
        return { success: false, error: `Failed to write file: ${error.message}` };
      }
    });
  }
};
