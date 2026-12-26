'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const SESSION_COOKIE = 'folia_remote_session';
// 浏览器允许的最长 Cookie 有效期（400 天），登录状态会持久化到磁盘，Folia 重启后仍然有效。
const SESSION_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const MAX_SESSIONS = 32;
const MAX_PAIRINGS = 32;
const PAIRING_TTL_MS = 2 * 60 * 1000;
const PAIRING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
const BODY_LIMIT = 16 * 1024;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const ACTION_LIMIT = 40;
const ACTION_WINDOW_MS = 60 * 1000;
const WEB_ROOT = path.join(__dirname, 'web');
const STATIC_FILES = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

class HttpError extends Error {
    constructor(status, message, headers = {}) {
        super(message);
        this.status = status;
        this.headers = headers;
    }
}

function isPrivateIPv4(address) {
    const value = String(address || '').replace(/^::ffff:/, '');
    const parts = value.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts;
    return a === 10
        || a === 127
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 169 && b === 254);
}

function localIPv4Addresses() {
    const addresses = new Set(['127.0.0.1', 'localhost']);
    for (const entries of Object.values(os.networkInterfaces())) {
        for (const entry of entries || []) {
            if (entry?.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address)) addresses.add(entry.address);
        }
    }
    return addresses;
}

function requestHost(req) {
    try {
        return new URL(`http://${req.headers.host || ''}`).hostname.toLowerCase();
    } catch {
        return '';
    }
}

function parseCookies(req) {
    const cookies = new Map();
    for (const part of String(req.headers.cookie || '').split(';')) {
        const index = part.indexOf('=');
        if (index <= 0) continue;
        cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
    }
    return cookies;
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > BODY_LIMIT) {
                reject(new HttpError(413, '请求内容过大'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve(text ? JSON.parse(text) : {});
            } catch {
                reject(new HttpError(400, '请求格式无效'));
            }
        });
        req.on('error', () => reject(new HttpError(400, '读取请求失败')));
    });
}

function loadPersistedSessions(file, expectedVersion) {
    const result = { sessions: new Map(), rejected: false };
    if (!file) return result;
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error?.code === 'ENOENT') return result;
        result.rejected = true;
        return result;
    }
    if (!parsed || typeof parsed !== 'object'
        || typeof expectedVersion !== 'string' || !expectedVersion
        || parsed.version !== expectedVersion
        || !Array.isArray(parsed.tokens)
        || parsed.tokens.some((token) => typeof token !== 'string' || !PAIRING_TOKEN_PATTERN.test(token))) {
        result.rejected = true;
        return result;
    }
    for (const token of parsed.tokens) result.sessions.set(token, { createdAt: Date.now() });
    return result;
}

function cleanMap(map, now, ttl) {
    for (const [key, value] of map) {
        if (value.resetAt <= now || (value.expiresAt && value.expiresAt <= now)) map.delete(key);
    }
}

function validateAction(body) {
    const action = String(body?.action || '');
    const value = body?.value;
    if (['play', 'pause', 'toggle', 'next', 'previous'].includes(action)) return { action };
    if (action === 'seek') {
        if (!Number.isFinite(value) || value < 0 || value > 86400) throw new HttpError(400, '进度无效');
        return { action, value };
    }
    if (action === 'volume') {
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new HttpError(400, '音量无效');
        return { action, value };
    }
    if (action === 'muted') {
        if (typeof value !== 'boolean') throw new HttpError(400, '静音状态无效');
        return { action, value };
    }
    if (action === 'loopMode') {
        if (!['off', 'all', 'one'].includes(value)) throw new HttpError(400, '循环模式无效');
        return { action, value };
    }
    if (action === 'playQueue') {
        if (!Number.isInteger(value) || value < 0 || value > 4999) throw new HttpError(400, '队列序号无效');
        return { action, value };
    }
    if (action === 'queuePage') {
        const offset = value?.offset;
        const limit = value?.limit;
        if (!Number.isInteger(offset) || offset < 0 || offset > 4999) throw new HttpError(400, '队列分页位置无效');
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, '队列分页大小无效');
        return { action, value: { offset, limit } };
    }
    if (action === 'searchSongs') {
        if (typeof value !== 'string') throw new HttpError(400, '搜索关键词无效');
        const query = value.trim();
        if (!query || query.length > 100) throw new HttpError(400, '搜索关键词需为 1-100 个字符');
        return { action, value: query };
    }
    if (action === 'enqueue' || action === 'playSong' || action === 'collectionTracks' || action === 'playCollection') {
        if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new HttpError(400, '选择已失效，请重新加载');
        return { action, value };
    }
    if (action === 'playlistCollections') return { action };
    if (action === 'reorderQueue') {
        if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new HttpError(400, '排序顺序无效');
        const seen = new Set();
        for (const index of value) {
            if (!Number.isInteger(index) || index < 0 || index > 4999 || seen.has(index)) throw new HttpError(400, '排序顺序无效');
            seen.add(index);
        }
        return { action, value };
    }
    throw new HttpError(400, '不支持的操作');
}

function createRemoteServer(options) {
    if (typeof options.sessionVersion !== 'string' || !/^[a-f0-9]{32}$/.test(options.sessionVersion)) {
        throw new Error('会话版本无效');
    }
    let sessionVersion = options.sessionVersion;
    const loaded = loadPersistedSessions(options.sessionFile, sessionVersion);
    const sessions = loaded.sessions;
    const loginFailures = new Map();
    const requestBuckets = new Map();
    const actionBuckets = new Map();
    const eventClients = new Set();
    const pairings = new Map();
    let lastStateJson = '';
    let lastQueueJson = '';
    let actionChain = Promise.resolve();

    function persistSessions() {
        if (!options.sessionFile) return;
        try {
            fs.mkdirSync(path.dirname(options.sessionFile), { recursive: true });
            const temporary = `${options.sessionFile}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify({ version: sessionVersion, tokens: [...sessions.keys()] }), { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(temporary, options.sessionFile);
        } catch (error) {
            options.logger.warn('手机遥控登录状态保存失败', { error: String(error?.message || error) });
        }
    }

    if (loaded.rejected) {
        options.logger.warn('手机遥控发现旧版本或无法验证的登录状态，已全部拒绝，请重新登录');
        // 尽力用当前版本覆盖旧文件；即使覆盖失败，下次加载仍会因版本不符而拒绝旧令牌。
        persistSessions();
    }

    function send(res, status, body, headers = {}) {
        const text = JSON.stringify(body);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(text),
            'Cache-Control': 'no-store',
            ...headers,
        });
        res.end(text);
    }

    function sendStatic(res, file) {
        const [name, type] = file;
        const target = path.join(WEB_ROOT, name);
        const content = fs.readFileSync(target);
        res.writeHead(200, {
            'Content-Type': type,
            'Content-Length': content.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
    }

    function sessionFor(req) {
        const token = parseCookies(req).get(SESSION_COOKIE);
        return token ? sessions.get(token) || null : null;
    }

    function allowRequest(req, map, limit, windowMs) {
        const now = Date.now();
        cleanMap(map, now, windowMs);
        const key = req.socket.remoteAddress;
        let bucket = map.get(key);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + windowMs };
            map.set(key, bucket);
        }
        bucket.count += 1;
        return bucket.count <= limit;
    }

    function writeEvent(res, name, data) {
        try {
            res.write(`event: ${name}\ndata: ${data}\n\n`);
        } catch {
            // 连接关闭后由 close 事件清理。
        }
    }

    function broadcastState() {
        const data = JSON.stringify(options.getState());
        if (data === lastStateJson) return;
        lastStateJson = data;
        for (const client of eventClients) writeEvent(client.res, 'state', data);
    }

    function broadcastQueue() {
        const data = JSON.stringify(options.getQueue());
        if (data === lastQueueJson) return;
        lastQueueJson = data;
        for (const client of eventClients) writeEvent(client.res, 'queue', data);
    }

    function notify() {
        broadcastState();
        broadcastQueue();
    }

    function closeEvents(filter) {
        for (const client of [...eventClients]) {
            if (filter && !filter(client)) continue;
            client.cleanup();
            try {
                client.res.end();
            } catch {
                // 已断开。
            }
        }
    }

    function issueSession(res) {
        const token = crypto.randomBytes(32).toString('base64url');
        sessions.set(token, { createdAt: Date.now() });
        while (sessions.size > MAX_SESSIONS) {
            const evicted = sessions.keys().next().value;
            sessions.delete(evicted);
            closeEvents((client) => client.token === evicted);
        }
        persistSessions();
        send(res, 200, { ok: true }, {
            'Set-Cookie': `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE}`,
        });
    }

    function prunePairings(now = Date.now()) {
        for (const [token, expiresAt] of pairings) {
            if (expiresAt <= now) pairings.delete(token);
        }
    }

    function createPairing(ttlMs = PAIRING_TTL_MS) {
        const now = Date.now();
        prunePairings(now);
        const lifetime = Number.isFinite(ttlMs) ? Math.min(Math.max(Math.floor(ttlMs), 1), 10 * 60 * 1000) : PAIRING_TTL_MS;
        const token = crypto.randomBytes(32).toString('base64url');
        const expiresAt = now + lifetime;
        pairings.set(token, expiresAt);
        while (pairings.size > MAX_PAIRINGS) pairings.delete(pairings.keys().next().value);
        return { token, expiresAt };
    }

    function consumePairing(token) {
        if (typeof token !== 'string' || !PAIRING_TOKEN_PATTERN.test(token)) return false;
        const now = Date.now();
        prunePairings(now);
        if (!pairings.has(token)) return false;
        pairings.delete(token);
        return true;
    }

    function openEvents(req, res) {
        const ip = req.socket.remoteAddress;
        let count = 0;
        for (const client of eventClients) {
            if (client.ip === ip) count += 1;
        }
        if (count >= 4) throw new HttpError(429, '实时连接数量过多');
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.write('retry: 1000\n\n');
        req.socket.setTimeout(0);
        const client = {
            res,
            ip,
            token: parseCookies(req).get(SESSION_COOKIE),
            cleanup: null,
        };
        const keepAlive = setInterval(() => {
            try {
                res.write(': keep-alive\n\n');
            } catch {
                // 连接关闭后由 close 事件清理。
            }
        }, 15_000);
        keepAlive.unref?.();
        client.cleanup = () => {
            clearInterval(keepAlive);
            eventClients.delete(client);
        };
        eventClients.add(client);
        req.on('close', client.cleanup);
        res.on('close', client.cleanup);
        res.on('error', client.cleanup);
        const stateJson = JSON.stringify(options.getState());
        const queueJson = JSON.stringify(options.getQueue());
        lastStateJson = stateJson;
        lastQueueJson = queueJson;
        writeEvent(res, 'state', stateJson);
        writeEvent(res, 'queue', queueJson);
    }

    async function handle(req, res) {
        let url;
        try {
            url = new URL(req.url || '/', 'http://localhost');
        } catch {
            throw new HttpError(400, '请求地址无效');
        }
        if (!isPrivateIPv4(req.socket.remoteAddress)) throw new HttpError(403, '仅允许局域网访问');
        if (!localIPv4Addresses().has(requestHost(req))) throw new HttpError(403, '访问主机不受信任');
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
            throw new HttpError(403, '请求来源不受信任');
        }
        if (req.method === 'OPTIONS') throw new HttpError(405, '不支持的请求方法');
        if (STATIC_FILES.has(url.pathname) && req.method === 'GET') {
            sendStatic(res, STATIC_FILES.get(url.pathname));
            return;
        }
        if (!url.pathname.startsWith('/api/')) throw new HttpError(404, '页面不存在');
        if (!allowRequest(req, requestBuckets, 300, 60_000)) throw new HttpError(429, '请求过于频繁');

        if (req.method === 'POST' && url.pathname === '/api/login') {
            if (req.headers['x-folia-remote'] !== '1') throw new HttpError(403, '缺少安全请求标记');
            if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
                throw new HttpError(415, '需要 JSON 请求');
            }
            const ip = req.socket.remoteAddress;
            const now = Date.now();
            cleanMap(loginFailures, now, LOGIN_WINDOW_MS);
            const failure = loginFailures.get(ip);
            if (failure && failure.lockedUntil > now) {
                const retry = Math.ceil((failure.lockedUntil - now) / 1000);
                throw new HttpError(429, `尝试次数过多，请 ${retry} 秒后重试`, { 'Retry-After': String(retry) });
            }
            const body = await readJson(req);
            const password = typeof body?.password === 'string' ? body.password : '';
            if (password.length > 128 || !options.verifyPassword(password)) {
                const current = failure && failure.resetAt > now ? failure : { count: 0, lockedUntil: 0, resetAt: now + LOGIN_WINDOW_MS };
                current.count += 1;
                if (current.count >= LOGIN_MAX_ATTEMPTS) {
                    current.lockedUntil = now + LOGIN_WINDOW_MS;
                    current.resetAt = current.lockedUntil;
                }
                loginFailures.set(ip, current);
                throw new HttpError(401, '访问口令不正确');
            }
            loginFailures.delete(ip);
            issueSession(res);
            return;
        }

        if (req.method === 'POST' && url.pathname === '/api/pair') {
            if (req.headers['x-folia-remote'] !== '1') throw new HttpError(403, '缺少安全请求标记');
            if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
                throw new HttpError(415, '需要 JSON 请求');
            }
            const body = await readJson(req);
            if (!consumePairing(body?.token)) throw new HttpError(401, '配对码无效或已过期，请重新打开二维码');
            issueSession(res);
            return;
        }

        const session = sessionFor(req);
        if (!session) throw new HttpError(401, '请先输入访问口令');
        if (req.method === 'GET' && url.pathname === '/api/events') {
            openEvents(req, res);
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/state') {
            send(res, 200, { ok: true, state: options.getState() });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/queue') {
            send(res, 200, { ok: true, queue: options.getQueue() });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/info') {
            send(res, 200, { ok: true, info: options.getInfo() });
            return;
        }
        if (req.method === 'POST' && url.pathname === '/api/logout') {
            const token = parseCookies(req).get(SESSION_COOKIE);
            if (sessions.delete(token)) persistSessions();
            closeEvents((client) => client.token === token);
            send(res, 200, { ok: true }, {
                'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
            });
            return;
        }
        if (req.method === 'POST' && url.pathname === '/api/action') {
            if (req.headers['x-folia-remote'] !== '1') throw new HttpError(403, '缺少安全请求标记');
            if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
                throw new HttpError(415, '需要 JSON 请求');
            }
            if (!allowRequest(req, actionBuckets, ACTION_LIMIT, ACTION_WINDOW_MS)) throw new HttpError(429, '操作过于频繁');
            const body = await readJson(req);
            const command = validateAction(body);
            let release;
            const previous = actionChain;
            actionChain = new Promise((resolve) => { release = resolve; });
            await previous;
            try {
                const result = await options.execute(command);
                send(res, 200, { ok: true, result });
            } finally {
                release();
            }
            return;
        }
        throw new HttpError(404, '接口不存在');
    }

    const server = http.createServer((req, res) => {
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        handle(req, res).catch((error) => {
            const status = error instanceof HttpError ? error.status : 500;
            if (status >= 500) options.logger.warn('手机遥控请求失败', { error: String(error?.message || error) });
            const message = status >= 500 ? '服务内部错误' : (error.message || '服务异常');
            if (!res.headersSent) send(res, status, { ok: false, error: message }, error.headers);
            else res.end();
        });
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 5_000;

    const statusTimer = setInterval(() => {
        if (eventClients.size) notify();
    }, 1_000);
    statusTimer.unref?.();
    server.on('close', () => {
        clearInterval(statusTimer);
        closeEvents();
    });

    return {
        server,
        notify,
        createPairing,
        clearSessions(persist = true, nextVersion) {
            if (typeof nextVersion === 'string' && nextVersion) sessionVersion = nextVersion;
            sessions.clear();
            loginFailures.clear();
            requestBuckets.clear();
            actionBuckets.clear();
            pairings.clear();
            closeEvents();
            if (persist) persistSessions();
        },
    };
}

async function startRemoteServer(options) {
    const remote = createRemoteServer(options);
    const startPort = Number.isInteger(options.port) && options.port >= 1024 && options.port <= 65535 ? options.port : 8765;
    for (let offset = 0; offset < 10; offset += 1) {
        const port = startPort + offset;
        try {
            await new Promise((resolve, reject) => {
                const onError = (error) => {
                    remote.server.off('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    remote.server.off('error', onError);
                    resolve();
                };
                remote.server.once('error', onError);
                remote.server.once('listening', onListening);
                remote.server.listen(port, '0.0.0.0');
            });
            remote.server.on('error', (error) => options.logger.warn('手机遥控服务异常', { error: String(error?.message || error) }));
            return { ...remote, port };
        } catch (error) {
            if (error?.code !== 'EADDRINUSE' || offset === 9) throw error;
        }
    }
    throw new Error('没有可用端口');
}

module.exports = { startRemoteServer, isPrivateIPv4 };
