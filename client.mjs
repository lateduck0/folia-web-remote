const LOOP_MODES = ['off', 'all', 'one'];
// 低频心跳：后台被节流时最多降到每分钟一次，不主动唤醒渲染进程。
const HEARTBEAT_MS = 15_000;
const QUEUE_EVERY = 4;
const QUEUE_PAGE_SIZE = 50;
const KUGOU_PLAYLIST_TRACK_LIMIT = 500;
const kugouPlaylistCache = new Map();
let heartbeatBusy = false;
let heartbeatQueued = false;
let queuedWantsQueue = false;
let heartbeatCount = 0;

function errorMessage(error) {
    return error?.message || String(error || '未知错误');
}

function withTimeout(promise, ms, message) {
    let timer = null;
    return Promise.race([
        Promise.resolve(promise).finally(() => {
            if (timer !== null) clearTimeout(timer);
        }),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms);
        }),
    ]);
}

function songIdentity(song) {
    const source = song?.source == null ? '' : String(song.source).toLowerCase();
    const title = String(song?.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const artist = String(song?.artist || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!title && !artist) return '';
    return `${source}|${title}|${artist}`;
}

function dedupeSongs(songs) {
    const seen = new Set();
    const result = [];
    for (const song of Array.isArray(songs) ? songs : []) {
        const key = songIdentity(song);
        if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
        }
        result.push(song);
    }
    return result;
}

function toast(folium, message, type = 'info', durationMs = 4000) {
    try {
        folium.ui?.toast?.(message, { type, durationMs });
    } catch {
        // 提示失败不影响遥控功能。
    }
}

function queueRefusalMessage(result) {
    switch (result?.reason) {
        case 'stage':
            return '当前处于舞台模式，无法修改播放队列';
        case 'transition':
            return '播放器正在切歌，请稍后重试';
        case 'stale-version':
            return '队列已发生变化，请重试';
        case 'stale-ref':
            return '歌曲信息已过期，请刷新队列后重试';
        case 'not-queueable':
            return '队列中有无法重新排序的歌曲';
        case 'rate-limited':
            return `操作过于频繁，请 ${Math.ceil((Number(result.retryAfterMs) || 1000) / 1000)} 秒后重试`;
        default:
            return '修改播放队列失败';
    }
}

const QR_BUTTON_STYLE = `
.web-remote-qr-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    opacity: 0.72;
    transition: opacity 0.15s ease, background-color 0.15s ease, transform 0.1s ease;
    -webkit-tap-highlight-color: transparent;
}
.web-remote-qr-btn:hover {
    opacity: 1;
    background: color-mix(in srgb, currentColor 12%, transparent);
}
.web-remote-qr-btn:active { transform: scale(0.94); }
.web-remote-qr-btn:focus-visible {
    opacity: 1;
    outline: 2px solid currentColor;
    outline-offset: 2px;
}
.web-remote-qr-btn:disabled { cursor: default; opacity: 0.45; }
.web-remote-qr-btn svg { display: block; pointer-events: none; }
`;

// 进度条旁的快捷扫码按钮：与命令面板的“显示二维码”共用同一个 RPC。
function registerProgressQrButton(folium) {
    const registry = folium.registries?.progressButtons;
    if (typeof registry?.register !== 'function') return;

    const mount = (container) => {
        if (!container || typeof document === 'undefined') return undefined;
        const style = document.createElement('style');
        style.textContent = QR_BUTTON_STYLE;

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'web-remote-qr-btn';
        button.title = '手机遥控：显示二维码';
        button.setAttribute('aria-label', '手机遥控：显示二维码');

        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '18');
        svg.setAttribute('height', '18');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');
        const phone = document.createElementNS(svgNs, 'rect');
        phone.setAttribute('x', '6.5');
        phone.setAttribute('y', '2.5');
        phone.setAttribute('width', '11');
        phone.setAttribute('height', '19');
        phone.setAttribute('rx', '2.5');
        const home = document.createElementNS(svgNs, 'line');
        home.setAttribute('x1', '10.5');
        home.setAttribute('y1', '18.2');
        home.setAttribute('x2', '13.5');
        home.setAttribute('y2', '18.2');
        svg.append(phone, home);
        button.append(svg);

        let busy = false;
        const stopPointer = (event) => event.stopPropagation();
        const onClick = async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (busy) return;
            busy = true;
            button.disabled = true;
            try {
                const info = await folium.rpc.call('remote-show-qr');
                const lifetime = Number.isFinite(info?.ttlSeconds) ? `（${info.ttlSeconds} 秒内有效，仅可使用一次）` : '（短期有效，仅可使用一次）';
                toast(folium, info?.url ? `手机遥控配对二维码已打开${lifetime}：${info.url}` : `手机遥控配对二维码已打开${lifetime}`, 'success', 6000);
            } catch (error) {
                toast(folium, `打开手机遥控二维码失败：${errorMessage(error)}`, 'error', 6000);
            } finally {
                busy = false;
                button.disabled = false;
            }
        };
        button.addEventListener('pointerdown', stopPointer);
        button.addEventListener('click', onClick);
        container.append(style, button);
        return () => {
            button.removeEventListener('pointerdown', stopPointer);
            button.removeEventListener('click', onClick);
        };
    };

    try {
        registry.register({
            id: 'web-remote-qr',
            slot: 'progress.trailing',
            order: 500,
            mount,
        });
    } catch (error) {
        console.warn('[web-remote] 注册进度条扫码按钮失败：', error);
    }
}

async function heartbeat(folium, includeQueue = false) {
    if (heartbeatBusy) {
        heartbeatQueued = true;
        queuedWantsQueue = queuedWantsQueue || includeQueue;
        return;
    }
    heartbeatBusy = true;
    try {
        let queue;
        if (includeQueue) {
            try {
                const snapshot = await withTimeout(
                    folium.playback.getQueue({ offset: 0, limit: QUEUE_PAGE_SIZE }),
                    5_000,
                    'getQueue timeout',
                );
                queue = presentQueueSnapshot(snapshot);
            } catch {
                queue = undefined;
            }
        }
        await withTimeout(folium.rpc.call('heartbeat', queue ? { queue } : {}), 5_000, 'heartbeat timeout');
    } catch {
        // 主进程暂时不可用时由下一次心跳恢复。
    } finally {
        heartbeatBusy = false;
        if (heartbeatQueued) {
            const wantsQueue = queuedWantsQueue;
            heartbeatQueued = false;
            queuedWantsQueue = false;
            void heartbeat(folium, wantsQueue);
        }
    }
}

function presentQueueSnapshot(snapshot) {
    return {
        items: (Array.isArray(snapshot?.items) ? snapshot.items : []).map((item) => ({
            index: item.index,
            song: {
                id: item.song?.id ?? null,
                title: item.song?.title || '',
                artist: item.song?.artist || '',
                album: item.song?.album ?? null,
                source: item.song?.source ?? null,
            },
        })),
        currentIndex: Number.isInteger(snapshot?.currentIndex) ? snapshot.currentIndex : null,
        length: Number.isInteger(snapshot?.length) ? snapshot.length : (Array.isArray(snapshot?.items) ? snapshot.items.length : 0),
        version: typeof snapshot?.version === 'string' && snapshot.version ? snapshot.version : null,
    };
}

function wake(folium, includeQueue) {
    if (heartbeatBusy) {
        heartbeatQueued = true;
        queuedWantsQueue = queuedWantsQueue || includeQueue;
        return;
    }
    void heartbeat(folium, includeQueue);
}

async function currentSongDto(folium) {
    try {
        const state = await folium.playback.getState();
        if (state?.song?.ref) return state.song;
    } catch {
        // 回退到队列当前项。
    }
    try {
        const queue = await folium.playback.getQueue({ limit: 1 });
        const item = queue?.items?.[0];
        if (item?.song?.ref) return item.song;
    } catch {
        // 无法获取当前歌曲。
    }
    return null;
}

async function fetchAllQueue(folium) {
    const first = await folium.playback.getQueue({ offset: 0, limit: 500 });
    const length = Number.isInteger(first?.length) ? first.length : (first?.items?.length || 0);
    const items = [...(first?.items || [])];
    let version = first?.version;
    while (items.length < length && items.length < 5000) {
        const page = await folium.playback.getQueue({ offset: items.length, limit: 500 });
        const batch = page?.items || [];
        if (!batch.length) break;
        items.push(...batch);
        version = page?.version ?? version;
    }
    return { items, version, length };
}

async function replaceQueueWithRetry(folium, buildSongs) {
    let result = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const queue = await folium.playback.getQueue({ offset: 0, limit: 1 });
        if (typeof queue?.version !== 'string') throw new Error('当前播放队列不可用');
        const songs = await buildSongs();
        result = await folium.playback.replaceQueue(songs, { expectedVersion: queue.version });
        if (result?.status === 'replaced') return result;
        if (result?.status === 'refused' && result.reason === 'stale-version' && attempt === 0) continue;
        break;
    }
    throw new Error(queueRefusalMessage(result));
}

function pickField(source, names) {
    if (!source || typeof source !== 'object') return undefined;
    const wanted = names.map((name) => name.toLowerCase());
    for (const key of Object.keys(source)) {
        if (!wanted.includes(key.toLowerCase())) continue;
        const value = source[key];
        if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
}

function extractKugouArray(value) {
    const preferred = ['lists', 'list', 'info', 'songs', 'song_list', 'songlist', 'songList', 'audios', 'albums', 'items', 'records', 'special', 'specials', 'special_list', 'playlist', 'playlists', 'recommend_list', 'recommendations', 'data', 'result', 'response'];
    const queue = [value];
    const seen = new Set();
    while (queue.length) {
        const current = queue.shift();
        if (Array.isArray(current)) return current;
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        for (const key of preferred) {
            const next = current[key];
            if (Array.isArray(next)) return next;
            if (next && typeof next === 'object') queue.push(next);
        }
    }
    return [];
}

function extractKugouTotal(response) {
    const queue = [response];
    const seen = new Set();
    while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        for (const key of ['total', 'list_count', 'total_count', 'count']) {
            const value = current[key];
            if (value !== undefined && value !== null && Number.isFinite(Number(value))) return Number(value);
        }
        for (const key of ['data', 'body', 'info', 'result']) {
            if (current[key] && typeof current[key] === 'object') queue.push(current[key]);
        }
    }
    return null;
}

async function kugouApi(operation, params = {}) {
    const bridge = typeof window !== 'undefined' ? window.electron?.kugouRequest : null;
    if (typeof bridge !== 'function') throw new Error('当前环境无法访问酷狗接口');
    return bridge.call(window.electron, operation, params);
}

function extractKugouUserId(response) {
    const queue = [response];
    const seen = new Set();
    while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        const id = pickField(current, ['userid', 'user_id', 'uid', 'id']);
        const hasUserShape = Boolean(current.nickname || current.nick_name || current.username || current.user_name || current.userid || current.user_id || current.userinfo || current.user_info || current.profile);
        if (id !== undefined && hasUserShape) return String(id);
        for (const key of ['data', 'body', 'user_info', 'userinfo', 'profile', 'info']) {
            if (current[key] && typeof current[key] === 'object') queue.push(current[key]);
        }
    }
    return '';
}

function kugouPlaylistFromRaw(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const source = pickField(raw, ['source']);
    if (Number(source) === 2) return null;
    if (pickField(raw, ['musiclib_id', 'musicLibId']) !== undefined) return null;
    const id = pickField(raw, ['global_collection_id', 'globalCollectionId', 'specialid', 'specialId', 'id']);
    if (id === undefined) return null;
    const countValue = pickField(raw, ['song_count', 'songCount', 'count', 'm_count', 'music_num', 'total']);
    const trackCount = countValue !== undefined && Number.isFinite(Number(countValue)) ? Number(countValue) : null;
    const typeValue = pickField(raw, ['type']);
    const isOwned = typeValue === undefined || Number(typeValue) === 0;
    return {
        kind: 'playlist',
        source: 'kugou',
        id: String(id),
        name: String(pickField(raw, ['name', 'listname', 'listName', 'specialname', 'title']) || '未命名歌单'),
        artist: '',
        trackCount,
        isOwned,
        ref: `kugou-playlist:${String(id)}`,
    };
}

async function fetchKugouUserPlaylists() {
    const bridge = typeof window !== 'undefined' ? window.electron?.kugouRequest : null;
    if (typeof bridge !== 'function') return [];
    let userId = '';
    try {
        userId = localStorage.getItem('online_provider:kugou:userid') || '';
    } catch {
        // 读取本地登录标记失败时回退到账号详情接口。
    }
    if (!userId) {
        try {
            userId = extractKugouUserId(await kugouApi('user_detail', {}));
        } catch {
            return [];
        }
    }
    if (!userId) return [];
    const playlists = [];
    const seen = new Set();
    for (let page = 1; page <= 3; page += 1) {
        let response;
        try {
            response = await kugouApi('user_playlist', { userid: String(userId), page, pagesize: 100 });
        } catch {
            break;
        }
        const items = extractKugouArray(response);
        if (!items.length) break;
        for (const raw of items) {
            const playlist = kugouPlaylistFromRaw(raw);
            if (!playlist || seen.has(playlist.id)) continue;
            seen.add(playlist.id);
            playlists.push(playlist);
        }
        const total = extractKugouTotal(response);
        if (items.length < 100 || (total !== null && page * 100 >= total)) break;
    }
    return playlists;
}

function kugouHashFromRaw(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const nodes = [raw, raw.base, raw.audio_info, raw.audioInfo];
    for (const node of nodes) {
        const value = pickField(node, ['FileHash', 'fileHash', 'hash', 'Hash', 'audio_hash', 'audioHash', 'kgHash', 'hash_128']);
        if (value !== undefined) return String(value).trim().toUpperCase();
    }
    return '';
}

async function fetchKugouPlaylistHashes(playlistId, maxTracks) {
    const hashes = [];
    const seen = new Set();
    for (let page = 1; page <= 10 && hashes.length < maxTracks; page += 1) {
        let response;
        try {
            response = await kugouApi('playlist_track_all', { id: String(playlistId), pagesize: 100, page });
        } catch (error) {
            if (page === 1) throw error;
            break;
        }
        const items = extractKugouArray(response);
        if (!items.length) break;
        for (const raw of items) {
            const hash = kugouHashFromRaw(raw);
            if (!hash || seen.has(hash)) continue;
            seen.add(hash);
            hashes.push(hash);
            if (hashes.length >= maxTracks) break;
        }
        if (items.length < 100) break;
    }
    return hashes;
}

async function resolveKugouHashes(folium, hashes) {
    if (!folium.omni?.resolveSongs) throw new Error('当前 Folia 版本不支持解析酷狗歌曲');
    const chunkSize = 10;
    const chunks = [];
    for (let start = 0; start < hashes.length; start += chunkSize) {
        chunks.push({ start, ids: hashes.slice(start, start + chunkSize) });
    }
    const results = new Array(hashes.length).fill(null);
    let next = 0;
    async function worker() {
        while (next < chunks.length) {
            const job = chunks[next];
            next += 1;
            const keys = job.ids.map((id) => ({ source: 'kugou', id }));
            try {
                const resolved = await folium.omni.resolveSongs(keys);
                for (let index = 0; index < job.ids.length; index += 1) {
                    const entry = Array.isArray(resolved) ? resolved[index] : null;
                    if (entry?.status === 'found' && entry.song?.ref) results[job.start + index] = entry.song;
                }
            } catch {
                // 该批次歌曲解析失败时跳过。
            }
        }
    }
    const workers = Math.min(6, chunks.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return dedupeSongs(results.filter(Boolean));
}

async function fetchKugouPlaylistSongs(folium, playlistId, limit) {
    const key = `${playlistId}:${limit}`;
    const cached = kugouPlaylistCache.get(key);
    if (cached && Date.now() - cached.at < 120_000) return cached.songs;
    const hashes = await fetchKugouPlaylistHashes(playlistId, limit);
    const songs = hashes.length ? await resolveKugouHashes(folium, hashes) : [];
    if (kugouPlaylistCache.size >= 20) kugouPlaylistCache.delete(kugouPlaylistCache.keys().next().value);
    kugouPlaylistCache.set(key, { at: Date.now(), songs });
    return songs;
}

async function executeCommand(folium, command) {
    const { action, value } = command || {};
    switch (action) {
        case 'play':
            await folium.playback.play();
            break;
        case 'pause':
            await folium.playback.pause();
            break;
        case 'toggle':
            await folium.playback.toggle();
            break;
        case 'next':
            await folium.playback.next();
            break;
        case 'previous':
            await folium.playback.previous();
            break;
        case 'seek':
            await folium.playback.seek(Number(value));
            break;
        case 'volume':
            await folium.playback.setVolume(Number(value));
            break;
        case 'muted':
            await folium.playback.setMuted(Boolean(value));
            break;
        case 'loopMode':
            await folium.playback.setLoopMode(value);
            break;
        case 'playQueue': {
            const index = Number(value);
            const snapshot = await withTimeout(
                folium.playback.getQueue({ offset: index, limit: 1 }),
                5_000,
                'getQueue timeout',
            );
            const item = snapshot?.items?.find((entry) => entry.index === index);
            if (!item) throw new Error('队列已变化，请刷新后重试');
            const played = await folium.playback.playQueueItem(item.index, item.song.ref ?? undefined);
            if (played === false) throw new Error('点播失败');
            break;
        }
        case 'queuePage': {
            const offset = Number(value?.offset);
            const limit = Number(value?.limit ?? QUEUE_PAGE_SIZE);
            if (!Number.isInteger(offset) || offset < 0 || offset > 4999) throw new Error('队列分页位置无效');
            if (!Number.isInteger(limit) || limit < 1 || limit > QUEUE_PAGE_SIZE) throw new Error('队列分页大小无效');
            const snapshot = await withTimeout(
                folium.playback.getQueue({ offset, limit }),
                5_000,
                'getQueue timeout',
            );
            const page = presentQueueSnapshot(snapshot);
            // 让主进程手里的队列版本随之刷新；队列真变了时它会推送新的首 50 首。
            await heartbeat(folium, true);
            return { ok: true, ...page };
        }
        case 'searchSongs': {
            if (!folium.omni?.searchSongs) throw new Error('当前 Folia 版本不支持歌曲搜索');
            const query = String(command.query || '').trim();
            if (!query) throw new Error('请输入搜索关键词');
            const options = { limit: 30 };
            if (command.providerId) options.providerId = String(command.providerId);
            const page = await folium.omni.searchSongs(query, options);
            return {
                ok: true,
                items: Array.isArray(page?.items) ? page.items : [],
                total: Number.isFinite(page?.total) ? page.total : null,
            };
        }
        case 'enqueue': {
            if (!command.song?.ref) throw new Error('歌曲已失效，请重新搜索');
            const added = folium.playback.enqueue(command.song);
            if (added === false) throw new Error('加入队列失败');
            break;
        }
        case 'playSong': {
            if (!command.song?.ref) throw new Error('歌曲已失效，请重新搜索');
            const played = await folium.playback.playSong(command.song);
            if (played === false) throw new Error('点播失败');
            break;
        }
        case 'playlistCollections': {
            if (!folium.omni) throw new Error('当前 Folia 版本不支持歌单检索');
            const collections = [];
            try {
                collections.push(...await fetchKugouUserPlaylists());
            } catch {
                // 酷狗接口不可用时仍返回当前歌曲的合集。
            }
            const song = await currentSongDto(folium);
            if (song) {
                try {
                    const album = await folium.omni.getAlbum(song);
                    if (album) collections.push(album);
                } catch {
                    // 当前音源不支持专辑信息。
                }
                try {
                    const artists = await folium.omni.getArtists(song);
                    for (const artist of (artists || []).slice(0, 2)) {
                        if (!artist) continue;
                        collections.push(artist);
                        try {
                            const albums = await folium.omni.getArtistAlbums(artist, { limit: 12 });
                            for (const album of (albums?.items || [])) collections.push(album);
                        } catch {
                            // 当前音源不支持歌手专辑。
                        }
                    }
                } catch {
                    // 当前音源不支持歌手信息。
                }
            }
            return { ok: true, collections };
        }
        case 'collectionTracks': {
            const collection = command.collection;
            if (collection?.kind === 'playlist' && collection?.source === 'kugou') {
                const songs = await fetchKugouPlaylistSongs(folium, String(collection.id), 100);
                if (!songs.length) throw new Error('歌单里没有可播放的歌曲');
                return { ok: true, items: songs, total: songs.length };
            }
            if (!collection?.ref) throw new Error('歌单已失效，请重新加载');
            if (!folium.omni?.getTracks) throw new Error('当前 Folia 版本不支持歌单检索');
            const page = await folium.omni.getTracks(collection, { limit: 100 });
            return {
                ok: true,
                items: Array.isArray(page?.items) ? page.items : [],
                total: Number.isFinite(page?.total) ? page.total : null,
            };
        }
        case 'playCollection': {
            const collection = command.collection;
            if (collection?.kind === 'playlist' && collection?.source === 'kugou') {
                const songs = await fetchKugouPlaylistSongs(folium, String(collection.id), KUGOU_PLAYLIST_TRACK_LIMIT);
                if (!songs.length) throw new Error('歌单里没有可播放的歌曲');
                const replaced = await replaceQueueWithRetry(folium, async () => songs);
                try {
                    await folium.playback.playQueueItem(0);
                } catch {
                    // 队列已替换，播放指令失败时由用户再次点播。
                }
                return { ok: true, status: replaced.status, length: replaced.length };
            }
            if (!collection?.ref) throw new Error('歌单已失效，请重新加载');
            if (!folium.omni?.getTracks) throw new Error('当前 Folia 版本不支持歌单检索');
            const tracks = [];
            let cursor = null;
            for (let page = 0; page < 10; page += 1) {
                const result = await folium.omni.getTracks(collection, cursor ? { limit: 100, cursor } : { limit: 100 });
                const items = Array.isArray(result?.items) ? result.items : [];
                tracks.push(...items);
                cursor = result?.nextCursor ?? null;
                if (!cursor || !items.length) break;
            }
            if (!tracks.length) throw new Error('歌单里没有可播放的歌曲');
            const uniqueTracks = dedupeSongs(tracks);
            const replaced = await replaceQueueWithRetry(folium, async () => uniqueTracks);
            try {
                await folium.playback.playQueueItem(0);
            } catch {
                // 队列已替换，播放指令失败时由用户再次点播。
            }
            return { ok: true, status: replaced.status, length: replaced.length };
        }
        case 'reorderQueue': {
            const order = Array.isArray(command.order) ? command.order : [];
            if (!order.length) throw new Error('排序顺序无效');
            await replaceQueueWithRetry(folium, async () => {
                const queue = await fetchAllQueue(folium);
                const byIndex = new Map(queue.items.map((item) => [item.index, item.song]));
                const orderedSongs = order.map((index) => byIndex.get(index));
                if (orderedSongs.some((song) => !song)) throw new Error('队列已变化，请刷新后重试');
                const targets = new Set(order);
                let cursor = 0;
                return queue.items.map((item) => (targets.has(item.index) ? orderedSongs[cursor++] : item.song));
            });
            break;
        }
        default:
            throw new Error('不支持的操作');
    }
    await heartbeat(folium, true);
    return { ok: true };
}

export default function activate(folium) {
    folium.registries.commands.register({
        id: 'web-remote-show-info',
        label: { 'zh-CN': '手机遥控：显示访问地址', en: 'Mobile remote: show access URL' },
        description: {
            'zh-CN': '显示手机遥控的局域网访问地址和连接状态。',
            en: 'Show the LAN URL and connection status of the mobile remote.',
        },
        run: async () => {
            const info = await folium.rpc.call('remote-info');
            toast(folium, `${info.urls[0]}　${info.connected ? '手机控制端已连接' : '等待手机连接'}`, 'info', 8000);
            return info;
        },
    });

    folium.registries.commands.register({
        id: 'web-remote-show-code',
        label: { 'zh-CN': '手机遥控：查看访问口令', en: 'Mobile remote: show access code' },
        description: {
            'zh-CN': '仅在本机 Folia 中显示当前访问口令，口令不会写入日志。若系统安全存储不可用，重启后请使用短期二维码或重置访问口令。',
            en: 'Show the current access code locally in Folia. The code is never written to logs. If secure storage is unavailable, use a short-lived QR code or reset the code after a restart.',
        },
        run: async () => {
            const info = await folium.rpc.call('remote-show-code');
            toast(folium, `访问口令：${info.code}\n地址：${info.urls[0] || '暂不可用'}`, 'info', 20_000);
            return { code: info.code, urls: info.urls };
        },
    });

    folium.registries.commands.register({
        id: 'web-remote-show-qr',
        label: { 'zh-CN': '手机遥控：显示二维码', en: 'Mobile remote: show QR code' },
        description: {
            'zh-CN': '打开短期、一次性的手机配对二维码，扫码自动登录。二维码 2 分钟内有效，不包含长期访问口令。',
            en: 'Open a short-lived, single-use pairing QR code for automatic sign-in. It expires in 2 minutes and does not contain the long-lived access code.',
        },
        run: async () => {
            const info = await folium.rpc.call('remote-show-qr');
            const lifetime = Number.isFinite(info.ttlSeconds) ? `（${info.ttlSeconds} 秒内有效，仅可使用一次）` : '';
            toast(folium, `配对二维码已打开${lifetime}：${info.url}`, 'success', 6000);
            return { url: info.url, expiresAt: info.expiresAt, ttlSeconds: info.ttlSeconds };
        },
    });

    folium.registries.commands.register({
        id: 'web-remote-reset-code',
        label: { 'zh-CN': '手机遥控：重置访问口令', en: 'Mobile remote: reset access code' },
        description: {
            'zh-CN': '生成新的访问口令，并让所有已登录设备和实时连接立即失效；重启后也不会恢复旧登录。',
            en: 'Generate a new access code and immediately revoke all signed-in devices and live connections. Old sessions stay invalid after a restart.',
        },
        run: async () => {
            const info = await folium.rpc.call('remote-reset-code');
            toast(folium, `新访问口令：${info.code}\n地址：${info.urls[0]}`, 'success', 20_000);
            return { code: info.code, urls: info.urls };
        },
    });

    registerProgressQrButton(folium);

    folium.rpc?.on?.('execute-command', async (request) => {
        const requestId = String(request?.requestId || '');
        if (!requestId) return;
        try {
            const result = await executeCommand(folium, request);
            await folium.rpc.call('command-result', { requestId, result });
        } catch (error) {
            await folium.rpc.call('command-result', { requestId, error: errorMessage(error) }).catch(() => undefined);
        }
    });

    const disposers = [];
    const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && !document.hidden) wake(folium, true);
    };
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
        disposers.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
    }
    const eventNames = [
        ['playback.songChanged', false],
        ['playback.stateChanged', false],
        ['playback.seeked', false],
        ['playback.volumeChanged', false],
        ['playback.loopModeChanged', false],
        ['playback.failed', false],
        ['playback.queueChanged', true],
    ];
    if (folium.events?.on) {
        for (const [name, withQueue] of eventNames) {
            try {
                const off = folium.events.on(name, () => wake(folium, withQueue));
                if (typeof off === 'function') disposers.push(off);
            } catch {
                // 未知事件在旧版本中忽略。
            }
        }
    }

    void heartbeat(folium, true);
    const timer = setInterval(() => {
        heartbeatCount += 1;
        const includeQueue = heartbeatCount % QUEUE_EVERY === 0;
        if (heartbeatBusy) {
            heartbeatQueued = true;
            queuedWantsQueue = queuedWantsQueue || includeQueue;
            return;
        }
        void heartbeat(folium, includeQueue);
    }, HEARTBEAT_MS);
    return () => {
        clearInterval(timer);
        for (const off of disposers) {
            try {
                off();
            } catch {
                // 已释放。
            }
        }
    };
}
