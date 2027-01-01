import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { open, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Two hard-wired limits remain in this file on purpose, and neither is a capability
// limit: the MCP wire budget for one image payload (Gemini cannot accept a larger
// response) and the size of the instructions file. Everything else is a default that
// worker.settings.json can raise.
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_JOB_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_IMAGE_PAYLOAD_BYTES = 1_500_000;
const DEFAULT_IMAGE_EDGE = 1800;
const DEFAULT_BASE64_EDGE = 768;
const DEFAULT_BASE64_CHARS = 24_000;
const MAX_BASE64_CHARS = 2_000_000;
const GLOB_RESULT_LIMIT = 20_000;
const GLOB_PAGE_DEFAULT = 100;
const GREP_PAGE_DEFAULT = 100;
const GREP_PAGE_MAX = 20_000;
const GREP_LINE_PREVIEW = 1024;
const READ_LINES_DEFAULT = 2_000;
const GLOB_VCS_EXCLUDES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'];
// A day. The gateway's own call deadline is the tighter of the two when a caller
// only waits for the foreground result; background jobs are never capped.
const MAX_EXECUTION_MS = 86_400_000;
const LEASE_TRANSIT_ALLOWANCE_MS = 1_000;
// How long a foreground command is awaited before it is handed back as a job id.
// This must stay below an MCP client's own tool-call budget, otherwise the caller
// gives up first and never learns the outcome. 45 s leaves room for a ~60 s client.
// Passing timeoutMs explicitly still overrides it, up to the gateway deadline.
const FOREGROUND_WAIT_MS = 45_000;
const LEDGER_RETENTION_MS = 7 * 86_400_000;
const MAX_PATH_CHARS = 32_000;
const REQUEST_ID = /^[a-z0-9_-]{1,128}$/i;
const EXECUTION_TOOLS = new Set(['dsh_pwsh', 'dsh_job_list', 'dsh_job_output', 'dsh_job_kill']);
const TOOL_NAMES = new Set(['get_prompt', 'dsh_glob', 'dsh_grep', 'dsh_read', 'dsh_read_image', 'dsh_edit', 'dsh_write', ...EXECUTION_TOOLS]);
const IMAGE_MIME_TYPES = new Map([['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']]);
const PREVIEW_COLORS = [
  ['K', 'black', 15, 15, 15], ['D', 'dark gray', 55, 55, 55], ['G', 'gray', 120, 120, 120],
  ['L', 'light gray', 187, 187, 187], ['W', 'white', 245, 245, 245], ['R', 'red', 220, 50, 53],
  ['O', 'orange', 232, 135, 45], ['Y', 'yellow', 241, 220, 65], ['g', 'green', 72, 154, 77],
  ['C', 'cyan', 60, 197, 190], ['B', 'blue', 35, 88, 175], ['N', 'dark blue', 22, 38, 88],
  ['A', 'light blue', 144, 195, 228], ['V', 'purple', 128, 70, 174], ['P', 'pink', 230, 138, 182],
  ['M', 'brown', 120, 79, 49], ['T', 'tan', 202, 167, 127],
];

class RequestError extends Error {}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const samePath = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

function decodeText(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new RequestError('File is not UTF-8 text.');
  }
  if (text.includes('\0')) throw new RequestError('File contains binary data.');
  return text;
}

async function boundedFile(filePath, cap, signal) {
  const handle = await open(filePath, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new RequestError('Only regular files can be read.');
    if (opened.size > cap) throw new RequestError(`File is ${opened.size} bytes, over the ${cap}-byte limit.`);
    const bytes = Buffer.alloc(Math.min(opened.size + 1, cap + 1));
    let used = 0;
    while (used < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    return bytes.subarray(0, used);
  } finally {
    await handle.close();
  }
}

/** Anything Windows accepts as absolute: `C:\x`, `C:/x`, `\\server\share`, `\\?\C:\x`. */
function isAbsoluteUserPath(value) {
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/\/)/u.test(value);
}

/** Existence and type of one path, following symbolic links and junctions. */
async function inspectPath(candidate) {
  const info = await stat(candidate);
  if (!info.isDirectory() && !info.isFile()) {
    throw new RequestError('Only files and directories are supported.');
  }
  return info;
}

/**
 * Resolve a model-supplied path.
 *
 * Relative paths resolve against the workspace root; absolute paths address the whole
 * machine. There is deliberately no containment check: this bridge exists to let one
 * trusted agent drive one operator's own computer, and a path fence here would only
 * force the same work through `dsh_pwsh`, which has no fence either.
 */
async function resolveWorkspacePath(root, userPath, { allowMissing = false } = {}) {
  if (typeof userPath !== 'string' || userPath.length === 0 || userPath.length > MAX_PATH_CHARS ||
      userPath.includes('\0')) {
    throw new RequestError('Provide a file or directory path.');
  }
  const base = path.resolve(root);
  const candidate = path.resolve(base, userPath);
  const offset = path.relative(base, candidate);
  const inside = offset !== '' && !offset.startsWith(`..${path.sep}`) && offset !== '..' && !path.isAbsolute(offset);
  const display = offset === '' ? '.' : inside ? offset.replaceAll('\\', '/') : candidate;
  let info;
  try {
    info = await inspectPath(candidate);
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return { candidate, info: undefined, relative: display };
    throw error;
  }
  return { candidate, info, relative: display };
}

async function readSettings(filePath) {
  if (!filePath) throw new Error('Provide the trusted settings JSON path.');
  const settings = JSON.parse(decodeText(await boundedFile(path.resolve(filePath), MAX_PROMPT_BYTES)));
  if (!record(settings) || ['dshAppAsar', 'baseUrl', 'bridgeToken', 'workspaceRoot', 'instructionsPath'].some(
    (key) => typeof settings[key] !== 'string' || !settings[key].length,
  )) throw new Error('Required worker settings are missing.');
  if (!path.isAbsolute(settings.workspaceRoot) || !path.isAbsolute(settings.instructionsPath) || !path.isAbsolute(settings.dshAppAsar)) {
    throw new Error('The DSH application, workspace and instructions file require absolute settings paths.');
  }
  const baseUrl = new URL(settings.baseUrl);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(baseUrl.hostname);
  if ((baseUrl.protocol !== 'https:' && !(local && baseUrl.protocol === 'http:')) ||
      baseUrl.username || baseUrl.password || baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw new Error('baseUrl must be an HTTPS origin or a loopback HTTP origin.');
  }
  if (!/^[!-~]{16,256}$/u.test(settings.bridgeToken)) throw new Error('Invalid worker credential format.');
  const workspaceRoot = path.resolve(settings.workspaceRoot);
  if (!(await inspectPath(workspaceRoot)).isDirectory()) {
    throw new Error('The workspace root must be an existing directory.');
  }
  const instructionsPath = path.resolve(settings.instructionsPath);
  await inspectPath(instructionsPath);
  decodeText(await boundedFile(instructionsPath, MAX_PROMPT_BYTES));
  const milliseconds = (key, fallback) => {
    const value = settings[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < 1 || value > 604_800_000) {
      throw new Error(`${key} must be a positive integer number of milliseconds.`);
    }
    return value;
  };
  return {
    baseUrl, workspaceRoot, instructionsPath, bridgeToken: settings.bridgeToken, dshAppAsar: settings.dshAppAsar,
    maxExecutionMs: milliseconds('maxExecutionMs', MAX_EXECUTION_MS),
    foregroundWaitMs: milliseconds('foregroundWaitMs', FOREGROUND_WAIT_MS),
    // Beside the settings file by default, which is the unversioned config/ directory.
    ledgerPath: typeof settings.ledgerPath === 'string' && settings.ledgerPath.length
      ? path.resolve(settings.ledgerPath)
      : path.join(path.dirname(path.resolve(filePath)), 'longjobs.json'),
  };
}

function checkArguments(args, required, optional = []) {
  if (!record(args) || !required.every((key) => Object.hasOwn(args, key)) ||
      !Object.keys(args).every((key) => required.includes(key) || optional.includes(key))) {
    throw new RequestError('Invalid tool arguments.');
  }
}

function checkString(value, label, maxBytes, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.length) || value.includes('\0') ||
      Buffer.byteLength(value) > maxBytes || !value.isWellFormed()) {
    throw new RequestError(`Invalid ${label}.`);
  }
}

function nativeResult(result, root) {
  const content = [];
  for (const item of result.content ?? []) {
    if (item.type === 'text' && typeof item.text === 'string') {
      const text = root === undefined ? item.text : item.text.replaceAll(`${root}${path.sep}`, '').replaceAll(root, '.');
      content.push(text);
    }
  }
  if (!content.length) {
    const errorMessage = result.isError && typeof result.error?.message === 'string' && result.error.message.length
      ? (root === undefined ? result.error.message : result.error.message.replaceAll(`${root}${path.sep}`, '').replaceAll(root, '.'))
      : 'DSH reported an error.';
    return textResult(result.isError ? errorMessage : 'Operation completed.', !!result.isError);
  }
  return textResult(content.join('\n\n'), !!result.isError);
}

function appendText(result, text) {
  result.content[0].text += `\n\n${text}`;
}

function executionResult(name, result) {
  const response = nativeResult(result);
  if (result.isError) return response;
  if (name === 'pwsh') {
    const { kind, cwd, jobId, exitCode, timedOut, stdout, stderr } = result.value;
    response.structuredContent = Object.fromEntries(Object.entries({ kind, cwd, jobId, exitCode, timedOut })
      .filter(([, value]) => value !== undefined));
    if (typeof exitCode === 'number') {
      appendText(response, `Exit code: ${exitCode}`);
    }
    const spilled = [stdout, stderr]
      .filter((stream) => stream?.truncated)
      .map((stream) => stream.spillPath)
      .filter(Boolean);
    if (spilled.length) {
      appendText(response, `Output was truncated. Full text: ${spilled.join(', ')} (read it with dsh_read or Select-String instead of re-running the command).`);
    }
  } else if (name === 'job_list') {
    response.structuredContent = { jobs: result.value };
  } else if (name === 'job_output') {
    response.structuredContent = { job: result.value.job };
  } else {
    response.structuredContent = result.value;
  }
  return response;
}

function nearestPreviewColor(r, g, b) {
  let closest = 0;
  let bestDistance = Infinity;
  for (let index = 0; index < PREVIEW_COLORS.length; index++) {
    const [, , red, green, blue] = PREVIEW_COLORS[index];
    const distance = 2 * (r - red) ** 2 + 4 * (g - green) ** 2 + 3 * (b - blue) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      closest = index;
    }
  }
  return closest;
}

async function describePixels(sharp, data, width, height, signal) {
  const columns = Math.max(1, Math.min(32, Math.round(48 * width / height)));
  const rows = Math.max(1, Math.min(24, Math.round(columns * height / width / 2)));
  const pixels = await sharp(data).flatten({ background: '#ffffff' }).toColourspace('srgb')
    .resize(columns, rows, { fit: 'fill' }).raw().toBuffer();
  signal.throwIfAborted();
  const samples = PREVIEW_COLORS.map(() => ({ count: 0, red: 0, green: 0, blue: 0 }));
  const grid = [];
  for (let y = 0; y < rows; y++) {
    let row = '';
    for (let x = 0; x < columns; x++) {
      const index = (y * columns + x) * 3;
      const [r, g, b] = pixels.subarray(index, index + 3);
      const colorIndex = nearestPreviewColor(r, g, b);
      const sample = samples[colorIndex];
      sample.count++;
      sample.red += r;
      sample.green += g;
      sample.blue += b;
      row += PREVIEW_COLORS[colorIndex][0];
    }
    grid.push(row);
  }
  const palette = samples.map(({ count, red, green, blue }, index) => {
    if (!count) return null;
    const [symbol, name] = PREVIEW_COLORS[index];
    const hex = [red, green, blue].map((sum) => Math.round(sum / count).toString(16).padStart(2, '0')).join('');
    return { symbol, name, hex, count };
  }).filter(Boolean).sort((a, b) => b.count - a.count);
  const counts = palette.map(({ symbol, name, hex, count }) =>
    `${symbol} ${name} #${hex} (${(100 * count / (columns * rows)).toFixed(1)}%)`);
  return [
    'Approximate low-resolution preview sampled from image pixels.',
    `Dominant color: ${palette[0].name} (#${palette[0].hex})`,
    `Palette: ${counts.join(', ')}`,
    `Pixel grid (${columns} columns × ${rows} rows, top to bottom):`,
    ...grid,
  ].join('\n');
}

async function imageResult(sharp, target, data, mimeType, width, height, signal) {
  const pixelPreview = await describePixels(sharp, data, width, height, signal);
  return {
    content: [{ type: 'image', data: data.toString('base64'), mimeType }],
    structuredContent: { path: target.relative, width, height, mimeType, pixelPreview },
    isError: false,
  };
}

async function encodeBase64Jpeg(resize, target, mode, maxEdge, maxChars, signal) {
  const byteBudget = 3 * Math.floor(maxChars / 4);
  let edge = maxEdge;
  while (true) {
    const fitted = resize(edge).flatten({ background: '#ffffff' });
    let lastSize = 0;
    for (const quality of [82, 68, 54]) {
      signal.throwIfAborted();
      const { data, info } = await fitted.clone().jpeg({ quality }).toBuffer({ resolveWithObject: true });
      signal.throwIfAborted();
      lastSize = data.length;
      if (lastSize <= byteBudget) {
        const digest = sha256(data);
        const details = {
          path: target.relative,
          format: 'JPEG',
          width: info.width,
          height: info.height,
          base64_chars: 4 * Math.ceil(data.length / 3),
          sha256: digest,
        };
        if (mode === 'metadata') return textResult(JSON.stringify(details));

        const base64Text = data.toString('base64');
        if (mode === 'base64_json') {
          return textResult(JSON.stringify({ ...details, jpeg_base64: base64Text }));
        }
        if (mode === 'base64_chunks') {
          return textResult(JSON.stringify({ ...details, jpeg_base64_parts: base64Text.match(/.{1,128}/gu) }));
        }
        return {
          ...textResult(base64Text),
          structuredContent: {
            path: target.relative,
            width: info.width,
            height: info.height,
            mimeType: 'image/jpeg',
            encoding: 'base64',
            base64Chars: base64Text.length,
            sha256: digest,
          },
        };
      }
    }
    if (edge === 1) break;
    const scale = Math.min(0.8, 0.9 * Math.sqrt(byteBudget / lastSize));
    edge = Math.max(1, Math.floor(edge * scale));
  }
  throw new RequestError('A complete JPEG could not fit in max_chars. Try a larger text budget.');
}

async function readImage(requireDsh, target, { mode, maxEdge, maxChars }, signal) {
  const bytes = await boundedFile(target.candidate, MAX_IMAGE_FILE_BYTES, signal);
  let sharp;
  try {
    sharp = requireDsh('sharp');
  } catch {
    throw new RequestError('The DSH image decoder is unavailable.');
  }

  const metadata = await sharp(bytes).metadata().catch(() => {
    throw new RequestError('The file is not a readable image.');
  });
  const { format, width, height, pages, orientation } = metadata;
  const mimeType = IMAGE_MIME_TYPES.get(format);
  if (!mimeType && format !== 'gif') throw new RequestError('Supported image formats are PNG, JPEG, WebP, and GIF.');
  const resize = (edge) => sharp(bytes, { pages: 1 }).autoOrient().resize({
    width: edge, height: edge, fit: 'inside', withoutEnlargement: true,
  });
  if (mode !== 'auto') return encodeBase64Jpeg(resize, target, mode, maxEdge, maxChars, signal);

  if (mimeType && bytes.length <= MAX_IMAGE_PAYLOAD_BYTES && Math.max(width, height) <= maxEdge &&
      (pages ?? 1) === 1 && (orientation ?? 1) === 1) {
    return imageResult(sharp, target, bytes, mimeType, width, height, signal);
  }

  if (format === 'png' || format === 'gif' || metadata.hasAlpha) {
    signal.throwIfAborted();
    const { data, info } = await resize(maxEdge).png().toBuffer({ resolveWithObject: true });
    if (data.length <= MAX_IMAGE_PAYLOAD_BYTES) return imageResult(sharp, target, data, 'image/png', info.width, info.height, signal);
  }
  for (const scale of [1, 0.75, 0.5, 0.25]) {
    signal.throwIfAborted();
    const { data, info } = await resize(Math.max(1, Math.floor(maxEdge * scale)))
      .flatten({ background: '#ffffff' }).jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true });
    if (data.length <= MAX_IMAGE_PAYLOAD_BYTES) return imageResult(sharp, target, data, 'image/jpeg', info.width, info.height, signal);
  }
  throw new RequestError('The resized image still exceeds the MCP response size. Try a smaller max_edge.');
}

async function globWorkspace(requireDsh, directory, pattern, { offset, limit }, signal) {
  signal.throwIfAborted();
  const { rgPath } = requireDsh('@vscode/ripgrep');
  const executable = rgPath.replace(/\.asar(?=[\\/])/u, '.asar.unpacked');
  const exclusions = GLOB_VCS_EXCLUDES.flatMap((name) => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]);
  const child = spawn(executable, ['--no-config', '--files', `--glob=${pattern}`, '--no-ignore', '--hidden', ...exclusions, '--', '.'], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const done = new Promise((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  const stop = () => child.kill();
  signal.addEventListener('abort', stop, { once: true });
  const stopAt = offset + limit;
  try {
    const paths = [];
    let seen = 0;
    let more = false;
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line) continue;
      if (seen >= stopAt) {
        more = true;
        stop();
        break;
      }
      seen += 1;
      if (seen > offset) paths.push(line.replace(/^\.[\\/]/, '').replaceAll('\\', '/'));
    }
    const exitCode = await done;
    signal.throwIfAborted();
    if (!more && exitCode !== 0 && exitCode !== 1) throw new RequestError('File search failed. Check the glob pattern.');
    if (seen === 0) return textResult('No files matched.');
    if (paths.length === 0) {
      return textResult(`No files at offset ${offset}. ${seen === stopAt ? `At least ${seen} matched.` : `${seen} matched in total.`}`);
    }
    const end = offset + paths.length;
    const noun = seen === 1 && !more ? 'file' : 'files';
    const header = more
      ? `Showing ${offset + 1}-${end} of at least ${stopAt} ${noun}. Pass offset=${end} for the next page.`
      : `${seen} ${noun} matched. Showing ${offset + 1}-${end}.`;
    const footer = more ? '' : '';
    return {
      ...textResult(`${header}\n\n${paths.join('\n')}${footer}`),
      structuredContent: { showing: paths.length, offset, next_offset: more ? end : null },
    };
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await done;
  }
}

/** Bound one matched line for a paged grep row; the complete line stays in the file. */
function previewLine(line) {
  return line.length > GREP_LINE_PREVIEW
    ? `${line.slice(0, GREP_LINE_PREVIEW)} … (+${line.length - GREP_LINE_PREVIEW} chars)`
    : line;
}

function grepPage(matches, offset, limit) {
  const page = matches.slice(offset, offset + limit);
  const end = offset + page.length;
  const title = matches.length
    ? `Found ${matches.length} matches. Showing ${offset + 1}–${end}.`
    : 'No matches found.';
  const lines = page.map(({ path: matchPath, lineNumber, line }) => `${matchPath}:${lineNumber}: ${previewLine(line)}`);
  const nextOffset = end < matches.length ? end : null;
  if (nextOffset !== null) lines.push(`Next offset: ${nextOffset}`);
  return { ...textResult([title, ...lines].join('\n')), structuredContent: { total: matches.length, offset, next_offset: nextOffset } };
}

async function fileSnapshot(ctx, target, signal) {
  const native = await ctx.fs.resolve(target.candidate, { signal });
  if (!samePath(ctx.fs.processPath(native), target.candidate)) throw new RequestError('Path no longer resolves inside the workspace.');
  const first = await ctx.fs.stat(native, signal);
  if (first?.type !== 'file') throw new RequestError('The path must be an ordinary text file.');
  const bytes = await boundedFile(target.candidate, MAX_FILE_BYTES, signal);
  const second = await ctx.fs.stat(native, signal);
  if (first.version !== second?.version) throw new RequestError('File changed while it was being read. Try reading it again.');
  decodeText(bytes);
  return { native, version: first.version, sha256: sha256(bytes), size: bytes.length };
}

async function getPrompt(settings, args, signal) {
  checkArguments(args, []);
  await inspectPath(settings.instructionsPath);
  const rules = decodeText(await boundedFile(settings.instructionsPath, MAX_PROMPT_BYTES, signal));
  const guidance = [
    '# DSH MCP 工作区使用说明',
    '',
    '开始任务时调用 `get_prompt`。以下是 Windows 工作区的 Agent 守则。',
    `当前工作根目录是 \`${settings.workspaceRoot}\`。相对路径按该目录解析，\`.\` 表示根目录。`,
    '绝对路径（`C:\\...`、`D:\\...`、UNC）同样可用，整个本机都在可读写范围内，不受工作区限制。',
    '使用 `dsh_glob` 查找文件，使用 `dsh_grep` 查找匹配的文本。两者默认每页 100 条，需要更多用 `limit`（最多 20000）和 `offset`；结果末尾会给出下一页的 offset。',
    '`dsh_read` 默认返回前 2000 行，超过时结果会写明总行数和下一页的 offset。',
    '使用 `dsh_write` 新建文件或整份重写文件，提供 `file_path` 与完整的 UTF-8 `content`。',
    '使用 `dsh_read_image` 查看本机截图和图片，传相对 `file_path`。大图会自动等比缩放。',
    'Gemini 中需要把图片交给代码时，用 `dsh_read_image` 的 `mode: "base64_chunks"`，解析单个 JSON 文本块，拼接 `jpeg_base64_parts` 后解码。只需要核对 JPEG 尺寸或哈希时，用 `mode: "metadata"`。两者使用相同的 `max_edge` 和 `max_chars` 设置。',
    '编辑前先调用 `dsh_read`。将返回的 `sha256` 传给 `dsh_edit` 的 `expected_sha256`，并提供需要精确替换一次的 `old_string` 和 `new_string`。文件版本不符时重新读取，编辑后再次读取确认。',
    '使用 `dsh_pwsh` 在本机执行 PowerShell，`workdir` 默认为工作根目录，也可以传任意绝对路径。前台最长等待约 10 分钟，更长的命令传 `run_in_background: true`，之后用 `dsh_job_list` 查任务、`dsh_job_output` 读输出、`dsh_job_kill` 停止任务。',
    '',
    '# AGENTS.md 原文',
    '',
  ].join('\n');
  return textResult(`${guidance}\n${rules}`);
}

/**
 * Durable record of long-running work.
 *
 * A background pwsh job lives in the worker's memory, so a worker restart loses it
 * without a trace. The ledger cannot keep that process alive, but it makes the loss
 * visible: an entry still marked `running` after a restart is reported as
 * `interrupted` instead of silently disappearing. It is best effort by design —
 * a ledger write failure must never fail the tool call it describes.
 */
class JobLedger {
  constructor(filePath) {
    this.path = filePath;
    this.entries = undefined;
    this.tail = Promise.resolve();
  }

  async load() {
    if (this.entries !== undefined) return this.entries;
    try {
      const parsed = JSON.parse(decodeText(await boundedFile(this.path, MAX_FILE_BYTES)));
      this.entries = record(parsed) ? parsed : {};
    } catch {
      this.entries = {};
    }
    return this.entries;
  }

  update(mutate) {
    const run = this.tail.then(async () => {
      const entries = await this.load();
      const result = mutate(entries);
      const cutoff = Date.now() - LEDGER_RETENTION_MS;
      for (const [id, entry] of Object.entries(entries)) {
        if (Date.parse(entry.started ?? '') < cutoff) delete entries[id];
      }
      try {
        await writeFile(this.path, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
      } catch {
        // The ledger is advisory; a read-only config directory must not break tool calls.
      }
      return result;
    });
    this.tail = run.catch(() => {});
    return run;
  }

  track(id, entry) {
    return this.update((entries) => {
      entries[id] = { ...entry, started: new Date().toISOString(), outcome: 'running' };
    });
  }

  settle(id, outcome) {
    return this.update((entries) => {
      const entry = entries[id];
      if (entry === undefined || entry.outcome !== 'running') return;
      entry.outcome = outcome;
      entry.finished = new Date().toISOString();
    });
  }

  async unsettled() {
    await this.tail.catch(() => {});
    const entries = await this.load();
    return Object.entries(entries)
      .filter(([, entry]) => entry.outcome === 'running')
      .map(([id, entry]) => ({ id, ...entry }));
  }

  async markInterrupted() {
    const ids = [];
    await this.update((entries) => {
      for (const [id, entry] of Object.entries(entries)) {
        if (entry.outcome !== 'running') continue;
        entry.outcome = 'interrupted';
        entry.finished = new Date().toISOString();
        ids.push(id);
      }
    });
    this.interrupted = ids;
    return ids.length;
  }

  /** Hand the jobs a restart stranded to the caller once, then stop repeating them. */
  takeInterrupted() {
    const ids = this.interrupted ?? [];
    this.interrupted = [];
    const entries = this.entries ?? {};
    return ids
      .map((id) => ({ id, ...entries[id] }))
      .filter((entry) => typeof entry.command === 'string');
  }
}

/**
 * Keep the on-disk ledger in step with what the executor reported, and surface
 * long jobs that a restart left in limbo. Bookkeeping only: a ledger failure is
 * swallowed so it can never turn a successful command into a failed tool call.
 */
async function noteLongJob(ledger, nativeName, args, native, response) {
  try {
    const value = native.value ?? {};
    if (nativeName === 'pwsh') {
      if (typeof value.jobId !== 'string') return;
      await ledger.track(value.jobId, {
        command: typeof args.command === 'string' ? args.command : '',
        kind: value.kind,
      });
      appendText(response, `Tracked as long job ${value.jobId}. Poll dsh_job_output; if this worker restarts, dsh_job_list reports it as interrupted.`);
      return;
    }
    if (nativeName === 'job_output') {
      const status = value.job?.status;
      if (status === 'completed' || status === 'failed' || status === 'killed') {
        await ledger.settle(args.job_id, status);
      }
      return;
    }
    if (nativeName === 'job_kill') {
      await ledger.settle(args.job_id, 'killed');
      return;
    }
    if (nativeName === 'job_list') {
      const jobs = Array.isArray(value) ? value : [];
      const known = new Set(jobs.map((job) => job.id));
      const stranded = [...ledger.takeInterrupted(), ...await ledger.unsettled()]
        .filter((entry) => !known.has(entry.id));
      const orphans = stranded.filter((entry, index) => stranded.findIndex((other) => other.id === entry.id) === index);
      if (orphans.length === 0) return;
      const extra = orphans.map((entry) => ({
        id: entry.id,
        status: 'interrupted',
        label: entry.command,
        started: entry.started,
      }));
      response.structuredContent = { jobs: [...jobs, ...extra] };
      appendText(response,
        `${extra.length} long job(s) started before the last worker restart have an unknown outcome:\n`
        + extra.map((job) => `- ${job.id}: ${String(job.label).slice(0, 200)}`).join('\n')
        + '\nCheck their side effects before running them again.');
    }
  } catch {
    // Advisory only.
  }
}

function usesBatchToolExecution(tools) {
  return typeof tools?.setRoot === 'function'
    || typeof tools?.selectRoot === 'function'
    || typeof tools?.setExecutor === 'function'
    || typeof tools?.selectExecutor === 'function';
}

function serializeBatchArguments(args) {
  if (typeof args === 'string') return args;
  return JSON.stringify(args ?? {});
}

function unwrapBatchResult(batch, callId) {
  if (!record(batch) || !Array.isArray(batch.results)) {
    throw new Error('DSH tool batch execution returned an invalid result.');
  }
  const entry = batch.results.find((item) => record(item) && item.callId === callId)
    ?? (batch.results.length === 1 && record(batch.results[0]) && batch.results[0].callId === undefined
      ? batch.results[0]
      : undefined);
  if (!entry || !record(entry.result)) {
    throw new Error('DSH tool batch execution did not return a result for the call.');
  }
  return entry.result;
}

function createToolExecutor(tools, { batch = usesBatchToolExecution(tools) } = {}) {
  if (!batch) {
    return (id, name, args, signal) => tools.execute({ callId: id, name, arguments: args, signal });
  }
  return async (id, name, args, signal) => {
    const batchResult = await tools.execute({
      calls: [{ id, name, arguments: serializeBatchArguments(args) }],
      signal,
    });
    return unwrapBatchResult(batchResult, id);
  };
}

function registerToolDispatcher(ctx, settings, requireDsh, ledger, options) {
  const root = settings.workspaceRoot;
  let activeEdit;
  let activeWrite;
  ctx.on('fs/edit-intent', async (target, actor) => {
    const expected = activeEdit;
    if (!expected || actor?.callId !== expected.id || !samePath(ctx.fs.processPath(target), expected.path)) {
      throw new RequestError('Edit has no matching version check.');
    }
    await resolveWorkspacePath(root, expected.relative);
    expected.signal.throwIfAborted();
    return { version: expected.version };
  });
  ctx.on('fs/write-intent', async (target, actor) => {
    const expected = activeWrite;
    if (!expected || actor?.callId !== expected.id || !samePath(ctx.fs.processPath(target), expected.path)) {
      throw new RequestError('Write target changed before execution.');
    }
    await resolveWorkspacePath(root, expected.relative, { allowMissing: true });
    expected.signal.throwIfAborted();
  });
  const execute = createToolExecutor(ctx.tools, options);

  return async ({ id, name, arguments: args }, signal, executionMs) => {
    if (!TOOL_NAMES.has(name)) throw new RequestError('Unknown DSH tool.');
    if (name === 'get_prompt') return getPrompt(settings, args, signal);

    if (name === 'dsh_read_image') {
      checkArguments(args, ['file_path'], ['mode', 'max_edge', 'max_chars']);
      const mode = args.mode ?? 'auto';
      if (!['auto', 'base64', 'base64_json', 'base64_chunks', 'metadata'].includes(mode)) {
        throw new RequestError('Invalid image return mode.');
      }
      const maxEdge = args.max_edge ?? (mode === 'auto' ? DEFAULT_IMAGE_EDGE : DEFAULT_BASE64_EDGE);
      if (!Number.isSafeInteger(maxEdge) || maxEdge < 1 || maxEdge > 4096) throw new RequestError('Invalid maximum image edge.');
      const maxChars = args.max_chars ?? DEFAULT_BASE64_CHARS;
      if (!Number.isSafeInteger(maxChars) || maxChars < 512 || maxChars > MAX_BASE64_CHARS) {
        throw new RequestError('Invalid image text budget.');
      }
      const target = await resolveWorkspacePath(root, args.file_path);
      if (!target.info.isFile()) throw new RequestError('Path must identify an image file.');
      return readImage(requireDsh, target, { mode, maxEdge, maxChars }, signal);
    }

    if (EXECUTION_TOOLS.has(name)) {
      const waitBudget = Math.max(1, executionMs - LEASE_TRANSIT_ALLOWANCE_MS);
      const nativeName = name.slice(4);
      let nativeArgs = args;
      if (nativeName === 'pwsh') {
        checkArguments(args, ['command'], ['description', 'workdir', 'timeoutMs', 'run_in_background']);
        nativeArgs = {
          ...args,
          description: args.description ?? 'Run PowerShell command',
          workdir: path.resolve(root, args.workdir ?? '.'),
          timeoutMs: Math.min(args.timeoutMs ?? settings.foregroundWaitMs, waitBudget),
        };
      } else if (nativeName === 'job_output' && args.wait === true) {
        nativeArgs = { ...args, timeout_ms: Math.min(args.timeout_ms ?? settings.foregroundWaitMs, waitBudget) };
      }
      const native = await execute(id, nativeName, nativeArgs, signal);
      const response = executionResult(nativeName, native);
      if (!native.isError) await noteLongJob(ledger, nativeName, args, native, response);
      return response;
    }

    if (name === 'dsh_glob' || name === 'dsh_grep') {
      const glob = name === 'dsh_glob';
      checkArguments(args, ['pattern'], glob ? ['path', 'offset', 'limit'] : ['path', 'include', 'limit', 'offset']);
      checkString(args.pattern, 'search pattern', 4096);
      if (args.include !== undefined) checkString(args.include, 'grep filter', 1024);
      if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
        throw new RequestError('Invalid offset.');
      }
      const requested = args.limit === undefined ? (glob ? GLOB_PAGE_DEFAULT : GREP_PAGE_DEFAULT) : args.limit;
      const cap = glob ? GLOB_RESULT_LIMIT : GREP_PAGE_MAX;
      if (!Number.isSafeInteger(requested) || requested < 1) throw new RequestError('Invalid limit.');
      const limit = Math.min(requested, cap);
      const offset = args.offset ?? 0;
      const target = await resolveWorkspacePath(root, args.path ?? '.');
      // Glob always runs through our own ripgrep so that a relative and an absolute
      // starting directory behave identically.
      if (glob) {
        if (!target.info.isDirectory()) throw new RequestError('Glob path must be a directory.');
        return globWorkspace(requireDsh, target.candidate, args.pattern, { offset, limit }, signal);
      }
      const { limit: _limit, offset: _offset, ...searchArgs } = args;
      const result = await execute(id, 'grep', { ...searchArgs, path: target.relative }, signal);
      // Always page: the native render would otherwise return every retained match
      // at once, which is the single largest token sink in this bridge.
      if (result.isError) return nativeResult(result, root);
      return grepPage(result.value.matches, offset, limit);
    }

    const read = name === 'dsh_read';
    const write = name === 'dsh_write';
    const required = read ? ['file_path'] : write ? ['file_path', 'content'] : ['file_path', 'old_string', 'new_string', 'expected_sha256'];
    checkArguments(args, required, read ? ['offset', 'limit'] : write ? [] : ['replace_all']);
    const target = await resolveWorkspacePath(root, args.file_path, { allowMissing: write });
    if (target.info !== undefined && !target.info.isFile()) throw new RequestError('Path must identify a regular text file.');
    if (write) {
      checkString(args.content, 'content', MAX_FILE_BYTES, true);
      signal.throwIfAborted();
      activeWrite = { id, path: target.candidate, relative: target.relative, signal };
      try {
        const result = await execute(id, 'write', { file_path: target.candidate, content: args.content }, signal);
        const response = nativeResult(result, root);
        if (!result.isError) response.structuredContent = { path: target.relative, operation: result.value.operation };
        return response;
      } finally {
        activeWrite = undefined;
      }
    }
    const snapshot = await fileSnapshot(ctx, target, signal);

    if (read) {
      if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 1)) throw new RequestError('Invalid read offset.');
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 200_000)) throw new RequestError('Invalid read limit.');
      const offset = args.offset ?? 1;
      const limit = args.limit ?? READ_LINES_DEFAULT;
      const response = nativeResult(await execute(id, 'read', { ...args, offset, limit, file_path: target.candidate }, signal), root);
      if (response.isError) return response;
      if (snapshot.version !== (await ctx.fs.stat(snapshot.native, signal))?.version) {
        throw new RequestError('File changed while it was being read. Try reading it again.');
      }
      response.structuredContent = { path: target.relative, sha256: snapshot.sha256 };
      appendText(response, `sha256: ${snapshot.sha256}`);
      // The native read already ends with "(Showing lines X-Y of N. Use offset=...)"
      // whenever it did not reach EOF, so no extra footer is added here.
      return response;
    }

    checkString(args.old_string, 'old_string', MAX_FILE_BYTES);
    checkString(args.new_string, 'new_string', MAX_FILE_BYTES, true);
    if (typeof args.expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(args.expected_sha256) ||
        args.expected_sha256.toLowerCase() !== snapshot.sha256) {
      throw new RequestError('File version mismatch. Read it again before editing.');
    }
    if (snapshot.size + Buffer.byteLength(args.new_string) > MAX_FILE_BYTES) {
      throw new RequestError('Edit may make the file exceed the allowed size.');
    }
    signal.throwIfAborted();
    activeEdit = { id, path: target.candidate, relative: target.relative, version: snapshot.version, signal };
    try {
      return nativeResult(await execute(id, 'edit', {
        file_path: target.candidate,
        old_string: args.old_string,
        new_string: args.new_string,
        replace_all: args.replace_all === true,
      }, signal), root);
    } finally {
      activeEdit = undefined;
    }
  };
}

async function readJob(response) {
  const reader = response.body.getReader();
  const chunks = [];
  try {
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JOB_BYTES) throw new Error('Job exceeds the wire limit.');
      chunks.push(value);
    }
    const job = JSON.parse(decodeText(Buffer.concat(chunks, size)));
    if (!record(job) || typeof job.id !== 'string' || !REQUEST_ID.test(job.id) || typeof job.name !== 'string') {
      throw new Error('Invalid job received.');
    }
    if (job.remaining_ms !== undefined && (!Number.isSafeInteger(job.remaining_ms) || job.remaining_ms < 0)) {
      throw new Error('Invalid job lease.');
    }
    return job;
  } finally {
    await reader.cancel();
  }
}

function relayPost(settings, endpoint, json, signal, timeout) {
  return fetch(new URL(`/bridge/v1/${endpoint}`, settings.baseUrl), {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.bridgeToken}`, 'Content-Type': 'application/json' },
    body: json,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  });
}

async function completeJob(settings, job, result, signal) {
  let body = JSON.stringify({ id: job.id, result });
  if (Buffer.byteLength(body) > MAX_RESULT_BYTES) {
    body = JSON.stringify({ id: job.id, result: textResult('Tool result is too large. Narrow the operation.', true) });
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await relayPost(settings, 'complete', body, signal, 2_500);
      await response.body?.cancel();
      if (response.status === 204) return true;
      if (response.status < 500 && response.status !== 429) return false;
    } catch {
      if (signal.aborted) return false;
    }
    await delay(500 * (attempt + 1), undefined, { signal });
  }
  return false;
}

async function poll(settings, dispatch, signal) {
  let online = false;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const response = await relayPost(settings, 'poll', '{}', signal, 27_000);
      if (response.status !== 204 && response.status !== 200) {
        await response.body?.cancel();
        throw new Error('Polling was rejected.');
      }
      if (!online) console.log('worker connected');
      online = true;
      failures = 0;
      if (response.status === 204) continue;
      const job = await readJob(response);
      let result;
      try {
        const executionMs = job.remaining_ms === undefined ? settings.maxExecutionMs
          : Math.min(settings.maxExecutionMs, job.remaining_ms - LEASE_TRANSIT_ALLOWANCE_MS);
        if (executionMs <= 0) throw new RequestError('Tool lease expired before execution.');
        result = await dispatch(job, AbortSignal.any([signal, AbortSignal.timeout(executionMs)]), executionMs);
      } catch (error) {
        const message = error instanceof RequestError ? error.message
          : error.code === 'ENOENT' ? 'The workspace path does not exist.'
          : 'Tool execution failed or reached its deadline.';
        result = textResult(message, true);
      }
      const accepted = await completeJob(settings, job, result, signal);
      const name = TOOL_NAMES.has(job.name) ? job.name : 'unknown';
      console.log(`${job.id} ${name} ${result.isError ? 'error' : 'ok'}${accepted ? '' : ' delivery-unconfirmed'}`);
    } catch {
      if (signal.aborted) break;
      online = false;
      if (++failures === 1) console.error('worker could not reach or poll relay');
      await delay(Math.min(1000 * 2 ** Math.min(failures - 1, 4), 10_000), undefined, { signal }).catch(() => {});
    }
  }
}

function resolveDshBundle(dshAppAsar) {
  const legacyBundle = path.join(dshAppAsar, 'dsh', 'node_modules', '@deepseek-ai');
  const legacy = existsSync(legacyBundle);
  const bundleRoot = legacy
    ? legacyBundle
    : path.join(dshAppAsar, 'node_modules', '@deepseek-ai');
  const legacyManifest = path.join(dshAppAsar, 'dsh', 'package.json');
  const manifestPath = existsSync(legacyManifest)
    ? legacyManifest
    : path.join(dshAppAsar, 'package.json');
  const nativeRegistryPath = path.join(bundleRoot, 'dsh-tool-registry-native', 'lib', 'index.js');
  const legacyExecutorPath = path.join(bundleRoot, 'dsh-tool-executor-native', 'lib', 'index.js');
  const hasNativeRegistry = existsSync(nativeRegistryPath);
  const hasLegacyExecutor = existsSync(legacyExecutorPath);
  const nativeToolPackage = hasNativeRegistry
    ? 'dsh-tool-registry-native'
    : hasLegacyExecutor
      ? 'dsh-tool-executor-native'
      : null;
  const nativeExecutorPath = hasNativeRegistry ? nativeRegistryPath : legacyExecutorPath;
  const sessionDataPath = path.join(bundleRoot, 'dsh-session-data', 'lib', 'index.js');
  const sessionProjectionPath = path.join(bundleRoot, 'dsh-session-projection', 'lib', 'index.js');
  return {
    layout: legacy ? 'legacy' : 'next',
    bundleRoot,
    manifestPath,
    nativeToolPackage,
    nativeExecutorPath,
    hasNativeExecutor: nativeToolPackage !== null,
    hasSessionData: existsSync(sessionDataPath),
    hasSessionProjection: existsSync(sessionProjectionPath),
  };
}

async function mountToolExecutor(ctx, nativeExecutor) {
  if (!usesBatchToolExecution(ctx.tools)) return false;
  if (!nativeExecutor) {
    throw new Error('Required DSH native tool executor plugin is missing.');
  }
  await ctx.plugin(nativeExecutor.default ?? nativeExecutor);
  if (typeof ctx.tools.selectRoot === 'function') {
    ctx.tools.selectRoot();
  } else if (typeof ctx.tools.selectExecutor === 'function') {
    ctx.tools.selectExecutor();
  }
  return true;
}

async function createDshRuntime(settings) {
  const bundle = resolveDshBundle(settings.dshAppAsar);
  const requireDsh = createRequire(pathToFileURL(bundle.manifestPath));
  const load = (name) => import(pathToFileURL(path.join(bundle.bundleRoot, name, 'lib', 'index.js')).href);
  const [cordis, systemPrompt, runtime, localFs, localSubprocess, fileTools, searchTools,
    localPwsh, shellEnv, localJobs, pwshTool, jobTools, nativeExecutor, sessionData, sessionProjection] = await Promise.all([
    ...['cordis', 'dsh-system-prompt', 'dsh-tools', 'dsh-fs-local', 'dsh-subprocess-local', 'dsh-tool-fs', 'dsh-tool-fs-search',
      'dsh-pwsh-local', 'dsh-shell-env', 'dsh-jobs-local', 'dsh-tool-pwsh', 'dsh-tool-jobs'].map(load),
    bundle.nativeToolPackage ? load(bundle.nativeToolPackage) : Promise.resolve(undefined),
    bundle.hasSessionData ? load('dsh-session-data') : Promise.resolve(undefined),
    bundle.hasSessionProjection ? load('dsh-session-projection') : Promise.resolve(undefined),
  ]);
  process.chdir(settings.workspaceRoot);
  const ctx = new cordis.Context();
  try {
    if (sessionData) {
      await ctx.plugin(sessionData.default ?? sessionData.SessionDataService ?? sessionData);
    }
    if (sessionProjection) {
      await ctx.plugin(sessionProjection.default ?? sessionProjection.SessionProjectionRegistry ?? sessionProjection);
    }
    await ctx.plugin(systemPrompt.default);
    await ctx.plugin(runtime.default);
    if (!ctx.tools) {
      throw new Error('DSH tools service did not activate.');
    }
    const batchExecution = await mountToolExecutor(ctx, nativeExecutor);
    ctx.provide('workingDirectory', { ensure: () => settings.workspaceRoot });
    await ctx.plugin(localFs.default, { cwd: settings.workspaceRoot });
    await ctx.plugin(localSubprocess.default);
    await ctx.plugin(localPwsh.default, { cwd: settings.workspaceRoot });
    await ctx.plugin(shellEnv);
    await ctx.plugin(localJobs.default);
    await ctx.plugin(pwshTool);
    await ctx.plugin(jobTools, { completionDelivery: 'quiet' });
    await ctx.plugin(fileTools, { readImage: false, readMaxBytes: 1024 * 1024, readLimit: 200_000 });
    await ctx.plugin(searchTools, { sampleOverCapGlobResults: true, globMaxResults: GLOB_RESULT_LIMIT, grepMaxMatches: GREP_PAGE_MAX, grepMaxLineBytes: GREP_LINE_PREVIEW, rawOutputMaxBytes: 64 * 1024 * 1024 });
    if (![...TOOL_NAMES].filter((name) => !['get_prompt', 'dsh_read_image'].includes(name)).every((name) => ctx.tools.get(name.slice(4)))) {
      throw new Error('Required DSH tools did not register.');
    }
    return { ctx, requireDsh, bundle, batchExecution };
  } catch (error) {
    await ctx.fiber.dispose().catch(() => {});
    throw error;
  }
}

async function boot(settings) {
  const { ctx, requireDsh, batchExecution } = await createDshRuntime(settings);
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  let running;
  const ledger = new JobLedger(settings.ledgerPath);
  const interrupted = await ledger.markInterrupted();
  if (interrupted) {
    console.log(`${interrupted} long job(s) did not survive the previous restart; dsh_job_list reports them as interrupted`);
  }
  await ctx.plugin({
    name: 'dsh-mcp-bridge',
    inject: ['tools', 'fs'],
    apply(pluginCtx) {
      const dispatch = registerToolDispatcher(pluginCtx, settings, requireDsh, ledger, { batch: batchExecution });
      pluginCtx.effect(() => {
        running = poll(settings, dispatch, shutdown.signal);
        return () => shutdown.abort();
      });
    },
  });
  if (!running) throw new Error('Bridge plugin did not start.');
  console.log('worker ready: DSH files, PowerShell and jobs; get_prompt');
  try {
    await running;
  } finally {
    await ctx.fiber.dispose();
  }
}

function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  const entryPath = path.resolve(argv1);
  if (samePath(selfPath, entryPath)) return true;
  try {
    return samePath(realpathSync(selfPath), realpathSync(entryPath));
  } catch {
    return false;
  }
}

export {
  JobLedger,
  RequestError,
  boot,
  createDshRuntime,
  createToolExecutor,
  executionResult,
  mountToolExecutor,
  nativeResult,
  registerToolDispatcher,
  resolveDshBundle,
  serializeBatchArguments,
  unwrapBatchResult,
  usesBatchToolExecution,
};

if (isMainModule()) {
  try {
    await boot(await readSettings(process.argv[2]));
  } catch (error) {
    // Externally supplied values and credential-bearing requests never go into logs.
    const safeCode = typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? ` (${error.code})` : '';
    console.error(`worker startup or shutdown failed${safeCode}`);
    process.exitCode = 1;
  }
}
