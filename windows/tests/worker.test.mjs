import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  JobLedger,
  createToolExecutor,
  executionResult,
  mountToolExecutor,
  nativeResult,
  registerToolDispatcher,
  resolveDshBundle,
  serializeBatchArguments,
  unwrapBatchResult,
  usesBatchToolExecution,
} from '../worker.mjs';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function createFakeContext({ batch = true, apiStyle = 'executor', onExecute }) {
  const listeners = new Map();
  const versions = new Map();
  const batchMethods = !batch
    ? {}
    : apiStyle === 'root'
      ? { setRoot() {}, selectRoot() { return {}; } }
      : { setExecutor() {}, selectExecutor() { return {}; } };
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    async emitIntent(event, target, actor) {
      const handler = listeners.get(event);
      return handler ? handler(target, actor) : undefined;
    },
    fs: {
      async resolve(filePath) {
        return { displayPath: filePath, processPath: path.resolve(filePath) };
      },
      processPath(target) {
        return target.processPath;
      },
      async stat(target) {
        const version = versions.get(target.processPath.toLowerCase()) ?? 'v1';
        return { type: 'file', version };
      },
      setVersion(filePath, version) {
        versions.set(path.resolve(filePath).toLowerCase(), version);
      },
    },
    tools: {
      ...batchMethods,
      execute(input) {
        return onExecute(input, ctx);
      },
    },
  };
  return ctx;
}

test('resolveDshBundle detects legacy 2.0.18, 2.0.24-next executor, and 2.0.32-next (0.4.0-rc.2) registry layouts', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-worker-bundle-'));
  try {
    const legacyRoot = path.join(tmp, 'legacy-asar');
    await mkdir(path.join(legacyRoot, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib'), { recursive: true });
    await writeFile(path.join(legacyRoot, 'dsh', 'package.json'), '{"name":"legacy"}\n', 'utf8');
    const legacy = resolveDshBundle(legacyRoot);
    assert.equal(legacy.layout, 'legacy');
    assert.equal(legacy.bundleRoot, path.join(legacyRoot, 'dsh', 'node_modules', '@deepseek-ai'));
    assert.equal(legacy.manifestPath, path.join(legacyRoot, 'dsh', 'package.json'));
    assert.equal(legacy.nativeToolPackage, null);
    assert.equal(legacy.hasNativeExecutor, false);
    assert.equal(legacy.hasSessionData, false);
    assert.equal(legacy.hasSessionProjection, false);

    const nextRoot = path.join(tmp, 'next-asar');
    await mkdir(path.join(nextRoot, 'node_modules', '@deepseek-ai', 'dsh-tool-executor-native', 'lib'), { recursive: true });
    await writeFile(path.join(nextRoot, 'package.json'), '{"name":"next"}\n', 'utf8');
    await writeFile(path.join(nextRoot, 'node_modules', '@deepseek-ai', 'dsh-tool-executor-native', 'lib', 'index.js'), 'export {};\n', 'utf8');
    const next = resolveDshBundle(nextRoot);
    assert.equal(next.layout, 'next');
    assert.equal(next.bundleRoot, path.join(nextRoot, 'node_modules', '@deepseek-ai'));
    assert.equal(next.manifestPath, path.join(nextRoot, 'package.json'));
    assert.equal(next.nativeToolPackage, 'dsh-tool-executor-native');
    assert.equal(next.hasNativeExecutor, true);
    assert.equal(next.hasSessionData, false);
    assert.equal(next.hasSessionProjection, false);

    const next04Root = path.join(tmp, 'next-04-asar');
    await mkdir(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-tool-registry-native', 'lib'), { recursive: true });
    await mkdir(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-session-data', 'lib'), { recursive: true });
    await mkdir(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-session-projection', 'lib'), { recursive: true });
    await writeFile(path.join(next04Root, 'package.json'), '{"name":"next-04"}\n', 'utf8');
    await writeFile(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js'), 'export {};\n', 'utf8');
    await writeFile(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-session-data', 'lib', 'index.js'), 'export {};\n', 'utf8');
    await writeFile(path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-session-projection', 'lib', 'index.js'), 'export {};\n', 'utf8');
    const next04 = resolveDshBundle(next04Root);
    assert.equal(next04.layout, 'next');
    assert.equal(next04.bundleRoot, path.join(next04Root, 'node_modules', '@deepseek-ai'));
    assert.equal(next04.manifestPath, path.join(next04Root, 'package.json'));
    assert.equal(next04.nativeToolPackage, 'dsh-tool-registry-native');
    assert.equal(next04.nativeExecutorPath, path.join(next04Root, 'node_modules', '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js'));
    assert.equal(next04.hasNativeExecutor, true);
    assert.equal(next04.hasSessionData, true);
    assert.equal(next04.hasSessionProjection, true);

    const flatLegacyRoot = path.join(tmp, 'flat-no-executor');
    await mkdir(path.join(flatLegacyRoot, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib'), { recursive: true });
    await writeFile(path.join(flatLegacyRoot, 'package.json'), '{"name":"flat"}\n', 'utf8');
    const flat = resolveDshBundle(flatLegacyRoot);
    assert.equal(flat.layout, 'next');
    assert.equal(flat.nativeToolPackage, null);
    assert.equal(flat.hasNativeExecutor, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('usesBatchToolExecution and mountToolExecutor distinguish legacy, 0.2.x executor, and 0.4.0-rc.2 root runtimes', async () => {
  assert.equal(usesBatchToolExecution({ execute() {} }), false);
  assert.equal(usesBatchToolExecution({ execute() {}, setExecutor() {} }), true);
  assert.equal(usesBatchToolExecution({ execute() {}, selectExecutor() {} }), true);
  assert.equal(usesBatchToolExecution({ execute() {}, setRoot() {} }), true);
  assert.equal(usesBatchToolExecution({ execute() {}, selectRoot() {} }), true);

  // Legacy ctx: skips native executor even if absent or supplied
  let mounted = null;
  const legacyCtx = {
    tools: { execute() {} },
    async plugin(mod) { mounted = mod; },
  };
  assert.equal(await mountToolExecutor(legacyCtx, { name: 'native-tool-executor' }), false);
  assert.equal(mounted, null);

  // Next 0.2.x ctx without native executor: fails fast
  const missingCtx = {
    tools: { execute() {}, setExecutor() {}, selectExecutor() {} },
    async plugin() {},
  };
  await assert.rejects(
    () => mountToolExecutor(missingCtx, undefined),
    /native tool executor plugin is missing/i,
  );

  // Next 0.4.0-rc.2 ctx without native registry: fails fast
  const missingRootCtx = {
    tools: { execute() {}, setRoot() {}, selectRoot() {} },
    async plugin() {},
  };
  await assert.rejects(
    () => mountToolExecutor(missingRootCtx, undefined),
    /native tool executor plugin is missing/i,
  );

  // Next 0.2.x ctx with native executor: mounts plugin and verifies selectExecutor()
  let selected = 0;
  let pluginArg = null;
  const nativePlugin = { name: 'native-tool-executor', inject: ['tools'], apply() {} };
  const nextCtx = {
    tools: {
      execute() {},
      setExecutor() {},
      selectExecutor() { selected += 1; return {}; },
    },
    async plugin(mod) { pluginArg = mod; },
  };
  assert.equal(await mountToolExecutor(nextCtx, nativePlugin), true);
  assert.equal(pluginArg, nativePlugin);
  assert.equal(selected, 1);

  // Next 0.4.0-rc.2 ctx with native tool registry: mounts plugin and verifies selectRoot()
  let rootSelected = 0;
  let rootPluginArg = null;
  const nativeRegistryPlugin = { name: 'native-tool-registry', inject: ['tools'], apply() {} };
  const next04Ctx = {
    tools: {
      execute() {},
      setRoot() {},
      selectRoot() { rootSelected += 1; return {}; },
    },
    async plugin(mod) { rootPluginArg = mod; },
  };
  assert.equal(await mountToolExecutor(next04Ctx, nativeRegistryPlugin), true);
  assert.equal(rootPluginArg, nativeRegistryPlugin);
  assert.equal(rootSelected, 1);
});

test('serializeBatchArguments and unwrapBatchResult handle JSON payloads and error cases', () => {
  assert.equal(serializeBatchArguments({ a: 1, b: undefined, c: 'ok' }), '{"a":1,"c":"ok"}');
  assert.equal(serializeBatchArguments(undefined), '{}');
  assert.equal(serializeBatchArguments('{"raw":true}'), '{"raw":true}');

  const native = { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'ok' }], meta: { k: 1 } };
  assert.equal(
    unwrapBatchResult({ results: [{ callId: 'call-1', result: native }], additionalContexts: [], concluded: false }, 'call-1'),
    native,
  );

  // Multiple entries selects matching callId
  const second = { isError: false, value: { id: 2 }, content: [{ type: 'text', text: 'two' }] };
  assert.equal(
    unwrapBatchResult({ results: [{ callId: 'other', result: native }, { callId: 'call-2', result: second }] }, 'call-2'),
    second,
  );

  // Mismatched callId or malformed batch throws
  assert.throws(() => unwrapBatchResult(null, 'call-1'), /invalid result/i);
  assert.throws(() => unwrapBatchResult({ results: [] }, 'call-1'), /did not return a result/i);
  assert.throws(() => unwrapBatchResult({ results: [{ callId: 'wrong-id', result: native }] }, 'call-1'), /did not return a result/i);
});

test('createToolExecutor bridges single MCP calls to DSH NEXT batch API and preserves legacy API', async () => {
  const controller = new AbortController();

  // Batch mode
  let capturedBatch;
  const batchTools = {
    setExecutor() {},
    async execute(input) {
      capturedBatch = input;
      return {
        results: [{
          callId: input.calls[0].id,
          result: {
            isError: false,
            value: { kind: 'foreground', exitCode: 0 },
            content: [{ type: 'text', text: 'hello' }],
            meta: { source: 'native' },
          },
        }],
        additionalContexts: [],
        concluded: false,
      };
    },
  };
  const batchExec = createToolExecutor(batchTools);
  const batchOut = await batchExec('job-42', 'pwsh', { command: 'Write-Output hi', extra: undefined }, controller.signal);
  assert.equal(capturedBatch.signal, controller.signal);
  assert.equal(Array.isArray(capturedBatch.calls), true);
  assert.equal(capturedBatch.calls.length, 1);
  assert.deepEqual(capturedBatch.calls[0], {
    id: 'job-42',
    name: 'pwsh',
    arguments: '{"command":"Write-Output hi"}',
  });
  assert.deepEqual(batchOut.value, { kind: 'foreground', exitCode: 0 });
  assert.equal(batchOut.isError, false);

  // Legacy mode
  let capturedLegacy;
  const legacyTools = {
    async execute(input) {
      capturedLegacy = input;
      return { isError: false, value: { legacy: true }, content: [{ type: 'text', text: 'legacy-ok' }] };
    },
  };
  const legacyExec = createToolExecutor(legacyTools);
  const argsObj = { file_path: 'a.txt' };
  const legacyOut = await legacyExec('job-7', 'read', argsObj, controller.signal);
  assert.deepEqual(capturedLegacy, {
    callId: 'job-7',
    name: 'read',
    arguments: argsObj,
    signal: controller.signal,
  });
  assert.deepEqual(legacyOut.value, { legacy: true });
});

test('nativeResult and executionResult handle error objects with empty content and native pwsh values', () => {
  const fallbackErr = nativeResult({
    isError: true,
    content: [],
    error: { message: 'Tool failed at C:\\work\\secret.txt', info: { name: 'HarnessError', code: 'E' } },
  }, 'C:\\work');
  assert.equal(fallbackErr.isError, true);
  assert.equal(fallbackErr.content[0].text, 'Tool failed at secret.txt');

  const pwshOk = executionResult('pwsh', {
    isError: false,
    content: [{ type: 'text', text: 'line1' }],
    value: {
      kind: 'foreground',
      cwd: 'C:\\work',
      exitCode: 0,
      timedOut: false,
      stdout: { text: 'line1', truncated: true, spillPath: 'C:\\tmp\\out.log' },
      stderr: { text: '', truncated: false },
    },
  });
  assert.equal(pwshOk.isError, false);
  assert.deepEqual(pwshOk.structuredContent, { kind: 'foreground', cwd: 'C:\\work', exitCode: 0, timedOut: false });
  assert.match(pwshOk.content[0].text, /Exit code: 0/);
  assert.match(pwshOk.content[0].text, /C:\\tmp\\out\.log/);
});

test('registerToolDispatcher works end-to-end with injectable batch ctx across pwsh, jobs, grep, write, read, edit', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-worker-dispatch-'));
  try {
    const sampleFile = path.join(workspace, 'note.txt');
    const initial = 'alpha\nbeta\n';
    await writeFile(sampleFile, initial, 'utf8');
    const ledger = new JobLedger(path.join(workspace, 'ledger.json'));
    const recorded = [];

    const ctx = createFakeContext({
      batch: true,
      async onExecute(input, c) {
        recorded.push(input);
        const call = input.calls[0];
        const parsed = JSON.parse(call.arguments);
        if (call.name === 'pwsh') {
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: 'pwsh-stdout' }],
                value: {
                  kind: 'foreground',
                  cwd: parsed.workdir,
                  exitCode: 0,
                  timedOut: false,
                  stdout: { text: 'pwsh-stdout', truncated: false },
                  stderr: { text: '', truncated: false },
                },
              },
            }],
          };
        }
        if (call.name === 'job_list') {
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: 'No jobs.' }],
                value: [],
              },
            }],
          };
        }
        if (call.name === 'grep') {
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: 'ignored raw render' }],
                value: {
                  matches: [
                    { path: 'note.txt', lineNumber: 1, line: 'alpha' },
                    { path: 'note.txt', lineNumber: 2, line: 'beta' },
                  ],
                },
              },
            }],
          };
        }
        if (call.name === 'read') {
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: '1: alpha\n2: beta' }],
                value: { path: parsed.file_path, offset: 1, lines: [], totalLines: 2 },
              },
            }],
          };
        }
        if (call.name === 'edit') {
          const target = await c.fs.resolve(parsed.file_path);
          const intent = await c.emitIntent('fs/edit-intent', target, { callId: call.id });
          assert.deepEqual(intent, { version: 'v1' });
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: `Edited ${parsed.file_path}` }],
                value: { path: parsed.file_path, before: 'alpha', after: 'ALPHA' },
              },
            }],
          };
        }
        if (call.name === 'write') {
          const target = await c.fs.resolve(parsed.file_path);
          await c.emitIntent('fs/write-intent', target, { callId: call.id });
          return {
            results: [{
              callId: call.id,
              result: {
                isError: false,
                content: [{ type: 'text', text: `Created ${parsed.file_path}` }],
                value: { path: parsed.file_path, operation: 'create', before: null, after: parsed.content },
              },
            }],
          };
        }
        throw new Error(`Unexpected tool ${call.name}`);
      },
    });

    const settings = {
      workspaceRoot: workspace,
      instructionsPath: sampleFile,
      foregroundWaitMs: 5_000,
    };
    const dispatch = registerToolDispatcher(ctx, settings, () => { throw new Error('unused'); }, ledger);
    const signal = new AbortController().signal;

    const pwshRes = await dispatch({ id: 'c1', name: 'dsh_pwsh', arguments: { command: 'Write-Output ok' } }, signal, 10_000);
    assert.equal(pwshRes.isError, false);
    assert.equal(pwshRes.structuredContent.exitCode, 0);
    assert.equal(recorded[0].calls[0].id, 'c1');
    assert.equal(recorded[0].calls[0].name, 'pwsh');
    assert.equal(recorded[0].signal, signal);

    const jobsRes = await dispatch({ id: 'c2', name: 'dsh_job_list', arguments: {} }, signal, 10_000);
    assert.deepEqual(jobsRes.structuredContent, { jobs: [] });

    const grepRes = await dispatch({ id: 'c3', name: 'dsh_grep', arguments: { pattern: 'a', limit: 1 } }, signal, 10_000);
    assert.equal(grepRes.structuredContent.total, 2);
    assert.equal(grepRes.structuredContent.next_offset, 1);

    const readRes = await dispatch({ id: 'c4', name: 'dsh_read', arguments: { file_path: 'note.txt' } }, signal, 10_000);
    assert.equal(readRes.structuredContent.sha256, sha256(initial));

    const editRes = await dispatch({
      id: 'c5',
      name: 'dsh_edit',
      arguments: { file_path: 'note.txt', old_string: 'alpha', new_string: 'ALPHA', expected_sha256: sha256(initial) },
    }, signal, 10_000);
    assert.equal(editRes.isError, false);

    const writeRes = await dispatch({
      id: 'c6',
      name: 'dsh_write',
      arguments: { file_path: 'new.txt', content: 'fresh' },
    }, signal, 10_000);
    assert.deepEqual(writeRes.structuredContent, { path: 'new.txt', operation: 'create' });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('registerToolDispatcher remains compatible with legacy DSH 2.0.18 single-call ctx.tools.execute', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-worker-legacy-'));
  try {
    const ledger = new JobLedger(path.join(workspace, 'ledger.json'));
    let legacyInput;
    const ctx = createFakeContext({
      batch: false,
      async onExecute(input) {
        legacyInput = input;
        return {
          isError: false,
          content: [{ type: 'text', text: 'legacy-pwsh' }],
          value: { kind: 'foreground', cwd: input.arguments.workdir, exitCode: 0, timedOut: false, stdout: { text: 'legacy-pwsh', truncated: false }, stderr: { text: '', truncated: false } },
        };
      },
    });
    const dispatch = registerToolDispatcher(ctx, { workspaceRoot: workspace, foregroundWaitMs: 5_000 }, () => {}, ledger);
    const signal = new AbortController().signal;
    const res = await dispatch({ id: 'legacy-1', name: 'dsh_pwsh', arguments: { command: 'echo hi' } }, signal, 10_000);
    assert.equal(res.isError, false);
    assert.equal(res.structuredContent.exitCode, 0);
    assert.equal(legacyInput.callId, 'legacy-1');
    assert.equal(legacyInput.name, 'pwsh');
    assert.equal(legacyInput.signal, signal);
    assert.equal(legacyInput.calls, undefined);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('registerToolDispatcher bridges batch execution for DSH 0.4.0-rc.2 setRoot/selectRoot tools service', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-worker-04-'));
  try {
    const ledger = new JobLedger(path.join(workspace, 'ledger.json'));
    let captured;
    const ctx = createFakeContext({
      batch: true,
      apiStyle: 'root',
      async onExecute(input) {
        captured = input;
        const call = input.calls[0];
        const parsed = JSON.parse(call.arguments);
        return {
          results: [{
            callId: call.id,
            result: {
              isError: false,
              content: [{ type: 'text', text: 'root-pwsh-ok' }],
              value: {
                kind: 'foreground',
                cwd: parsed.workdir,
                exitCode: 0,
                timedOut: false,
                stdout: { text: 'root-pwsh-ok', truncated: false },
                stderr: { text: '', truncated: false },
              },
            },
          }],
        };
      },
    });
    const dispatch = registerToolDispatcher(ctx, { workspaceRoot: workspace, foregroundWaitMs: 5_000 }, () => {}, ledger);
    const signal = new AbortController().signal;
    const res = await dispatch({ id: 'rc2-1', name: 'dsh_pwsh', arguments: { command: 'Write-Output ok' } }, signal, 10_000);
    assert.equal(res.isError, false);
    assert.equal(res.structuredContent.exitCode, 0);
    assert.equal(Array.isArray(captured.calls), true);
    assert.equal(captured.calls[0].id, 'rc2-1');
    assert.equal(captured.calls[0].name, 'pwsh');
    assert.equal(captured.signal, signal);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
