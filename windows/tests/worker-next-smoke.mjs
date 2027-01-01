import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  JobLedger,
  createDshRuntime,
  registerToolDispatcher,
  resolveDshBundle,
} from '../worker.mjs';

const DEFAULT_DSH_ASAR = 'D:\\Program Files\\DSH NEXT\\resources\\app.asar';
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAUElEQVR4nNXOQREAIAzAsFIFqEIiehGxB9coyNrnUiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDWLkBLPd4Bk4AAAAASUVORK5CYII=',
  'base64',
);

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const asText = (result) => result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');

async function loadRawDshNext(dshAppAsar, withNativeExecutor) {
  const bundle = resolveDshBundle(dshAppAsar);
  assert.equal(bundle.layout, 'next', 'Expected DSH NEXT bundle layout');
  assert.equal(bundle.hasNativeExecutor, true, 'Expected native tool registry/executor package in DSH NEXT');
  const load = (name) => import(pathToFileURL(path.join(bundle.bundleRoot, name, 'lib', 'index.js')).href);
  const [cordis, sessionData, sessionProjection, systemPrompt, runtime, nativeExecutor] = await Promise.all([
    load('cordis'),
    bundle.hasSessionData ? load('dsh-session-data') : Promise.resolve(undefined),
    bundle.hasSessionProjection ? load('dsh-session-projection') : Promise.resolve(undefined),
    load('dsh-system-prompt'),
    load('dsh-tools'),
    withNativeExecutor ? load(bundle.nativeToolPackage) : Promise.resolve(undefined),
  ]);
  const ctx = new cordis.Context();
  if (sessionData) {
    await ctx.plugin(sessionData.default ?? sessionData.SessionDataService ?? sessionData);
  }
  if (sessionProjection) {
    await ctx.plugin(sessionProjection.default ?? sessionProjection.SessionProjectionRegistry ?? sessionProjection);
  }
  await ctx.plugin(systemPrompt.default);
  await ctx.plugin(runtime.default);
  if (withNativeExecutor) {
    await ctx.plugin(nativeExecutor.default ?? nativeExecutor);
  }
  return { ctx, bundle };
}

const SMOKE_CASES = {
  async 'legacy-no-executor-fails'(env) {
    const { ctx, bundle } = await loadRawDshNext(env.dshAppAsar, false);
    try {
      let caught;
      try {
        await ctx.tools.execute({
          callId: 'legacy-no-exec',
          name: 'pwsh',
          arguments: { command: 'Write-Output nope' },
          signal: new AbortController().signal,
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, 'Expected DSH NEXT tools.execute without executor to throw');
      const expectedCode = bundle.nativeToolPackage === 'dsh-tool-registry-native'
        ? 'TOOL_REGISTRY_UNAVAILABLE'
        : 'TOOL_EXECUTOR_UNAVAILABLE';
      assert.equal(caught.code, expectedCode);
      return `rejected as expected with ${caught.name} (${caught.code})`;
    } finally {
      await ctx.fiber.dispose();
    }
  },

  async 'legacy-single-call-api-fails'(env) {
    const { ctx } = await loadRawDshNext(env.dshAppAsar, true);
    try {
      let caught;
      try {
        await ctx.tools.execute({
          callId: 'legacy-single',
          name: 'job_list',
          arguments: {},
          signal: new AbortController().signal,
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, 'Expected legacy single-call payload to reject');
      assert.equal(caught.name, 'ToolBatchExecutionError');
      assert.ok(caught.cause instanceof TypeError, `Expected TypeError cause, got ${caught.cause?.name}`);
      return `rejected as expected with ${caught.name} (cause: ${caught.cause.name}: ${caught.cause.message})`;
    } finally {
      await ctx.fiber.dispose();
    }
  },

  async 'next-runtime-file-lifecycle'(env) {
    const { dispatch } = env;
    const signal = new AbortController().signal;
    const initial = 'line-one\nsmoke-before\nline-three\n';
    const expected = 'line-one\nsmoke-after\nline-three\n';

    const created = await dispatch({ id: 'smk-w1', name: 'dsh_write', arguments: { file_path: 'sub/sample.txt', content: '' } }, signal, 15_000);
    assert.equal(created.isError, false);
    assert.equal(created.structuredContent?.operation, 'create');

    const updated = await dispatch({ id: 'smk-w2', name: 'dsh_write', arguments: { file_path: 'sub/sample.txt', content: initial } }, signal, 15_000);
    assert.equal(updated.isError, false);
    assert.equal(updated.structuredContent?.operation, 'update');

    const read1 = await dispatch({ id: 'smk-r1', name: 'dsh_read', arguments: { file_path: 'sub/sample.txt' } }, signal, 15_000);
    assert.equal(read1.isError, false);
    assert.equal(read1.structuredContent?.sha256, sha256(initial));
    assert.ok(asText(read1).includes('smoke-before'));

    const edited = await dispatch({
      id: 'smk-e1',
      name: 'dsh_edit',
      arguments: {
        file_path: 'sub/sample.txt',
        old_string: 'smoke-before',
        new_string: 'smoke-after',
        expected_sha256: read1.structuredContent.sha256,
      },
    }, signal, 15_000);
    assert.equal(edited.isError, false);
    assert.equal(await readFile(path.join(env.workspaceRoot, 'sub', 'sample.txt'), 'utf8'), expected);

    const read2 = await dispatch({ id: 'smk-r2', name: 'dsh_read', arguments: { file_path: 'sub/sample.txt' } }, signal, 15_000);
    assert.equal(read2.structuredContent?.sha256, sha256(expected));

    await assert.rejects(
      () => dispatch({
        id: 'smk-e2',
        name: 'dsh_edit',
        arguments: {
          file_path: 'sub/sample.txt',
          old_string: 'smoke-after',
          new_string: 'must-fail',
          expected_sha256: read1.structuredContent.sha256,
        },
      }, signal, 15_000),
      /version mismatch/i,
    );
    return 'write(create/update) + read + edit + stale-sha guard verified on disk';
  },

  async 'next-runtime-glob-and-grep'(env) {
    const { dispatch } = env;
    const signal = new AbortController().signal;
    const lines = Array.from({ length: 12 }, (_, idx) => `item-${String(idx + 1).padStart(2, '0')}`).join('\n') + '\n';
    await writeFile(path.join(env.workspaceRoot, 'search-target.txt'), lines, 'utf8');

    const glob = await dispatch({ id: 'smk-g1', name: 'dsh_glob', arguments: { path: '.', pattern: '*.txt' } }, signal, 15_000);
    assert.equal(glob.isError, false);
    assert.ok(asText(glob).includes('search-target.txt'));

    const page1 = await dispatch({
      id: 'smk-gr1',
      name: 'dsh_grep',
      arguments: { path: 'search-target.txt', pattern: '^item-', limit: 5, offset: 0 },
    }, signal, 15_000);
    assert.equal(page1.isError, false);
    assert.equal(page1.structuredContent?.total, 12);
    assert.equal(page1.structuredContent?.next_offset, 5);
    assert.ok(asText(page1).includes('item-05'));

    const page2 = await dispatch({
      id: 'smk-gr2',
      name: 'dsh_grep',
      arguments: { path: 'search-target.txt', pattern: '^item-', limit: 10, offset: 5 },
    }, signal, 15_000);
    assert.equal(page2.isError, false);
    assert.equal(page2.structuredContent?.next_offset, null);
    assert.ok(asText(page2).includes('item-06') && asText(page2).includes('item-12'));
    return 'glob + paged grep (12 matches split 5 + 7) verified';
  },

  async 'next-runtime-pwsh-foreground'(env) {
    const { dispatch } = env;
    const signal = new AbortController().signal;

    const ok = await dispatch({
      id: 'smk-p1',
      name: 'dsh_pwsh',
      arguments: { command: 'Write-Output "smoke-pwsh-ok"; $PWD.Path' },
    }, signal, 25_000);
    assert.equal(ok.isError, false);
    assert.equal(ok.structuredContent?.kind, 'foreground');
    assert.equal(ok.structuredContent?.exitCode, 0);
    assert.ok(asText(ok).includes('smoke-pwsh-ok'));
    assert.ok(asText(ok).includes('Exit code: 0'));

    const nonzero = await dispatch({
      id: 'smk-p2',
      name: 'dsh_pwsh',
      arguments: { command: '[Console]::Error.WriteLine("smoke-stderr"); exit 7' },
    }, signal, 25_000);
    assert.equal(nonzero.isError, false);
    assert.equal(nonzero.structuredContent?.exitCode, 7);
    assert.ok(asText(nonzero).includes('smoke-stderr'));
    assert.ok(asText(nonzero).includes('Exit code: 7'));
    return 'foreground exitCode=0 + non-zero exitCode=7 + stderr verified';
  },

  async 'next-runtime-jobs-lifecycle'(env) {
    const { dispatch } = env;
    const signal = new AbortController().signal;

    const promoted = await dispatch({
      id: 'smk-j1',
      name: 'dsh_pwsh',
      arguments: { command: 'Start-Sleep -Milliseconds 800; Write-Output "smoke-promoted"', timeoutMs: 200 },
    }, signal, 25_000);
    assert.equal(promoted.isError, false);
    assert.equal(promoted.structuredContent?.kind, 'promoted');
    const promotedId = promoted.structuredContent?.jobId;
    assert.ok(typeof promotedId === 'string' && promotedId.length > 0);

    const waited = await dispatch({
      id: 'smk-j2',
      name: 'dsh_job_output',
      arguments: { job_id: promotedId, wait: true, timeout_ms: 10_000 },
    }, signal, 25_000);
    assert.equal(waited.isError, false);
    assert.equal(waited.structuredContent?.job?.status, 'completed');
    assert.ok(asText(waited).includes('smoke-promoted'));

    const bg = await dispatch({
      id: 'smk-j3',
      name: 'dsh_pwsh',
      arguments: { command: 'Start-Sleep -Seconds 20', run_in_background: true },
    }, signal, 25_000);
    assert.equal(bg.isError, false);
    assert.equal(bg.structuredContent?.kind, 'background');
    const bgId = bg.structuredContent?.jobId;
    assert.ok(typeof bgId === 'string' && bgId.length > 0);

    try {
      const list = await dispatch({ id: 'smk-j4', name: 'dsh_job_list', arguments: {} }, signal, 15_000);
      assert.equal(list.isError, false);
      assert.ok(list.structuredContent?.jobs?.some((j) => j.id === bgId && j.status === 'running'));

      const killed = await dispatch({ id: 'smk-j5', name: 'dsh_job_kill', arguments: { job_id: bgId } }, signal, 15_000);
      assert.equal(killed.isError, false);
      assert.equal(killed.structuredContent?.outcome, 'cancellation-requested');

      const settled = await dispatch({
        id: 'smk-j6',
        name: 'dsh_job_output',
        arguments: { job_id: bgId, wait: true, timeout_ms: 10_000 },
      }, signal, 25_000);
      assert.equal(settled.isError, false);
      assert.equal(settled.structuredContent?.job?.status, 'killed');
    } finally {
      await dispatch({ id: 'smk-j7', name: 'dsh_job_kill', arguments: { job_id: bgId } }, signal, 10_000).catch(() => {});
    }
    return `promoted(${promotedId}) completed + background(${bgId}) listed & killed`;
  },

  async 'next-runtime-prompt-and-image'(env) {
    const { dispatch } = env;
    const signal = new AbortController().signal;

    const prompt = await dispatch({ id: 'smk-pr1', name: 'get_prompt', arguments: {} }, signal, 10_000);
    assert.equal(prompt.isError, false);
    assert.ok(asText(prompt).includes('SMOKE_AGENTS_MARKER'));

    await writeFile(path.join(env.workspaceRoot, 'tiny.png'), SAMPLE_PNG);
    const img = await dispatch({ id: 'smk-img1', name: 'dsh_read_image', arguments: { file_path: 'tiny.png' } }, signal, 15_000);
    assert.equal(img.isError, false);
    assert.equal(img.content[0]?.type, 'image');
    assert.equal(img.content[0]?.mimeType, 'image/png');

    const meta = await dispatch({
      id: 'smk-img2',
      name: 'dsh_read_image',
      arguments: { file_path: 'tiny.png', mode: 'metadata', max_edge: 32, max_chars: 2048 },
    }, signal, 15_000);
    assert.equal(meta.isError, false);
    const parsed = JSON.parse(asText(meta));
    assert.equal(parsed.format, 'JPEG');
    assert.equal(parsed.width, 32);
    return 'get_prompt + dsh_read_image(auto & metadata via sharp) verified';
  },

  async 'next-runtime-abort-handling'(env) {
    const { dispatch } = env;
    const controller = new AbortController();
    controller.abort(new Error('smoke-cancel'));
    const res = await dispatch({
      id: 'smk-ab1',
      name: 'dsh_pwsh',
      arguments: { command: 'Write-Output should-not-run' },
    }, controller.signal, 15_000);
    assert.equal(res.isError, true);
    assert.match(asText(res), /aborted/i);
    return `aborted signal settled cleanly with isError=true: ${asText(res)}`;
  },
};

async function main() {
  const args = process.argv.slice(2);
  const dshAppAsar = process.env.DSH_APP_ASAR || DEFAULT_DSH_ASAR;
  const selectedNames = args.length ? args : Object.keys(SMOKE_CASES);
  for (const name of selectedNames) {
    if (!Object.hasOwn(SMOKE_CASES, name)) {
      console.error(`Unknown smoke test: ${name}. Available: ${Object.keys(SMOKE_CASES).join(', ')}`);
      process.exitCode = 2;
      return;
    }
  }

  const needsRuntime = selectedNames.some((name) => name.startsWith('next-runtime-'));
  const originalCwd = process.cwd();
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-bridge-next-smoke-'));
  const instructionsPath = path.join(workspaceRoot, 'AGENTS.md');
  const ledgerPath = path.join(workspaceRoot, 'smoke-ledger.json');
  await writeFile(instructionsPath, '# Smoke Rules\nSMOKE_AGENTS_MARKER\n', 'utf8');

  let runtime;
  try {
    let dispatch;
    if (needsRuntime) {
      const settings = {
        dshAppAsar,
        workspaceRoot,
        instructionsPath,
        ledgerPath,
        foregroundWaitMs: 15_000,
        maxExecutionMs: 60_000,
      };
      runtime = await createDshRuntime(settings);
      assert.equal(runtime.bundle.layout, 'next');
      assert.equal(runtime.bundle.hasNativeExecutor, true);
      assert.equal(runtime.batchExecution, true);
      const ledger = new JobLedger(ledgerPath);
      dispatch = registerToolDispatcher(runtime.ctx, settings, runtime.requireDsh, ledger, { batch: runtime.batchExecution });
    }

    const env = { dshAppAsar, workspaceRoot, instructionsPath, dispatch };
    let passed = 0;
    for (const name of selectedNames) {
      const detail = await SMOKE_CASES[name](env);
      passed += 1;
      console.log(`PASS [${passed}/${selectedNames.length}] ${name}: ${detail}`);
    }
    console.log(`ALL ${passed} SMOKE TEST(S) PASSED`);
  } finally {
    if (runtime) await runtime.ctx.fiber.dispose().catch(() => {});
    try {
      process.chdir(originalCwd);
    } catch {
      // Ignore if original cwd vanished.
    }
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
