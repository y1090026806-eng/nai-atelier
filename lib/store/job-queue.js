'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const {
  AppError,
  clone,
  asString,
  readJsonFile,
  atomicWriteJson,
} = require('./fs-utils');

/**
 * 持久化单并发生成队列（data/jobs.json，v3.0）。
 *
 * 关键契约：
 * 1. 所有文生图、图生图、重画、记录重 Roll、记录生图、漫画单格生图全部串行流经同一队列；
 * 2. 队列状态变更自动持久化最近 25 条脱敏记录到 data/jobs.json（不进设备同步）；
 * 3. 启动恢复时，上次异常中断的 `running` / `queued` 任务一律标记为 `interrupted`，
 *    绝不自动重发扣费请求，而是明确提示用户先核对画廊作品再决定是否重新提交。
 */

const MAX_JOB_HISTORY = 50;
const MAX_PERSISTED_JOBS = 25;

const JOB_LABELS = {
  generate: '文生图 / 图生图',
  rerender: '重画作品',
  reroll: '重 Roll Tags',
  render: '记录生图',
  'comic-panel': '漫画分镜生图',
};

function isCancelError(error) {
  return (
    error?.code === 'ERR_CANCELED' ||
    error?.code === 'NAI_ABORTED' ||
    error?.code === 'CANCELED' ||
    error?.name === 'CanceledError' ||
    error?.name === 'AbortError' ||
    error === 'CANCELED'
  );
}

function createJobQueue({ dataDir, queueWrite, getTimeouts, executeJobSpec, publicErrorInfo }) {
  const jobsFile = path.join(dataDir, 'jobs.json');

  const jobs = []; // newest first
  const jobQueue = []; // waiting job ids, oldest first
  const jobWaiters = new Map(); // jobId -> Set<resolve>
  let runningJob = null;
  let queueProcessing = false;

  function findJob(jobId) {
    return jobs.find((job) => job.id === jobId) || null;
  }

  function jobQueuePosition(job) {
    if (job.status !== 'queued') return 0;
    const index = jobQueue.indexOf(job.id);
    return index >= 0 ? index + 1 : 0;
  }

  function publicJob(job) {
    const now = Date.now();
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      stage: job.stage,
      message: job.message,
      progress: job.progress,
      albumId: job.albumId,
      text: job.text.length > 120 ? `${job.text.slice(0, 120)}…` : job.text,
      historyId: job.historyId,
      recordId: job.recordId,
      variantId: job.variantId,
      comicId: job.comicId || '',
      panelId: job.panelId || '',
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      elapsedMs: Math.max(0, (job.finishedAt || now) - (job.startedAt || job.createdAt)),
      position: jobQueuePosition(job),
      queueLength: jobQueue.length,
      result: job.result ? clone(job.result) : null,
      error: job.error ? { ...job.error } : null,
    };
  }

  function publicJobList() {
    return {
      jobs: jobs.map(publicJob),
      running: runningJob ? publicJob(runningJob) : null,
      queueLength: jobQueue.length,
      limits: getTimeouts(),
    };
  }

  function serializeJobForDisk(job) {
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      stage: job.stage,
      message: job.message,
      progress: job.progress,
      albumId: job.albumId,
      text: job.text.slice(0, 240),
      historyId: job.historyId,
      recordId: job.recordId,
      variantId: job.variantId,
      comicId: job.comicId || '',
      panelId: job.panelId || '',
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error ? { ...job.error } : null,
      resultSummary: job.result?.id ? { id: job.result.id, url: job.result.url || '' } : null,
    };
  }

  async function persistJobs() {
    const snapshot = {
      version: 1,
      items: jobs.slice(0, MAX_PERSISTED_JOBS).map(serializeJobForDisk),
    };
    await queueWrite(() => atomicWriteJson(jobsFile, snapshot)).catch((error) => {
      console.warn(`[jobs] 写入队列快照失败：${error.message}`);
    });
  }

  async function init() {
    jobs.length = 0;
    jobQueue.length = 0;
    runningJob = null;

    const raw = await readJsonFile(jobsFile, { items: [] });
    const rows = Array.isArray(raw?.items) ? raw.items : [];
    let modified = false;
    const now = Date.now();

    for (const row of rows.slice(0, MAX_PERSISTED_JOBS)) {
      if (!row || typeof row.id !== 'string') continue;
      let status = asString(row.status, 'done');
      let stage = asString(row.stage, 'done');
      let message = asString(row.message, '');
      let error = row.error && typeof row.error === 'object' ? { ...row.error } : null;
      let finishedAt = Number(row.finishedAt) || 0;

      if (status === 'running' || status === 'queued') {
        const wasRunning = status === 'running';
        status = 'interrupted';
        stage = 'interrupted';
        finishedAt = now;
        message = wasRunning
          ? '上次服务重启时该任务正在运行，可能已生成或扣费；请先检查画廊再决定是否重新提交。'
          : '上次服务重启导致排队取消，未发送至上游（未扣费）。';
        error = {
          message,
          code: 'QUEUE_INTERRUPTED',
        };
        modified = true;
      }

      jobs.push({
        id: row.id,
        kind: JOB_LABELS[row.kind] ? row.kind : 'generate',
        label: asString(row.label, JOB_LABELS[row.kind] || '文生图'),
        status,
        stage,
        message,
        progress: Number(row.progress) || 0,
        albumId: row.albumId || null,
        text: asString(row.text, ''),
        historyId: asString(row.historyId, ''),
        recordId: asString(row.recordId, ''),
        variantId: asString(row.variantId, ''),
        comicId: asString(row.comicId, ''),
        panelId: asString(row.panelId, ''),
        options: {},
        createdAt: Number(row.createdAt) || now,
        startedAt: Number(row.startedAt) || 0,
        finishedAt,
        result: row.resultSummary || null,
        error,
        errorStatus: 0,
        controller: null,
        listeners: new Set(),
      });
    }

    if (modified) await persistJobs();
  }

  function trimJobHistory() {
    while (jobs.length > MAX_JOB_HISTORY) {
      let oldestFinished = -1;
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const status = jobs[index].status;
        if (status !== 'queued' && status !== 'running') {
          oldestFinished = index;
          break;
        }
      }
      if (oldestFinished < 0) break;
      jobs.splice(oldestFinished, 1);
    }
  }

  function createJob(spec) {
    const kind = JOB_LABELS[spec.kind] ? spec.kind : 'generate';
    return {
      id: crypto.randomUUID(),
      kind,
      label: spec.label || JOB_LABELS[kind],
      status: 'queued',
      stage: 'queued',
      message: '正在排队等待生成…',
      progress: 0,
      albumId: spec.albumId ?? null,
      text: asString(spec.text, ''),
      historyId: asString(spec.historyId, ''),
      recordId: asString(spec.recordId, ''),
      variantId: asString(spec.variantId, ''),
      comicId: asString(spec.comicId, ''),
      panelId: asString(spec.panelId, ''),
      options: spec.options || {},
      payload: spec.payload || null,
      cancelRequested: false,
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      result: null,
      error: null,
      errorStatus: 0,
      controller: null,
      listeners: new Set(),
    };
  }

  function notifyJobListeners(job, event, payload) {
    for (const listener of job.listeners) {
      try {
        listener(event, payload);
      } catch (error) {
        console.warn('[queue] 任务事件回调异常：', error.message);
      }
    }
  }

  function resolveJobWaiters(job) {
    const waiters = jobWaiters.get(job.id);
    if (!waiters) return;
    jobWaiters.delete(job.id);
    for (const resolve of waiters) resolve(job);
  }

  function waitForJob(job) {
    if (job.status !== 'queued' && job.status !== 'running') {
      return Promise.resolve(job);
    }
    return new Promise((resolve) => {
      let set = jobWaiters.get(job.id);
      if (!set) {
        set = new Set();
        jobWaiters.set(job.id, set);
      }
      set.add(resolve);
    });
  }

  function broadcastQueuePositions() {
    for (const id of jobQueue) {
      const waiting = findJob(id);
      if (!waiting || waiting.status !== 'queued') continue;
      const pos = jobQueuePosition(waiting);
      waiting.message = pos > 1 ? `排队中（前面还有 ${pos - 1} 个任务）…` : '排队中，即将开始…';
      notifyJobListeners(waiting, 'stage', {
        stage: 'queued',
        message: waiting.message,
        progress: 0,
      });
    }
  }

  async function runOneJob(job) {
    runningJob = job;
    job.status = 'running';
    job.startedAt = Date.now();
    job.controller = new AbortController();
    job.stage = job.kind === 'rerender' ? 'nai' : 'llm';
    job.message = '准备开始…';
    job.progress = 5;
    await persistJobs();

    const onStage = (payload) => {
      if (job.status !== 'running' || job.cancelRequested) return;
      if (payload?.stage) job.stage = payload.stage;
      if (payload?.message) job.message = payload.message;
      if (Number.isFinite(payload?.progress)) job.progress = payload.progress;
      notifyJobListeners(job, 'stage', payload);
    };

    try {
      const result = await executeJobSpec(job, onStage, job.controller.signal);
      if (job.controller.signal.aborted || job.cancelRequested || job.status === 'canceled') {
        throw new AppError('生成已取消。', 499, 'CANCELED');
      }
      job.status = 'done';
      job.stage = 'done';
      job.message = job.kind === 'reroll' ? 'Tag 版本已生成' : '生成完成';
      job.progress = 100;
      job.result = result;
      job.finishedAt = Date.now();
    } catch (error) {
      job.finishedAt = Date.now();
      if (job.cancelRequested || job.status === 'canceled' || isCancelError(error)) {
        job.status = 'canceled';
        job.stage = 'canceled';
        job.message = '已取消生成';
        job.error = { message: '生成已取消。', code: 'CANCELED' };
        job.errorStatus = 499;
      } else {
        const info = publicErrorInfo(error);
        job.status = 'error';
        job.stage = 'error';
        job.message = info.message;
        job.error = { message: info.message, code: info.code };
        job.errorStatus = info.status;
      }
    } finally {
      job.controller = null;
      runningJob = null;
      await persistJobs();
      notifyJobListeners(job, 'finish', job);
      resolveJobWaiters(job);
    }
  }

  async function processQueue() {
    if (queueProcessing) return;
    queueProcessing = true;
    try {
      while (jobQueue.length > 0) {
        const nextId = jobQueue.shift();
        const job = findJob(nextId);
        broadcastQueuePositions();
        if (!job || job.status !== 'queued') continue;
        await runOneJob(job);
      }
    } finally {
      queueProcessing = false;
    }
  }

  function enqueueJob(job) {
    jobs.unshift(job);
    jobQueue.push(job.id);
    trimJobHistory();
    const pos = jobQueuePosition(job);
    if (runningJob || pos > 1) {
      const ahead = pos - 1 + (runningJob ? 1 : 0);
      job.message = `排队中（第 ${ahead} 位等待）…`;
    }
    persistJobs();
    setImmediate(() => {
      void processQueue();
    });
    return job;
  }

  function cancelJob(jobId) {
    const job = findJob(jobId);
    if (!job) {
      throw new AppError('没有找到这个生成任务。', 404, 'JOB_NOT_FOUND');
    }

    if (job.status === 'queued') {
      const qIdx = jobQueue.indexOf(job.id);
      if (qIdx >= 0) jobQueue.splice(qIdx, 1);
      job.status = 'canceled';
      job.stage = 'canceled';
      job.message = '已从队列取消';
      job.finishedAt = Date.now();
      job.error = { message: '生成已取消。', code: 'CANCELED' };
      job.errorStatus = 499;
      broadcastQueuePositions();
      persistJobs();
      notifyJobListeners(job, 'finish', job);
      resolveJobWaiters(job);
      return job;
    }

    if (job.status === 'running') {
      job.cancelRequested = true;
      job.stage = 'canceling';
      job.message = '正在中止上游请求…';
      if (job.controller) job.controller.abort('CANCELED');
      return job;
    }

    return job;
  }

  function cancelAllQueued() {
    const queued = [...jobQueue];
    for (const id of queued) {
      try {
        cancelJob(id);
      } catch {
        // 已结束则忽略
      }
    }
    return publicJobList();
  }

  function dismissJob(jobId) {
    const index = jobs.findIndex((entry) => entry.id === jobId);
    if (index < 0) {
      throw new AppError('没有找到这个生成任务。', 404, 'JOB_NOT_FOUND');
    }
    const job = jobs[index];
    if (job.status === 'queued' || job.status === 'running') {
      throw new AppError('正在运行或排队的任务请先取消再移除。', 409, 'JOB_ACTIVE');
    }
    jobs.splice(index, 1);
    persistJobs();
    return job;
  }

  return {
    init,
    findJob,
    jobQueuePosition,
    publicJob,
    publicJobList,
    createJob,
    enqueueJob,
    waitForJob,
    cancelJob,
    cancelAllQueued,
    dismissJob,
    get runningJob() {
      return runningJob;
    },
  };
}

module.exports = {
  MAX_JOB_HISTORY,
  MAX_PERSISTED_JOBS,
  JOB_LABELS,
  isCancelError,
  createJobQueue,
};
