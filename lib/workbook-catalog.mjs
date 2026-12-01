import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AppError } from './bilibili.mjs';

const run = promisify(execFile);

async function importWorkbook(script, workbook, output) {
  const commands = process.platform === 'win32'
    ? [[join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe')], ['py', '-3'], ['python']]
    : [['python3'], ['python']];
  for (const [executable, ...prefix] of commands) {
    try {
      await run(executable, [...prefix, '-B', '-X', 'utf8', script, workbook, output], {
        windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
      });
      return;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new AppError('导入失败，请确认工作簿已完整保存，再点「更新曲库」。', 503, 'CATALOG_IMPORT_FAILED');
    }
  }
  throw new AppError('更新在线曲库需要 Python 3。', 503, 'CATALOG_PYTHON_MISSING');
}

export function createWorkbookCatalog({ root, importer = importWorkbook }) {
  const workbook = join(root, '曲库.xlsx');
  const output = join(root, 'public', 'catalog.json');
  let pending;

  async function readCatalog() {
    const data = JSON.parse(await readFile(output, 'utf8'));
    if (!data?.version || !Array.isArray(data.tracks)) throw new Error('无效的曲库文件');
    return data;
  }

  async function sync() {
    let bytes;
    try { bytes = await readFile(workbook); }
    catch { throw new AppError('无法读取项目文件夹中的「曲库.xlsx」，请确认文件存在且可以读取。', 503, 'CATALOG_SOURCE_UNAVAILABLE'); }
    const version = createHash('sha256').update(bytes).digest('hex');
    const saved = await readCatalog().catch(() => null);
    if (saved?.version === version) return { catalog: saved, updated: false };
    await importer(join(root, 'scripts', 'import-catalog.py'), workbook, output);
    return { catalog: await readCatalog(), updated: true };
  }

  return {
    refresh() {
      pending ??= sync().finally(() => { pending = null; });
      return pending;
    },
  };
}
