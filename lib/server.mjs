import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { VERSION, argumentError, validateDefinition, validatePair, validateText, LEVELS, TASKS, ROLES } from './codex.mjs';
import { createAccountController } from './accounts.mjs';
import { scopeContext } from './scopes.mjs';

const CLI = fileURLToPath(new URL('../bin/agent-fit.mjs', import.meta.url));
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const allowed = {
  status: ['details'], list: [], show: ['mode'], explain: ['mode', 'level', 'task', 'role'],
  setup: ['mode', 'expectRevision', 'dryRun'], set: ['mode', 'expectRevision', 'dryRun'],
  create: ['name', 'from', 'expectRevision', 'dryRun'],
  configure: ['mode', 'definition', 'level', 'model', 'effort', 'fallbackModel', 'fallbackEffort', 'clearFallback', 'expectRevision', 'dryRun'],
  catalog: ['expectRevision'],
  efforts: ['name', 'efforts', 'clearEfforts', 'expectRevision', 'expectCatalog'],
  frontier: ['name', 'dryRun', 'apply', 'expectRevision', 'expectCatalog'],
  restore: ['expectRevision', 'dryRun'], verify: ['expectRevision'],
  clear: ['expectRevision', 'dryRun'], delete: ['mode', 'expectRevision', 'dryRun'],
};
for (const action of ['status', 'list', 'show', 'explain', 'set', 'create', 'configure', 'clear', 'delete', 'verify']) allowed[action].push('scope');
const writing = new Set(['setup', 'set', 'create', 'configure', 'clear', 'delete', 'restore', 'efforts', 'frontier']);
const booleanFields = new Set(['details', 'dryRun', 'clearFallback', 'clearEfforts']);
const required = { catalog: ['expectRevision'], efforts: ['name', 'expectCatalog'], frontier: ['name', 'expectCatalog'], show: ['mode'], set: ['mode'], delete: ['mode'], create: ['name'], configure: ['mode'], explain: ['level'], verify: ['expectRevision'] };

export function actionCommand(body, { home, project, thread = null }) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['action', 'params'].includes(k)) || !Object.hasOwn(allowed, body.action)) throw argumentError('网页动作无效。');
  const params = body.params ?? {};
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(k => !allowed[body.action].includes(k))) throw argumentError('网页动作参数无效。');
  for (const [key, value] of Object.entries(params)) {
    if (booleanFields.has(key)) { if (typeof value !== 'boolean') throw argumentError('布尔参数类型无效。'); }
    else if (key !== 'definition') validateText(value, key === 'expectRevision' ? 200 : 200, '参数');
  }
  for (const key of required[body.action] || []) if (!Object.hasOwn(params, key)) throw argumentError('网页动作缺少参数。');
  if (writing.has(body.action) && !params.expectRevision) throw argumentError('网页写入必须携带配置版本。');
  if (params.scope !== undefined && !['global', 'project', 'session'].includes(params.scope)) throw argumentError('作用域无效。');
  if (params.scope === 'session' && !thread) throw argumentError('此服务未绑定聊天线程；请从目标聊天启动 serve。', 'THREAD_REQUIRED');
  if (params.level && !LEVELS.includes(params.level)) throw argumentError('任务等级无效。');
  if (params.task && (!Object.hasOwn(TASKS, params.task) || !TASKS[params.task].includes(params.level))) throw argumentError('任务类型与复杂度等级不匹配。');
  if (params.role && !Object.hasOwn(ROLES, params.role)) throw argumentError('职责无效。');
  if (Boolean(params.model) !== Boolean(params.effort)) throw argumentError('模型与推理强度必须成对。');
  if (params.model) validatePair({ model: params.model, effort: params.effort });
  let stdin;
  if (body.action === 'configure') {
    if (Object.hasOwn(params, 'definition')) {
      if (['level', 'model', 'effort', 'fallbackModel', 'fallbackEffort', 'clearFallback'].some(k => Object.hasOwn(params, k))) throw argumentError('整表定义与单级参数互斥。');
      stdin = JSON.stringify({ levels: validateDefinition(params.definition) });
      if (Buffer.byteLength(stdin) > 65536) throw argumentError('整表输入超过 64 KiB。');
    } else if (!params.level || !params.model || !params.effort) throw argumentError('配置需要完整定义或单级参数。');
    if (Boolean(params.fallbackModel) !== Boolean(params.fallbackEffort) || (params.clearFallback && params.fallbackModel)) throw argumentError('备用参数无效。');
  }
  const modelCommands = { catalog: ['models', 'catalog'], efforts: ['models', 'efforts', '--', params.name], frontier: ['models', 'bind', 'frontier', '--', params.name], verify: ['models', 'check', '--verify'] };
  const argv = modelCommands[body.action] ?? (['set', 'clear', 'delete', 'list', 'show', 'create', 'configure'].includes(body.action) ? ['mode', body.action] : [body.action]);
  for (const key of ['mode', 'name']) if (params[key] !== undefined && ['set', 'delete', 'show', 'create', 'configure'].includes(body.action)) argv.push('--', params[key]);
  // Keep positional names after all flags so even a name beginning with '-' is data.
  const positional = argv.includes('--') ? argv.splice(argv.indexOf('--')) : [];
  argv.push(`--codex-home=${home}`, '--json');
  if (body.action === 'status' || params.scope !== undefined) argv.push(`--project=${project}`);
  if (params.scope !== undefined && thread) argv.push(`--thread=${thread}`);
  for (const [key, value] of Object.entries(params)) {
    if (key === 'name' || (key === 'mode' && positional.length) || key === 'definition') continue;
    const flag = key.replace(/[A-Z]/g, char => '-' + char.toLowerCase());
    if (typeof value === 'boolean') { if (value) argv.push(`--${flag}`); }
    else argv.push(`--${flag}=${value}`);
  }
  if (stdin !== undefined) argv.push('--definition-stdin');
  argv.push(...positional);
  return { argv, stdin };
}

function equalSecret(a, b) {
  const left = Buffer.from(a || ''), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validEnvelope(value) {
  return value && value.report_schema_version === 1 && Object.keys(value).every(k => ['report_schema_version', 'data', 'errors'].includes(k)) && (value.data === null || (typeof value.data === 'object' && !Array.isArray(value.data))) && Array.isArray(value.errors) && value.errors.every(e => e && typeof e.code === 'string' && typeof e.message === 'string');
}

async function runCLI(command, project) {
  return await new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...command.argv], { shell: false, cwd: project, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let bytes = 0; let overflow = false;
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes <= 2 * 1024 * 1024) chunks.push(chunk); else overflow = true; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(command.stdin || '');
    let done = false;
    const finish = (code, error = false) => {
      if (done) return; done = true;
      let report;
      try { report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { /* Invalid child output is never exposed. */ }
      if (error || overflow || ![0, 1, 2, 3].includes(code) || !validEnvelope(report) || (code === 0 && report.errors.length)) {
        resolve({ exit_code: 1, report: { report_schema_version: 1, data: { result: 'unknown', configuration_status: 'unknown', restart: { required: null, reason: 'partial_or_unknown', message: '命令结果未确认；先查询当前配置，再决定是否重试。' } }, errors: [{ code: 'COMMAND_RESULT_INVALID', message: '命令结果未确认；查询配置后再继续。' }] }, command: { argv: command.argv } });
      } else resolve({ exit_code: code, report, command: { argv: command.argv } });
    };
    child.on('error', () => finish(null, true));
    child.on('close', code => finish(code));
  });
}

function localAction(body) {
  if (body?.action !== 'account') return false;
  const fields = ['operation', 'method', 'apiKey'];
  if (Object.keys(body).some(key => !['action', 'params'].includes(key)) || !body.params || typeof body.params !== 'object' || Array.isArray(body.params) || Object.keys(body.params).some(key => !fields.includes(key))) throw argumentError('本地账号参数无效。');
  for (const [key, value] of Object.entries(body.params)) validateText(value, key === 'apiKey' ? 4096 : 200, '参数');
  const { operation, method, apiKey } = body.params;
  if (!['status', 'login', 'cancel', 'logout'].includes(operation)) throw argumentError('账号操作无效。');
  if (operation !== 'login' && (method !== undefined || apiKey !== undefined)) throw argumentError('此账号操作不接受登录参数。');
  if (operation === 'login' && (!['chatgpt', 'chatgptDeviceCode', 'apiKey'].includes(method) || (method === 'apiKey') !== (apiKey !== undefined))) throw argumentError('登录方式与凭据参数不匹配。');
  return true;
}
export async function serveLocal({ home, project = process.cwd(), thread = null, port = 0, open = false }, internal = {}) {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw argumentError('端口必须是 0 或 1024–65535。');
  const context = await scopeContext({ project, ...(thread ? { scope: 'session', thread } : {}) });
  project = context.project; thread = thread ? context.thread : null;
  const accessCode = randomBytes(32).toString('hex');
  const accounts = createAccountController(home, internal.accounts);
  let active = null, recent = null, closing = false, origin;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    const fail = (status, code, message) => { if (!res.headersSent && !res.destroyed) send(status, { exit_code: 1, report: { report_schema_version: 1, data: null, errors: [{ code, message }] } }); };
    if (req.headers.host !== new URL(origin).host) return fail(403, 'HOST_REJECTED', '请求地址不匹配本地服务。');
    if (closing) return fail(503, 'SERVICE_CLOSING', '服务正在停止。');
    let pathname;
    try { pathname = new URL(req.url, origin).pathname; } catch { return fail(400, 'INVALID_REQUEST', '请求无效。'); }
    if (req.method === 'GET' && staticFiles.has(pathname)) {
      try {
        const [file, type] = staticFiles.get(pathname);
        const bytes = await readFile(new URL(`../web/${file}`, import.meta.url));
        res.writeHead(200, { 'Content-Type': type }); res.end(bytes);
      } catch { fail(500, 'STATIC_UNAVAILABLE', '页面资源不可读取。'); }
      return;
    }
    const bootstrap = req.method === 'GET' && pathname === '/api/bootstrap';
    if (!bootstrap && (req.method !== 'POST' || pathname !== '/api/actions')) return fail(404, 'NOT_FOUND', '请求路径不存在。');
    if (!equalSecret(req.headers['x-delegation-token'], accessCode)) return fail(403, 'ACCESS_REQUIRED', '请输入启动服务的终端中显示的访问码。');
    if (bootstrap) return send(200, { home, project, thread, cli_version: VERSION, recent_result: recent });
    if (req.headers.origin !== origin) return fail(403, 'CSRF_REJECTED', '请求来源与本地服务不匹配。');
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) return fail(415, 'CONTENT_TYPE_REJECTED', '仅接受 UTF-8 JSON。');
    if (active) return fail(409, 'BUSY', '已有命令正在执行，请稍后重新操作。');
    try {
      let length = 0; const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 131072) { fail(413, 'BODY_TOO_LARGE', '请求超过 128 KiB。'); req.resume(); return; }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { return fail(400, 'INVALID_JSON', '请求必须是有效 UTF-8 JSON。'); }
      const local = localAction(body);
      const command = local ? null : actionCommand(body, { home, project, thread });
      // Recheck after reading the body: two simultaneous uploads must not launch two children.
      if (active || closing) return fail(409, 'BUSY', '已有命令正在执行或服务正在停止。');
      active = local ? (async () => {
        try {
          const data = await accounts.action(body.params);
          return { exit_code: 0, report: { report_schema_version: 1, data, errors: [] }, command: { argv: [] } };
        } catch (error) {
          return { exit_code: 1, report: { report_schema_version: 1, data: null, errors: [{ code: error.exitCode ? error.code : 'LOCAL_ACTION_FAILED', message: error.exitCode ? error.message : '本地账号操作未完成，请检查客户端与目录权限。' }] }, command: { argv: [] } };
        }
      })() : runCLI(command, project);
      const response = await active;
      if (!local && body.action !== 'catalog') recent = response;
      active = null;
      send(200, response);
    } catch (error) {
      fail(400, error.exitCode === 2 ? error.code : 'INVALID_REQUEST', error.exitCode === 2 ? error.message : '请求无法执行。');
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(Object.assign(new Error('端口被占用或本地服务无法启动。'), { code: 'SERVER_UNAVAILABLE', exitCode: 1 })));
    server.listen(port, '127.0.0.1', () => { server.removeAllListeners('error'); resolve(); });
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  if (open) {
    const command = process.platform === 'darwin' ? ['open', [origin]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', origin]] : ['xdg-open', [origin]];
    const child = spawn(command[0], command[1], { shell: false, stdio: 'ignore' });
    child.on('error', () => process.stderr.write('浏览器未打开，请手动访问上面的本地网址。\n'));
    child.on('exit', code => { if (code) process.stderr.write('浏览器未打开，请手动访问上面的本地网址。\n'); });
  }
  return { url: origin, accessCode, async close() {
    closing = true;
    if (active) await active;
    await accounts.close();
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}
