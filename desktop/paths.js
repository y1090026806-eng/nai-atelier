'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 检查目录是否可写（若目录不存在，向上检查最近的已存在父目录）。
 * 使用创建并立即删除临时探针文件的方式，兼容 Windows ACL 与只读安装目录。
 */
function isDirectoryWritable(dirPath) {
  if (!dirPath) return false;
  let target = path.resolve(dirPath);
  while (!fs.existsSync(target)) {
    const parent = path.dirname(target);
    if (parent === target) return false;
    target = parent;
  }
  const probe = path.join(target, `.nai-write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析桌面端的数据目录与作品输出目录。
 *
 * 优先级：
 * 1. 环境变量 DATA_DIR / OUTPUTS_DIR（用于测试或高级自定义）-> mode: 'env'
 * 2. 开发模式（!isPackaged）-> 仓库根目录下 data / outputs -> mode: 'dev'
 * 3. 打包模式：
 *    a. PORTABLE_EXECUTABLE_DIR 存在且可写 -> 便携版 exe 同级目录 -> mode: 'portable'
 *    b. exe 同级存在 portable.txt 或 data/ 目录且可写 -> 便携目录 -> mode: 'portable'
 *    c. 其余情况 -> userDataDir 下 data / outputs -> mode: 'userData'
 */
function resolveDesktopPaths(options = {}) {
  const env = options.env || process.env;
  const isPackaged = Boolean(options.isPackaged);
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..');
  const exePath = options.exePath || process.execPath;
  const userDataDir = options.userDataDir || path.join(repoRoot, '.userData');
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  const isWritableDir =
    typeof options.isWritableDir === 'function' ? options.isWritableDir : isDirectoryWritable;

  const envData = typeof env.DATA_DIR === 'string' && env.DATA_DIR.trim() ? path.resolve(env.DATA_DIR.trim()) : '';
  const envOutputs =
    typeof env.OUTPUTS_DIR === 'string' && env.OUTPUTS_DIR.trim() ? path.resolve(env.OUTPUTS_DIR.trim()) : '';

  if (envData || envOutputs) {
    const fallbackBase = isPackaged ? userDataDir : repoRoot;
    return {
      mode: 'env',
      dataDir: envData || path.join(fallbackBase, 'data'),
      outputsDir: envOutputs || path.join(fallbackBase, 'outputs'),
    };
  }

  if (!isPackaged) {
    return {
      mode: 'dev',
      dataDir: path.join(repoRoot, 'data'),
      outputsDir: path.join(repoRoot, 'outputs'),
    };
  }

  const portableDir =
    typeof env.PORTABLE_EXECUTABLE_DIR === 'string' && env.PORTABLE_EXECUTABLE_DIR.trim()
      ? path.resolve(env.PORTABLE_EXECUTABLE_DIR.trim())
      : '';
  if (portableDir && isWritableDir(portableDir)) {
    return {
      mode: 'portable',
      dataDir: path.join(portableDir, 'data'),
      outputsDir: path.join(portableDir, 'outputs'),
    };
  }

  const exeDir = path.dirname(path.resolve(exePath));
  const hasPortableMarker = existsSync(path.join(exeDir, 'portable.txt'));
  const hasExistingDataDir = existsSync(path.join(exeDir, 'data'));
  if ((hasPortableMarker || hasExistingDataDir) && isWritableDir(exeDir)) {
    return {
      mode: 'portable',
      dataDir: path.join(exeDir, 'data'),
      outputsDir: path.join(exeDir, 'outputs'),
    };
  }

  return {
    mode: 'userData',
    dataDir: path.join(userDataDir, 'data'),
    outputsDir: path.join(userDataDir, 'outputs'),
  };
}

module.exports = {
  isDirectoryWritable,
  resolveDesktopPaths,
};
