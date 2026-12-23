'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

/**
 * 通用工具与原子文件 IO（v3.0）。
 */

class AppError extends Error {
  constructor(message, status = 500, code = 'APP_ERROR') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function clampNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function clampInt(value, fallback, min, max) {
  return Math.round(clampNumber(value, fallback, min, max));
}

function nowIso() {
  return new Date().toISOString();
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[storage] 无法读取 ${path.basename(filePath)}，将使用默认值：${error.message}`);
    }
    return fallback;
  }
}

async function atomicWriteJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const body = `${JSON.stringify(value, null, 2)}\n`;

  await fs.writeFile(tempPath, body, 'utf8');
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function createWriteQueue() {
  let chain = Promise.resolve();
  return function queueWrite(task) {
    const next = chain.then(task, task);
    chain = next.catch(() => {});
    return next;
  };
}

function assertHttpUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppError(`配置中的 ${label} 不是有效的 URL。`, 400, 'INVALID_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(`配置中的 ${label} 必须使用 http 或 https。`, 400, 'INVALID_URL');
  }
  return value;
}

module.exports = {
  AppError,
  clone,
  isPlainObject,
  asString,
  clampNumber,
  clampInt,
  nowIso,
  fileExists,
  readJsonFile,
  atomicWriteJson,
  createWriteQueue,
  assertHttpUrl,
};
