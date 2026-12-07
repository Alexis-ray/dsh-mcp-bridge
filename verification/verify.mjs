import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';

const TOOL_NAMES = [
  'dsh_edit', 'dsh_glob', 'dsh_grep', 'dsh_job_kill', 'dsh_job_list', 'dsh_job_output',
  'dsh_pwsh', 'dsh_read', 'dsh_read_image', 'dsh_write', 'get_prompt',
];
const MCP_OPTIONS = { timeout: 55_000 };
const SAMPLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAUElEQVR4nNXOQREAIAzAsFIFqEIiehGxB9coyNrnUiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDWLkBLPd4Bk4AAAAASUVORK5CYII=', 'base64');

class CheckFailure extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new CheckFailure(message);
}

function asText(result) {
  return result.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
}

function normalizedText(value) {
  return value.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function authorization(token) {
  return { Authorization: `Bearer ${token}` };
}

async function readSettings(path) {
  const raw = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const base = new URL(raw.baseUrl);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  requireCheck(base.protocol === 'https:' || (base.protocol === 'http:' && loopback),
    'baseUrl 必须使用 HTTPS，本机回环测试可使用 HTTP');
  requireCheck(!base.username && !base.password && !base.search && !base.hash && base.pathname === '/',
    'baseUrl 必须是无凭据和路径的站点地址');
  requireCheck(typeof raw.mcpToken === 'string' && /^\S+$/.test(raw.mcpToken), '缺少有效的 mcpToken');
  requireCheck(typeof raw.bridgeToken === 'string' && /^\S+$/.test(raw.bridgeToken), '缺少有效的 bridgeToken');
  requireCheck(raw.mcpToken !== raw.bridgeToken, 'MCP 和执行器凭据应独立');
  requireCheck(typeof raw.workspaceRoot === 'string' && isAbsolute(raw.workspaceRoot), 'workspaceRoot 必须是本机绝对路径');
  const instructionsPath = raw.instructionsPath ?? raw.promptPath ?? join(raw.workspaceRoot, 'AGENTS.md');
  requireCheck(typeof instructionsPath === 'string' && isAbsolute(instructionsPath), '守则文件必须是本机绝对路径');
  return { base, instructionsPath, workspaceRoot: raw.workspaceRoot, fixtureDirectory: raw.fixtureDirectory,
    mcpToken: raw.mcpToken, bridgeToken: raw.bridgeToken };
}

async function assertHttpStatus(base, path, headers, expectedStatus, label) {
  let response;
  try {
    response = await fetch(new URL(path, base), {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...headers },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'HTTP 请求超时' : 'HTTP 请求失败';
    throw new CheckFailure(`${label}时${reason}`);
  }
  await response.body?.cancel();
  requireCheck(response.status === expectedStatus, `${label}应返回 ${expectedStatus}，实际返回 ${response.status}`);
}

async function verifyAuthentication(settings) {
  const { base, mcpToken, bridgeToken } = settings;
  await assertHttpStatus(base, '/mcp', {}, 401, '无凭据访问 MCP');
  await assertHttpStatus(base, '/mcp', authorization(`invalid-${randomUUID()}`), 401, '错误凭据访问 MCP');
  await assertHttpStatus(base, '/mcp', authorization(bridgeToken), 401, '执行器凭据访问 MCP');
  await assertHttpStatus(base, '/bridge/v1/poll', authorization(mcpToken), 401, 'MCP 凭据访问执行器接口');
  await assertHttpStatus(base, '/mcp', { ...authorization(mcpToken), Origin: 'https://untrusted.invalid' }, 403, '非受信 Origin 请求');
  console.log('PASS 缺失凭据、错误凭据、角色混用和非受信 Origin 被拒绝');
}

function call(client, name, args) {
  return client.callTool({ name, arguments: args }, undefined, MCP_OPTIONS);
}

async function openClient(settings, client) {
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', settings.base), {
    requestInit: { headers: authorization(settings.mcpToken), redirect: 'error' },
  });
  await client.connect(transport, MCP_OPTIONS);
  await client.ping(MCP_OPTIONS);
  const result = await client.listTools({}, MCP_OPTIONS);
  const names = result.tools.map(({ name }) => name).sort();
  requireCheck(!result.nextCursor && JSON.stringify(names) === JSON.stringify(TOOL_NAMES), 'MCP 应提供约定的十一个工具');
  const imageTool = result.tools.find(({ name }) => name === 'dsh_read_image');
  requireCheck(['base64_json', 'base64_chunks', 'metadata'].every((mode) => imageTool.inputSchema.properties.mode.enum.includes(mode)),
    '图片工具缺少 JSON、分段或元数据模式');
  const prompt = result.tools.find(({ name }) => name === 'get_prompt');
  requireCheck(Object.keys(prompt.inputSchema.properties ?? {}).length === 0 && !prompt.inputSchema.required?.length,
    'get_prompt 应接受空对象');
  requireCheck(client.getInstructions()?.includes('get_prompt'), 'MCP 初始化说明缺少 get_prompt 指引');
  console.log('PASS 官方 MCP SDK 初始化、ping 和十一个工具发现');
}

async function verifyPrompt(client, instructionsPath) {
  const result = await call(client, 'get_prompt', {});
  requireCheck(!result.isError, 'get_prompt 执行失败');
  const text = normalizedText(asText(result));
  const instructions = normalizedText(await readFile(instructionsPath, 'utf8'));
  requireCheck(instructions.trim().length > 0, '本机守则为空');
  requireCheck(text.includes(instructions) || text.includes(instructions.trimEnd()), 'get_prompt 缺少完整的本机 AGENTS.md 原文');
  requireCheck(['expected_sha256', 'dsh_read', 'dsh_read_image', 'dsh_edit', 'dsh_glob', 'dsh_grep', 'dsh_write', 'dsh_pwsh', 'dsh_job_output']
    .every((term) => text.includes(term)),
    'get_prompt 缺少 DSH 工具和版本使用说明');
  console.log('PASS get_prompt 返回原版 AGENTS.md 和 DSH 工具说明');
}

async function verifyUnknownTool(client) {
  try {
    const result = await call(client, 'dsh_unknown_tool_for_test', {});
    requireCheck(result.isError === true && /unknown|not found|未公开|未知/i.test(asText(result)), '未公开的工具未被拒绝');
  } catch (error) {
    if (!(error instanceof McpError) || error.code !== -32602) throw error;
  }
  console.log('PASS 未公开工具被拒绝');
}

async function verifyFileTools(client, settings) {
  const marker = randomUUID();
  const fileName = `dsh-mcp-e2e-${marker}.txt`;
  const parent = resolve(settings.workspaceRoot, settings.fixtureDirectory ?? '.', `verify-${marker}`);
  const relativeParent = relative(settings.workspaceRoot, parent).replaceAll('\\', '/');
  requireCheck(!relativeParent.startsWith('../') && !isAbsolute(relativeParent), '验收目录需要位于工作区内');
  const filePath = join(parent, fileName);
  const fileArg = `${relativeParent}/${fileName}`;
  const beforeMarker = `mcp-before-${marker}`;
  const afterMarker = `mcp-after-${marker}`;
  const initial = `DSH MCP 真实验收\n${beforeMarker}\n保留的第三行\n`;
  const expected = initial.replace(beforeMarker, afterMarker);
  const create = await call(client, 'dsh_write', { file_path: fileArg, content: '' });
  requireCheck(!create.isError && create.structuredContent?.operation === 'create' && await readFile(filePath, 'utf8') === '',
    'dsh_write 未创建父目录和空文件');
  const overwrite = await call(client, 'dsh_write', { file_path: fileArg, content: initial });
  requireCheck(!overwrite.isError && overwrite.structuredContent?.operation === 'update' && await readFile(filePath, 'utf8') === initial,
    'dsh_write 未整份替换 UTF-8 文件');
  console.log(`PASS 经 MCP 新建目录和文件、整份写入并检查落盘 ${fileArg}`);

  const glob = await call(client, 'dsh_glob', { path: relativeParent, pattern: fileName });
  requireCheck(!glob.isError && asText(glob).includes(fileName), 'dsh_glob 没有返回创建的测试文件');
  const grep = await call(client, 'dsh_grep', { path: relativeParent, pattern: beforeMarker, include: fileName });
  requireCheck(!grep.isError && asText(grep).includes(fileName) && asText(grep).includes(beforeMarker), 'dsh_grep 没有返回测试文件中的标记');
  console.log('PASS dsh_glob 和 dsh_grep 定位本机测试文件');

  const read = await call(client, 'dsh_read', { file_path: fileArg });
  const version = read.structuredContent?.sha256;
  requireCheck(!read.isError && read.content.length === 1 && asText(read).includes(beforeMarker) &&
    asText(read).includes(`sha256: ${version}`) && version === sha256(initial), 'dsh_read 正文与 SHA-256 应位于同一文本块');
  const edit = await call(client, 'dsh_edit', { file_path: fileArg, old_string: beforeMarker, new_string: afterMarker, expected_sha256: version });
  requireCheck(!edit.isError, 'dsh_edit 使用当前 SHA-256 时失败');
  const readBack = await call(client, 'dsh_read', { file_path: fileArg });
  requireCheck(!readBack.isError && asText(readBack).includes(afterMarker) && readBack.structuredContent?.sha256 === sha256(expected),
    'MCP 读回的编辑内容或 SHA-256 不匹配');
  requireCheck((await readFile(filePath, 'utf8')) === expected, 'Windows 上的文件未按预期落盘');
  console.log('PASS 经 MCP 读取、编辑、重新读取，并核对 Windows 上的最终文件');

  const stale = await call(client, 'dsh_edit', { file_path: fileArg, old_string: afterMarker, new_string: 'stale-edit-must-fail', expected_sha256: version });
  requireCheck(stale.isError === true && /sha|version|lock|stale|changed|版本|冲突/i.test(asText(stale)), '过期 SHA-256 未得到明确拒绝');

  const outsideDir = join(tmpdir(), `dsh-mcp-outside-${marker}`);
  const outsideFile = join(outsideDir, 'absolute.txt');
  const outsideText = `outside-workspace-${marker}\n`;
  try {
    const createdOutside = await call(client, 'dsh_write', { file_path: outsideFile, content: outsideText });
    requireCheck(!createdOutside.isError && await readFile(outsideFile, 'utf8') === outsideText,
      '工作区外绝对路径写入未落地');
    const outsideRead = await call(client, 'dsh_read', { file_path: outsideFile });
    requireCheck(!outsideRead.isError && asText(outsideRead).includes(outsideText.trim()),
      '工作区外绝对路径读取应被允许');
    const outsideEdit = await call(client, 'dsh_edit', {
      file_path: outsideFile, old_string: `outside-workspace-${marker}`, new_string: `outside-edited-${marker}`,
      expected_sha256: outsideRead.structuredContent?.sha256,
    });
    requireCheck(!outsideEdit.isError && (await readFile(outsideFile, 'utf8')).includes(`outside-edited-${marker}`),
      '工作区外文件的 SHA 保护编辑应被允许');
    const outsideGlob = await call(client, 'dsh_glob', { path: outsideDir, pattern: '*.txt' });
    requireCheck(!outsideGlob.isError && asText(outsideGlob).includes('absolute.txt'),
      '工作区外绝对路径 glob 应被允许');
    console.log('PASS 绝对路径可读写工作区之外的任意位置');
  } finally {
    if (existsSync(outsideDir)) {
      await call(client, 'dsh_pwsh', {
        command: `Remove-Item -LiteralPath '${outsideDir}' -Recurse -Force`,
        description: 'Remove bridge verification fixture',
      });
    }
  }
  requireCheck(!existsSync(outsideDir), '工作区外验收目录未能清理');
  requireCheck((await readFile(filePath, 'utf8')) === expected, '越界测试后本机文件的内容发生变化');
  console.log('PASS 拒绝过期 SHA-256，落盘内容核对一致');
  return { parent, relativeParent };
}

async function verifyImagesAndSearch(client, { parent, relativeParent }, settings) {
  const imagePath = `${relativeParent}/preview.png`;
  await writeFile(join(parent, 'preview.png'), SAMPLE_PNG, { flag: 'wx' });
  const original = await call(client, 'dsh_read_image', { file_path: imagePath });
  const image = original.content[0];
  requireCheck(!original.isError && original.content.length === 1 && image.type === 'image' && image.mimeType === 'image/png' &&
    Buffer.from(image.data, 'base64').equals(SAMPLE_PNG), '小图未以单个原生 MCP 图片块无损返回');
  const resized = await call(client, 'dsh_read_image', { file_path: imagePath, max_edge: 16 });
  const preview = resized.content[0];
  requireCheck(!resized.isError && resized.content.length === 1 && preview.type === 'image' && preview.mimeType === 'image/png',
    '缩放后的截图未返回原生图片');
  const previewBytes = Buffer.from(preview.data, 'base64');
  requireCheck(previewBytes.readUInt32BE(16) === 16 && previewBytes.readUInt32BE(20) === 8,
    '返回图片的真实像素尺寸不符合等比缩放');
  console.log('PASS 原生图片块、原图字节及截图等比缩放');

  const googleImage = async (imageOptions = {}) => {
    const response = await fetch(new URL('/mcp', settings.base), {
      method: 'POST',
      headers: { ...authorization(settings.mcpToken), Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json', 'User-Agent': 'Google' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsh_read_image',
        arguments: { file_path: imagePath, ...imageOptions } } }),
      signal: AbortSignal.timeout(15_000),
    });
    requireCheck(response.ok, 'Google 图片兼容请求未得到成功响应');
    return (await response.json()).result;
  };
  const fallback = await googleImage();
  requireCheck(fallback?.content?.length === 1 && fallback.content[0].type === 'text' &&
    fallback.content[0].text.includes('Dominant color: blue (#104696)') && fallback.content[0].text.includes('Pixel grid'),
    'Google 兼容结果缺少由真实像素得到的单文本概览');
  const urlText = fallback.content[0].text.match(/https?:\/\/[^\s]+\/image-preview\/[a-zA-Z0-9_-]{32}/)?.[0];
  requireCheck(urlText, 'Google 兼容结果缺少预览链接');
  const imageUrl = new URL(urlText);
  requireCheck(imageUrl.origin === settings.base.origin && /^\/image-preview\/[\w-]{32}$/.test(imageUrl.pathname),
    '预览链接应位于当前 MCP 网关');
  const header = await fetch(imageUrl, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(15_000) });
  requireCheck(header.ok && header.headers.get('content-type') === 'image/png' && header.headers.get('cache-control') === 'no-store',
    '预览链接未返回正确的图片 MIME 或缓存策略');
  const download = await fetch(imageUrl, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  requireCheck(download.ok && Buffer.from(await download.arrayBuffer()).equals(SAMPLE_PNG), '预览链接返回的像素文件不匹配');
  const missing = await fetch(new URL('/image-preview/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', settings.base), {
    signal: AbortSignal.timeout(15_000),
  });
  await missing.body?.cancel();
  requireCheck(missing.status === 404, '未知预览标识应返回 404');
  console.log('PASS Google 单文本图片概览、像素颜色及实际可打开的预览链接');

  const encoded = await googleImage({ mode: 'base64', max_edge: 32, max_chars: 2048 });
  requireCheck(!encoded?.isError && encoded?.content?.length === 1 && encoded.content[0].type === 'text',
    'Base64 模式应返回一个文本块');
  const encodedText = encoded.content[0].text;
  const jpeg = Buffer.from(encodedText, 'base64');
  const metadata = encoded.structuredContent;
  requireCheck(encodedText === jpeg.toString('base64') && encodedText.length <= 2048 &&
    jpeg.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])) && jpeg.subarray(-2).equals(Buffer.from([0xff, 0xd9])) &&
    metadata?.mimeType === 'image/jpeg' && metadata.width === 32 && metadata.height === 16 &&
    metadata.base64Chars === encodedText.length && metadata.sha256 === sha256(jpeg),
  'Base64 文本、JPEG 完整性、尺寸或长度预算不符合预期');
  console.log('PASS Google 单文本 JPEG Base64 可直接完整解码');

  const jsonEncoded = await googleImage({ mode: 'base64_json', max_edge: 32, max_chars: 2048 });
  requireCheck(!jsonEncoded?.isError && jsonEncoded?.content?.length === 1 && jsonEncoded.content[0].type === 'text' &&
    !Object.hasOwn(jsonEncoded, 'structuredContent'), 'JSON 模式应把数据完整放进一个文本块');
  const imageData = JSON.parse(jsonEncoded.content[0].text);
  const jsonJpeg = Buffer.from(imageData.jpeg_base64, 'base64');
  requireCheck(imageData.format === 'JPEG' && imageData.width === 32 && imageData.height === 16 &&
    imageData.base64_chars === imageData.jpeg_base64.length && imageData.base64_chars <= 2048 &&
    imageData.sha256 === sha256(jsonJpeg) && jsonJpeg.equals(jpeg),
  'JSON 中的 jpeg_base64、尺寸、字节或校验值不符合预期');
  console.log('PASS Google 单文本 JSON 可提取 jpeg_base64 并完整解码');

  const metadataOnly = await googleImage({ mode: 'metadata', max_edge: 32, max_chars: 2048 });
  requireCheck(!metadataOnly?.isError && metadataOnly?.content?.length === 1 && metadataOnly.content[0].type === 'text',
    '元数据模式应返回单个文本块');
  const info = JSON.parse(metadataOnly.content[0].text);
  requireCheck(info.width === 32 && info.height === 16 && info.format === 'JPEG' && info.base64_chars === encodedText.length &&
    info.sha256 === sha256(jpeg) && !Object.hasOwn(info, 'jpeg_base64') && !Object.hasOwn(info, 'jpeg_base64_parts'),
  '元数据模式的尺寸或 JPEG 校验值不匹配');

  const segmented = await googleImage({ mode: 'base64_chunks', max_edge: 32, max_chars: 2048 });
  requireCheck(!segmented?.isError && segmented?.content?.length === 1 && segmented.content[0].type === 'text',
    '分段模式应返回单个 JSON 文本块');
  const chunkData = JSON.parse(segmented.content[0].text);
  requireCheck(Array.isArray(chunkData.jpeg_base64_parts) && chunkData.jpeg_base64_parts.length > 1 &&
    chunkData.jpeg_base64_parts.every((part) => typeof part === 'string' && part.length <= 128) &&
    chunkData.jpeg_base64_parts.join('') === encodedText && chunkData.sha256 === info.sha256,
  '分段 Base64 未能拼接成与原模式字节一致的 JPEG');
  console.log('PASS Google 纯元数据与单块分段 JSON，拼接 JPEG 和 SHA-256 完全一致');

  const logPath = `${relativeParent}/long-matches.txt`;
  const log = Array.from({ length: 151 }, (_, i) => `match-${String(i + 1).padStart(3, '0')}\n`).join('');
  const created = await call(client, 'dsh_write', { file_path: logPath, content: log });
  requireCheck(!created.isError, '无法建立 grep 验收日志');
  const page = await call(client, 'dsh_grep', { path: logPath, pattern: '^match-', limit: 120 });
  requireCheck(!page.isError && page.structuredContent?.total === 151 && page.structuredContent?.next_offset === 120 &&
    asText(page).includes('match-120'), 'grep 未返回超出原 100 条上限的匹配');
  const next = await call(client, 'dsh_grep', { path: logPath, pattern: '^match-', offset: 120, limit: 100 });
  requireCheck(!next.isError && next.structuredContent?.next_offset === null && asText(next).includes('match-121') &&
    asText(next).includes('match-151') && !asText(next).includes('match-120'), 'grep 后续分页有缺失或重复匹配');

  const glob = await call(client, 'dsh_glob', { path: '.', pattern: '*' });
  requireCheck(!glob.isError && glob.content.length === 1 && asText(glob).trim().length > 0, '根目录宽泛搜索未返回首批匹配');
  console.log('PASS 根目录宽泛查找和 grep 100 条后的分页');
}

async function pruneFixtures(settings) {
  const base = resolve(settings.workspaceRoot, settings.fixtureDirectory ?? '.');
  const cutoff = Date.now() - 86_400_000;
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  let pruned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('verify-')) continue;
    const directory = join(base, entry.name);
    const info = await stat(directory).catch(() => undefined);
    if (info === undefined || info.mtimeMs >= cutoff) continue;
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    pruned += 1;
  }
  if (pruned) console.log(`PASS 清理 ${pruned} 个超过一天的验收目录`);
}

async function verifyShellTools(client, settings, { parent, relativeParent }) {
  const foreground = await call(client, 'dsh_pwsh', {
    command: '$PWD.Path',
  });
  requireCheck(!foreground.isError && foreground.content.length === 1 && foreground.structuredContent?.exitCode === 0 &&
    asText(foreground).includes('Exit code: 0') && asText(foreground).toLowerCase().includes(resolve(settings.workspaceRoot).toLowerCase()),
    'PowerShell 标准输出与成功退出码应位于同一文本块');

  const failed = await call(client, 'dsh_pwsh', {
    workdir: relativeParent,
    command: '$PWD.Path; [Console]::Error.WriteLine("dsh-test-stderr"); exit 7',
  });
  requireCheck(!failed.isError && failed.content.length === 1 && failed.structuredContent?.exitCode === 7 &&
    asText(failed).toLowerCase().includes(parent.toLowerCase()) && asText(failed).includes('dsh-test-stderr') &&
    asText(failed).includes('Exit code: 7'),
  'PowerShell workdir、错误输出或非零退出码不正确');
  const buffered = await call(client, 'dsh_pwsh', {
    command: '[Console]::Out.Write(("dsh-stdout" + [char]10) * 5700); [Console]::Error.Write(("dsh-stderr" + [char]10) * 5700)',
  });
  const bufferedText = asText(buffered);
  requireCheck(!buffered.isError && buffered.content.length === 1 && buffered.structuredContent?.exitCode === 0 &&
    bufferedText.length >= 120_000 && bufferedText.includes('dsh-stdout') && bufferedText.includes('dsh-stderr'),
  '桥接未能返回 DSH 两路输出的正常大小');
  console.log('PASS 本机原生 PowerShell、默认与指定目录、stdout、stderr 和退出码');

  const promoted = await call(client, 'dsh_pwsh', {
    command: 'Start-Sleep -Milliseconds 900; Write-Output "dsh-promoted-output"', timeoutMs: 200,
  });
  const promotedId = promoted.structuredContent?.jobId;
  requireCheck(!promoted.isError && promoted.structuredContent?.kind === 'promoted' && promotedId,
    '长前台命令未转入后台');
  const output = await call(client, 'dsh_job_output', { job_id: promotedId, wait: true, timeout_ms: 8000 });
  requireCheck(!output.isError && output.structuredContent?.job?.status === 'completed' && asText(output).includes('dsh-promoted-output'),
    '后台任务未完成或未返回实际输出');

  const background = await call(client, 'dsh_pwsh', { command: 'Start-Sleep -Seconds 25', run_in_background: true });
  const jobId = background.structuredContent?.jobId;
  requireCheck(!background.isError && background.structuredContent?.kind === 'background' && jobId, '后台启动未返回任务 ID');
  try {
    const jobs = await call(client, 'dsh_job_list', {});
    requireCheck(!jobs.isError && jobs.structuredContent?.jobs?.some((job) => job.id === jobId && job.status === 'running'),
      '列表无法查到运行中的后台任务');
    const killed = await call(client, 'dsh_job_kill', { job_id: jobId });
    requireCheck(!killed.isError && killed.structuredContent?.outcome === 'cancellation-requested', '后台任务无法停止');
    const stopped = await call(client, 'dsh_job_output', { job_id: jobId, wait: true, timeout_ms: 8000 });
    requireCheck(!stopped.isError && stopped.structuredContent?.job?.status === 'killed', '后台任务未进入停止状态');
  } finally {
    await call(client, 'dsh_job_kill', { job_id: jobId }).catch(() => {});
  }
  console.log('PASS 自动转后台、显式后台、列任务、读输出和停止任务');
}

async function verifyOffline(client) {
  const result = await call(client, 'dsh_read', { file_path: 'dsh-mcp-offline-probe.txt' });
  requireCheck(result.isError === true && /offline|time[ -]?out|timed out|deadline|离线|超时|未连接/i.test(asText(result)),
    '执行器离线时 MCP 应返回明确的离线或超时结果');
  console.log('PASS 执行器离线后仍可发现工具，调用返回明确状态');
}

async function main() {
  const [mode, configPath, ...extra] = process.argv.slice(2);
  if (!['live', 'offline', 'online'].includes(mode) || !configPath || extra.length) {
    console.error('用法：node verify.mjs <live|offline|online> <settings.json 路径>');
    process.exitCode = 2;
    return;
  }

  const client = new Client({ name: 'dsh-mcp-bridge-verification', version: '1.0.0' });
  let stage = '读取验收设置';
  try {
    const settings = await readSettings(configPath);
    if (mode === 'live') {
      stage = '验证鉴权边界';
      await verifyAuthentication(settings);
    }
    stage = '初始化 MCP 和发现工具';
    await openClient(settings, client);
    if (mode === 'offline') {
      stage = '验证执行器离线结果';
      await verifyOffline(client);
      return;
    }
    stage = '比对工作区提示词';
    await verifyPrompt(client, settings.instructionsPath);
    if (mode === 'live') {
      stage = '验证未公开工具';
      await verifyUnknownTool(client);
      stage = '清理上次遗留的验收目录';
      await pruneFixtures(settings);
      stage = '验证文件读写和目录边界';
      const fixture = await verifyFileTools(client, settings);
      stage = '验证图片和搜索';
      await verifyImagesAndSearch(client, fixture, settings);
      stage = '验证 PowerShell 和后台任务';
      await verifyShellTools(client, settings, fixture);
    }
  } catch (error) {
    const detail = error instanceof CheckFailure ? `。${error.message}` : '';
    const code = error instanceof McpError ? `（MCP ${error.code}）` : '';
    console.error(`FAIL ${stage}${code}${detail}`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

export { CheckFailure, openClient, requireCheck, verifyFileTools, verifyImagesAndSearch, verifyPrompt, verifyShellTools, verifyUnknownTool };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
