'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const qrcode = require('./lib/qrcode.cjs');
const { startRemoteServer, isPrivateIPv4 } = require('./server.cjs');

const CONFIG_FILE = 'web-remote.json';
const SESSIONS_FILE = 'web-remote-sessions.json';
const COMMAND_TIMEOUT_MS = 4_000;
const LONG_COMMAND_TIMEOUT_MS = 30_000;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PAIRING_TTL_MS = 2 * 60 * 1000;
const MAX_CATALOG = 3_000;
// 客户端心跳 15 秒一次，后台被节流时约每分钟一次；阈值留足余量，主进程不主动唤醒渲染进程。
const OFFLINE_TIMEOUT_MS = 180_000;
const pendingCommands = new Map();
const catalog = new Map();
const refTokens = new Map();

function storageRoot(api) {
    if (!api.storage?.paths?.data) throw new Error('当前 Folia 版本不支持模组数据目录');
    return api.storage.paths.data;
}

function accessCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(8);
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function hashPassword(password, salt) {
    return crypto.scryptSync(password, salt, 64).toString('hex');
}

function writeConfigFile(configPath, config) {
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, configPath);
}

function protectCode(code) {
    try {
        const safeStorage = require('electron').safeStorage;
        if (safeStorage?.isEncryptionAvailable?.()) {
            return { codeCipher: safeStorage.encryptString(code).toString('base64') };
        }
    } catch {
        // 无法使用系统安全存储时，不把可逆口令写入磁盘；只在内存中保留本次口令。
    }
    return {};
}

function createAuthVersion() {
    return crypto.randomBytes(16).toString('hex');
}

function decryptStoredCode(config) {
    if (typeof config.codeCipher !== 'string' || !config.codeCipher) return null;
    try {
        const safeStorage = require('electron').safeStorage;
        if (!safeStorage?.isEncryptionAvailable?.()) return null;
        const code = safeStorage.decryptString(Buffer.from(config.codeCipher, 'base64'));
        return typeof code === 'string' && code ? code : null;
    } catch {
        return null;
    }
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
}

function qrSvg(text) {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const quiet = 4;
    const size = count + quiet * 2;
    let pixels = '';
    for (let row = 0; row < count; row += 1) {
        for (let column = 0; column < count; column += 1) {
            if (qr.isDark(row, column)) pixels += `<rect x="${column + quiet}" y="${row + quiet}" width="1" height="1"/>`;
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="Folia 手机遥控配对二维码"><rect width="${size}" height="${size}" fill="#ffffff"/><g fill="#05070d" shape-rendering="crispEdges">${pixels}</g></svg>`;
}

function pruneCatalog(now = Date.now()) {
    for (const [token, entry] of catalog) {
        if (entry.expiresAt <= now) catalog.delete(token);
    }
    for (const [key, value] of refTokens) {
        if (value.expiresAt <= now || !catalog.has(value.token)) refTokens.delete(key);
    }
    while (catalog.size > MAX_CATALOG) {
        const first = catalog.keys().next().value;
        catalog.delete(first);
    }
}

function registerDto(kind, dto) {
    if (!dto || typeof dto !== 'object' || typeof dto.ref !== 'string' || !dto.ref) return null;
    const now = Date.now();
    if (catalog.size > 200 || refTokens.size > 200) pruneCatalog(now);
    const key = `${kind}:${dto.ref}`;
    const existing = refTokens.get(key);
    if (existing && existing.expiresAt > now && catalog.has(existing.token)) return existing.token;
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = now + TOKEN_TTL_MS;
    catalog.set(token, { kind, dto, expiresAt });
    refTokens.set(key, { token, expiresAt });
    return token;
}

function resolveDto(token, kind) {
    const entry = catalog.get(token);
    if (!entry || entry.kind !== kind || entry.expiresAt <= Date.now()) {
        catalog.delete(token);
        throw new Error('选择已失效，请重新加载后重试');
    }
    return entry.dto;
}

function clearCatalog() {
    catalog.clear();
    refTokens.clear();
}

function sanitizeSong(song) {
    if (!song) return null;
    return {
        id: song.id == null ? null : String(song.id),
        title: String(song.title || ''),
        artist: String(song.artist || ''),
        album: song.album == null ? null : String(song.album),
        source: song.source == null ? null : String(song.source),
    };
}

function presentSong(song) {
    const presented = sanitizeSong(song);
    if (!presented) return null;
    const token = registerDto('song', song);
    if (token) presented.token = token;
    return presented;
}

function presentCollection(collection) {
    if (!collection) return null;
    const allowed = collection.kind === 'album'
        || collection.kind === 'artist'
        || (collection.kind === 'playlist' && collection.source === 'kugou');
    if (!allowed) return null;
    const dto = typeof collection.ref === 'string' && collection.ref
        ? collection
        : {
            ...collection,
            ref: `collection:${collection.source == null ? '' : String(collection.source)}:${collection.kind}:${collection.id == null ? '' : String(collection.id)}`,
        };
    const token = registerDto('collection', dto);
    if (!token) return null;
    return {
        token,
        kind: collection.kind,
        name: String(collection.name || ''),
        artist: String(collection.artist || ''),
        source: collection.source == null ? null : String(collection.source),
        id: collection.id == null ? null : String(collection.id),
        trackCount: Number.isFinite(collection.trackCount) ? collection.trackCount : null,
        owned: collection.isOwned === true,
    };
}

function songIdentity(song) {
    if (!song) return '';
    const source = song.source == null ? '' : String(song.source).toLowerCase();
    const title = String(song.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const artist = String(song.artist || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!title && !artist) return '';
    return `${source}|${title}|${artist}`;
}

function presentSongs(items, limit = 50) {
    const seen = new Set();
    const result = [];
    for (const song of Array.isArray(items) ? items : []) {
        const key = songIdentity(song);
        if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
        }
        const presented = presentSong(song);
        if (!presented) continue;
        result.push(presented);
        if (result.length >= limit) break;
    }
    return result;
}

function sanitizeState(snapshot) {
    return {
        song: sanitizeSong(snapshot?.song),
        state: ['playing', 'paused', 'stopped'].includes(snapshot?.state) ? snapshot.state : 'stopped',
        position: Number.isFinite(snapshot?.position) ? snapshot.position : 0,
        duration: Number.isFinite(snapshot?.duration) ? snapshot.duration : 0,
        volume: Number.isFinite(snapshot?.volume) ? Math.min(1, Math.max(0, snapshot.volume)) : 0,
        muted: Boolean(snapshot?.muted),
        loopMode: ['off', 'all', 'one'].includes(snapshot?.loopMode) ? snapshot.loopMode : 'off',
    };
}

function sanitizeQueue(queue) {
    const source = Array.isArray(queue) ? { items: queue } : queue;
    if (!source || !Array.isArray(source.items)) return { items: [], currentIndex: null, length: 0, version: null };
    const items = source.items.slice(0, 50).map((item) => ({
        index: Number.isInteger(item?.index) ? item.index : -1,
        song: sanitizeSong(item?.song),
    })).filter((item) => item.index >= 0 && item.song);
    return {
        items,
        currentIndex: Number.isInteger(source.currentIndex) ? source.currentIndex : null,
        length: Number.isInteger(source.length) ? source.length : items.length,
        version: typeof source.version === 'string' && source.version ? source.version : null,
    };
}

function sendCommand(api, payload, timeoutMs = COMMAND_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const requestId = crypto.randomUUID();
        const timer = setTimeout(() => {
            pendingCommands.delete(requestId);
            reject(new Error('播放器响应超时，请确认 Folia 页面仍在运行'));
        }, timeoutMs);
        pendingCommands.set(requestId, { resolve, reject, timer });
        try {
            api.rpc.send('execute-command', { requestId, ...payload });
        } catch (error) {
            clearTimeout(timer);
            pendingCommands.delete(requestId);
            reject(error);
        }
    });
}

module.exports = function activate(api) {
    const configPath = path.join(storageRoot(api), CONFIG_FILE);
    let config;
    let generatedCode = null;
    let ephemeralCode = null;
    try {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        if (fs.existsSync(configPath)) {
            config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535
                || typeof config.salt !== 'string' || !/^[a-f0-9]{32}$/.test(config.salt)
                || typeof config.passwordHash !== 'string' || !/^[a-f0-9]{128}$/.test(config.passwordHash)) {
                throw new Error('配置格式无效');
            }
            if ((config.authVersion !== undefined && (typeof config.authVersion !== 'string' || !/^[a-f0-9]{32}$/.test(config.authVersion)))
                || (config.codeCipher !== undefined && (typeof config.codeCipher !== 'string' || !config.codeCipher))) {
                throw new Error('配置格式无效');
            }
            let changed = false;
            if (Object.prototype.hasOwnProperty.call(config, 'code')) {
                const legacyCode = typeof config.code === 'string' ? config.code : '';
                delete config.code;
                changed = true;
                if (legacyCode && !config.codeCipher) {
                    const protectedCode = protectCode(legacyCode);
                    if (protectedCode.codeCipher) config.codeCipher = protectedCode.codeCipher;
                }
            }
            if (!config.authVersion) {
                config.authVersion = createAuthVersion();
                changed = true;
            }
            if (changed) writeConfigFile(configPath, config);
        } else {
            generatedCode = accessCode();
            const salt = crypto.randomBytes(16).toString('hex');
            config = {
                port: 8765,
                salt,
                passwordHash: hashPassword(generatedCode, salt),
                authVersion: createAuthVersion(),
                ...protectCode(generatedCode),
            };
            writeConfigFile(configPath, config);
        }
        ephemeralCode = generatedCode;
    } catch (error) {
        // JSON 解析或系统错误的消息可能带出配置片段，不把原始错误写入日志。
        api.log.warn('手机遥控配置加载失败，请检查配置后在本机执行“重置访问口令”', {
            reason: error instanceof SyntaxError ? 'JSON_SYNTAX' : (error?.code || 'INVALID_CONFIG'),
        });
        return;
    }

    let remote = null;
    let latestState = sanitizeState(null);
    let latestQueue = { items: [], currentIndex: null, length: 0 };
    let lastHeartbeatAt = 0;
    let disposed = false;
    let qrWindow = null;

    function connected() {
        return !disposed && Date.now() - lastHeartbeatAt <= OFFLINE_TIMEOUT_MS;
    }

    function currentState() {
        try {
            const snapshot = api.runtime.getPlaybackSnapshot();
            if (snapshot) latestState = sanitizeState(snapshot);
        } catch {
            // 读取失败时沿用最近一次心跳的快照。
        }
        return latestState;
    }

    function getState() {
        return { ...currentState(), connected: connected() };
    }

    function getQueue() {
        return connected()
            ? { connected: true, ...latestQueue }
            : { connected: false, items: [], currentIndex: null, length: 0 };
    }

    function localUrls() {
        if (!remote) return [];
        const addresses = new Set(['127.0.0.1']);
        for (const entries of Object.values(os.networkInterfaces())) {
            for (const entry of entries || []) {
                if (entry?.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address)) addresses.add(entry.address);
            }
        }
        return Array.from(addresses, (address) => `http://${address}:${remote.port}/`);
    }

    function getInfo() {
        return {
            version: api.manifest.version,
            port: remote?.port || config.port,
            urls: localUrls(),
            connected: connected(),
            lanOnly: true,
        };
    }

    function resetCode() {
        const code = accessCode();
        const next = {
            ...config,
            salt: crypto.randomBytes(16).toString('hex'),
            passwordHash: '',
            authVersion: createAuthVersion(),
        };
        next.passwordHash = hashPassword(code, next.salt);
        delete next.code;
        delete next.codeCipher;
        Object.assign(next, protectCode(code));
        // 先落盘新口令与新会话版本；即使后面会话文件写入失败，重启也会拒绝旧版本会话。
        writeConfigFile(configPath, next);
        config = next;
        ephemeralCode = code;
        clearCatalog();
        remote?.clearSessions(true, config.authVersion);
        return { code, ...getInfo() };
    }

    function revealCode() {
        if (ephemeralCode) return ephemeralCode;
        const stored = decryptStoredCode(config);
        if (stored) return stored;
        throw new Error('当前无法读取访问口令。请在本机 Folia 命令面板执行“手机遥控：重置访问口令”获取新口令。');
    }

    function showQr() {
        if (!remote) throw new Error('手机遥控服务尚未启动');
        const url = localUrls().find((entry) => !entry.startsWith('http://127.0.0.1:')) || localUrls()[0];
        if (!url) throw new Error('没有找到可用的局域网地址');
        const electron = require('electron');
        if (!electron?.BrowserWindow) throw new Error('当前环境无法打开二维码窗口');
        const pairing = remote.createPairing(PAIRING_TTL_MS);
        const payload = `${url}#pair=${encodeURIComponent(pairing.token)}`;
        const ttlSeconds = Math.max(1, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Folia 手机遥控二维码</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080c17;color:#f4f7ff;font-family:"Segoe UI","Microsoft YaHei",sans-serif}.card{width:min(92vw,420px);padding:26px;text-align:center;border:1px solid #ffffff1a;border-radius:24px;background:#141c30}h1{margin:0 0 6px;font-size:22px}p{margin:8px 0;color:#98a3bd;font-size:13px}.qr{width:100%;max-width:300px;margin:18px auto 12px;border-radius:14px;overflow:hidden;background:#fff}.qr svg{display:block;width:100%;height:auto}.url{color:#7c8cff;font-size:13px;word-break:break-all}.warning{margin-top:16px;padding-top:14px;border-top:1px solid #ffffff14;color:#ffb4bd;font-size:12px;line-height:1.6}</style></head><body><main class="card"><h1>手机扫码配对</h1><p>手机连接同一 Wi-Fi 后扫描</p><div class="qr">${qrSvg(payload)}</div><div class="url">${escapeHtml(url)}</div><div class="warning">二维码是短期配对码：2 分钟内有效，仅能使用一次。请勿截图外发；过期后重新打开二维码即可。</div></main></body></html>`;
        if (qrWindow && !qrWindow.isDestroyed()) qrWindow.destroy();
        const createdWindow = new electron.BrowserWindow({
            width: 440,
            height: 610,
            resizable: false,
            autoHideMenuBar: true,
            title: 'Folia 手机遥控二维码',
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        });
        qrWindow = createdWindow;
        createdWindow.setMenu?.(null);
        createdWindow.on('closed', () => { if (qrWindow === createdWindow) qrWindow = null; });
        createdWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch((error) => {
            // loadURL 的错误信息可能附带含配对码的 data URL，只记录安全错误码。
            api.log.warn('二维码窗口加载失败', { reason: error?.code || error?.name || 'LOAD_FAILED' });
        });
        return { url, expiresAt: pairing.expiresAt, ttlSeconds };
    }

    api.rpc.handle('remote-info', () => getInfo());
    api.rpc.handle('remote-show-code', () => ({ code: revealCode(), ...getInfo() }));
    api.rpc.handle('remote-reset-code', () => resetCode());
    api.rpc.handle('remote-show-qr', () => showQr());

    api.rpc.handle('command-result', (payload) => {
        const requestId = String(payload?.requestId || '');
        const pending = pendingCommands.get(requestId);
        if (!pending) return { ok: false };
        pendingCommands.delete(requestId);
        clearTimeout(pending.timer);
        if (payload?.error) pending.reject(new Error(String(payload.error)));
        else pending.resolve(payload?.result || { ok: true });
        return { ok: true };
    });

    api.rpc.handle('heartbeat', (payload) => {
        if (disposed) return { ok: false };
        lastHeartbeatAt = Date.now();
        latestState = sanitizeState(api.runtime.getPlaybackSnapshot());
        if (payload?.queue) latestQueue = sanitizeQueue(payload.queue);
        remote?.notify();
        return { ok: true };
    });

    async function execute(command) {
        if (!connected()) throw new Error('Folia 页面未连接，请打开播放器页面后重试');
        switch (command.action) {
            case 'searchSongs': {
                const result = await sendCommand(api, { action: 'searchSongs', query: command.value }, LONG_COMMAND_TIMEOUT_MS);
                return {
                    ok: true,
                    items: presentSongs(result?.items, 50),
                    total: Number.isFinite(result?.total) ? result.total : null,
                };
            }
            case 'enqueue': {
                const song = resolveDto(command.value, 'song');
                const result = await sendCommand(api, { action: 'enqueue', song });
                remote?.notify();
                return result || { ok: true };
            }
            case 'playSong': {
                const song = resolveDto(command.value, 'song');
                const result = await sendCommand(api, { action: 'playSong', song });
                remote?.notify();
                return result || { ok: true };
            }
            case 'queuePage': {
                const result = await sendCommand(api, { action: 'queuePage', value: command.value });
                return {
                    ok: true,
                    items: Array.isArray(result?.items) ? result.items.slice(0, 50) : [],
                    currentIndex: Number.isInteger(result?.currentIndex) ? result.currentIndex : null,
                    length: Number.isInteger(result?.length) ? result.length : 0,
                    version: typeof result?.version === 'string' && result.version ? result.version : null,
                };
            }
            case 'playlistCollections': {
                const result = await sendCommand(api, { action: 'playlistCollections' }, LONG_COMMAND_TIMEOUT_MS);
                const seen = new Set();
                const collections = [];
                for (const item of Array.isArray(result?.collections) ? result.collections : []) {
                    const presented = presentCollection(item);
                    if (!presented) continue;
                    const key = `${presented.kind}|${presented.source}|${presented.id}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    collections.push(presented);
                    if (collections.length >= 100) break;
                }
                return { ok: true, collections };
            }
            case 'collectionTracks': {
                const collection = resolveDto(command.value, 'collection');
                const result = await sendCommand(api, { action: 'collectionTracks', collection }, LONG_COMMAND_TIMEOUT_MS);
                return {
                    ok: true,
                    items: presentSongs(result?.items, 100),
                    total: Number.isFinite(result?.total) ? result.total : null,
                };
            }
            case 'playCollection': {
                const collection = resolveDto(command.value, 'collection');
                const result = await sendCommand(api, { action: 'playCollection', collection }, LONG_COMMAND_TIMEOUT_MS);
                remote?.notify();
                return result || { ok: true };
            }
            case 'reorderQueue': {
                const result = await sendCommand(api, { action: 'reorderQueue', order: command.value }, LONG_COMMAND_TIMEOUT_MS);
                remote?.notify();
                return result || { ok: true };
            }
            default:
                return sendCommand(api, command);
        }
    }

    function stop() {
        disposed = true;
        if (qrWindow && !qrWindow.isDestroyed()) qrWindow.destroy();
        qrWindow = null;
        for (const pending of pendingCommands.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('模组已停止'));
        }
        pendingCommands.clear();
        clearCatalog();
        if (remote) {
            // 退出或重载时只断开内存连接，保留磁盘上的持久登录会话。
            remote.clearSessions(false);
            remote.server.close();
            remote = null;
        }
    }

    api.onDispose(stop);

    startRemoteServer({
        port: config.port,
        sessionFile: path.join(storageRoot(api), SESSIONS_FILE),
        sessionVersion: config.authVersion,
        verifyPassword(password) {
            const actual = Buffer.from(hashPassword(password, config.salt), 'hex');
            const expected = Buffer.from(config.passwordHash, 'hex');
            return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
        },
        getState,
        getQueue,
        getInfo,
        execute,
        logger: api.log,
    }).then((started) => {
        if (disposed) {
            started.server.close();
            return;
        }
        remote = started;
        const info = getInfo();
        api.log.info(`手机遥控已启动：${info.urls[0]}`, { port: info.port, addresses: info.urls });
        if (generatedCode) {
            api.log.info('手机遥控已生成访问口令，口令不会写入日志。请在本机 Folia 命令面板执行“手机遥控：查看访问口令”查看，或执行“手机遥控：重置访问口令”。');
        }
    }).catch((error) => {
        api.log.warn('手机遥控启动失败，请检查端口或权限', { reason: error?.code || 'START_FAILED' });
        if (generatedCode) {
            api.log.warn('手机遥控首次启动失败，口令不会写入日志。请解决问题后在本机 Folia 命令面板执行“手机遥控：重置访问口令”获取新口令。');
        }
    });

    api.log.info(`手机遥控 ${api.manifest.version} 已加载`);
};
