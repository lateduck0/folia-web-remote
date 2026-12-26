'use strict';

const $ = (id) => document.getElementById(id);
const LOOP_ORDER = ['off', 'all', 'one'];
const LOOP_LABELS = { off: '不循环', all: '列表循环', one: '单曲循环' };
const SOURCE_LABELS = {
  kugou: '酷狗',
  netease: '网易云',
  qq: 'QQ音乐',
  local: '本地',
  apple: 'Apple Music',
  spotify: 'Spotify',
  bilibili: '哔哩哔哩',
};
const DRAWERS = ['queueDrawer', 'playlistDrawer', 'searchDrawer'];
const QUEUE_PAGE_SIZE = 50;
const QUEUE_SORT_HOLD_MS = 380;
const QUEUE_SORT_AUTOSCROLL_MAX_SPEED = 900;

const state = {
  song: null,
  state: 'stopped',
  position: 0,
  duration: 0,
  volume: 0,
  muted: false,
  loopMode: 'off',
  connected: false,
};
let queueState = { connected: false, items: [], currentIndex: null, length: 0, version: null, loading: false, error: false };
let queueEpoch = 0;
let queueLoadToken = 0;
let queueScrollGuardUntil = 0;
let queueResetScroll = false;
let anchorPosition = 0;
let anchorTime = 0;
let pollTimer = null;
let tickTimer = null;
let seekDragging = false;
let volumeDragging = false;
let messageTimer = null;
let eventsSource = null;
let eventsOpen = false;
let deferredQueueRender = false;
let dragInfo = null;
let suppressQueueClick = false;
let suppressQueueClickTimer = 0;
let lastTap = { index: -1, time: 0 };
let collections = [];
let activeCollection = null;
let collectionsLoading = false;
let collectionsLoaded = false;
let activeDrawer = null;
let artworkKey = '';
const PENDING_TTL_MS = 3000;
const SEEK_CONFIRM_TOLERANCE = 3;
let pendingVolume = null;
let pendingSeek = null;

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function sourceLabel(source) {
  const key = String(source || '').toLowerCase();
  return SOURCE_LABELS[key] || (source ? String(source) : '');
}

function showMessage(text = '', kind = '') {
  const message = $('message');
  message.textContent = text;
  message.className = `toast${kind ? ` ${kind}` : ''}${text ? ' show' : ''}`;
  clearTimeout(messageTimer);
  if (text) {
    messageTimer = setTimeout(() => {
      message.className = `toast${kind ? ` ${kind}` : ''}`;
    }, 3800);
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      'X-Folia-Remote': '1',
      ...(options.headers || {}),
    },
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('服务返回了无法识别的内容');
  }
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error || `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function action(name, value) {
  showMessage();
  try {
    const data = await request('/api/action', { method: 'POST', body: JSON.stringify({ action: name, value }) });
    if (!eventsOpen) await Promise.all([refreshState(), refreshQueue()]);
    return data.result || { ok: true };
  } catch (error) {
    showMessage(error.message);
    if (error.status === 401) showLogin();
    return null;
  }
}

function setRangeFill(input, percent) {
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, percent))}%`);
}

function songIdentity(song) {
  if (!song) return '';
  return [song.source || '', song.id || '', song.title || '', song.artist || ''].join('|');
}

function resetAnchor() {
  anchorPosition = Number.isFinite(state.position) ? state.position : 0;
  anchorTime = performance.now();
}

function clearPendingVolume() {
  if (pendingVolume) clearTimeout(pendingVolume.timer);
  pendingVolume = null;
}

function setPendingVolume(value) {
  clearPendingVolume();
  const entry = { value, timer: 0 };
  entry.timer = setTimeout(() => {
    if (pendingVolume !== entry) return;
    pendingVolume = null;
    renderState();
  }, PENDING_TTL_MS);
  pendingVolume = entry;
  return entry;
}

function clearPendingSeek() {
  if (pendingSeek) clearTimeout(pendingSeek.timer);
  pendingSeek = null;
}

function setPendingSeek(position) {
  clearPendingSeek();
  const entry = { position, timer: 0 };
  entry.timer = setTimeout(() => {
    if (pendingSeek !== entry) return;
    pendingSeek = null;
    resetAnchor();
    renderState();
  }, PENDING_TTL_MS);
  pendingSeek = entry;
  return entry;
}

function livePosition() {
  if (state.state !== 'playing') return anchorPosition;
  const elapsed = Math.max(0, (performance.now() - anchorTime) / 1000);
  const position = anchorPosition + elapsed;
  return state.duration > 0 ? Math.min(state.duration, position) : position;
}

function renderProgress() {
  const position = livePosition();
  $('position').textContent = formatTime(position);
  $('duration').textContent = formatTime(state.duration);
  if (!seekDragging) {
    const percent = state.duration > 0 ? position / state.duration * 100 : 0;
    $('seek').value = Math.round(percent * 10);
    setRangeFill($('seek'), percent);
  }
}

function hashString(text) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

function updateArtwork() {
  const title = state.song?.title || '';
  const artist = state.song?.artist || '';
  const key = `${title}|${artist}`;
  if (key === artworkKey) return;
  artworkKey = key;
  const root = document.documentElement;
  let hue = 214;
  let hue2 = 248;
  if (title || artist) {
    const hash = hashString(key);
    hue = hash % 360;
    hue2 = (hue + 28 + ((hash >> 7) % 44)) % 360;
  }
  root.style.setProperty('--cover-a', `hsl(${hue} 60% 60%)`);
  root.style.setProperty('--cover-b', `hsl(${hue2} 55% 32%)`);
  root.style.setProperty('--bg-a', `hsl(${hue} 38% 25%)`);
  root.style.setProperty('--bg-b', `hsl(${hue2} 44% 10%)`);
  $('coverLetter').textContent = (title.trim().charAt(0) || 'F').toUpperCase();
}

function renderState() {
  const song = state.song;
  $('songTitle').textContent = song?.title || '等待播放';
  $('songArtist').textContent = song?.artist || 'Folia 手机遥控';
  document.title = song?.title ? `${song.title} · Folia 遥控` : 'Folia 手机遥控';

  const source = sourceLabel(song?.source);
  $('sourceTag').textContent = source;
  $('sourceTag').classList.toggle('hidden', !source);
  $('albumTag').textContent = song?.album ? `专辑 · ${song.album}` : '';
  $('albumTag').classList.toggle('hidden', !song?.album);
  $('stateTag').textContent = state.state === 'playing' ? '正在播放' : state.state === 'paused' ? '已暂停' : '已停止';

  updateArtwork();
  renderProgress();
  $('remoteView').classList.toggle('playing', state.state === 'playing');

  const playing = state.state === 'playing';
  $('iconPlay').classList.toggle('hidden', playing);
  $('iconPause').classList.toggle('hidden', !playing);
  $('playPause').setAttribute('aria-label', playing ? '暂停' : '播放');

  $('loopMode').classList.toggle('active', state.loopMode !== 'off');
  $('loopLabel').textContent = LOOP_LABELS[state.loopMode] || '不循环';

  $('mute').classList.toggle('muted', state.muted);
  $('muteLabel').textContent = state.muted ? '已静音' : '静音';
  $('mute').setAttribute('aria-label', state.muted ? '取消静音' : '静音');

  if (!volumeDragging) {
    const shownVolume = pendingVolume ? pendingVolume.value : state.volume;
    const volumePercent = Math.round(shownVolume * 100);
    $('volume').value = volumePercent;
    $('volumeValue').textContent = `${volumePercent}%`;
    setRangeFill($('volume'), volumePercent);
  }

  $('connection').className = `conn ${state.connected ? 'online' : 'offline'}`;
  $('connectionText').textContent = state.connected ? '在线' : '离线';
  $('connection').title = state.connected ? '已连接 Folia' : 'Folia 离线或正在唤醒';

  document.querySelectorAll('#queue .queue-item').forEach((item) => {
    const index = Number(item.dataset.index);
    const current = queueState.currentIndex != null
      ? index === queueState.currentIndex
      : Boolean(song && item.dataset.title === song.title && item.dataset.artist === song.artist);
    item.classList.toggle('current', current);
  });
}

function applyState(next) {
  const incoming = next || {};
  const songChanged = songIdentity(incoming.song) !== songIdentity(state.song);
  if (pendingSeek && (songChanged || incoming.state === 'stopped')) clearPendingSeek();
  Object.assign(state, incoming);

  if (pendingVolume && Math.abs(state.volume - pendingVolume.value) <= 0.005) clearPendingVolume();
  if (pendingSeek && Math.abs(state.position - pendingSeek.position) <= SEEK_CONFIRM_TOLERANCE) clearPendingSeek();

  // While a seek is unconfirmed, keep the optimistic anchor the user just chose
  // and ignore position updates from stale snapshots.
  if (!pendingSeek) resetAnchor();
  renderState();
  if (state.connected && activeDrawer === 'playlistDrawer' && !collectionsLoaded && !collectionsLoading) {
    void loadCollections();
  }
}

async function refreshState() {
  try {
    const data = await request('/api/state');
    applyState(data.state);
  } catch (error) {
    state.connected = false;
    renderState();
    if (error.status === 401) showLogin();
  }
}

async function refreshQueue() {
  try {
    const data = await request('/api/queue');
    applyQueue(data.queue);
  } catch (error) {
    if (error.status === 401) showLogin();
  }
}

function queueItemsSignature(items) {
  return items.map((item) => {
    const song = item?.song || {};
    return [item?.index, song.id ?? '', song.title || '', song.artist || '', song.album || '', song.source || ''].join('\u001f');
  }).join('\u001e');
}

function applyQueue(next) {
  const connected = Boolean(next?.connected);
  const incomingItems = Array.isArray(next?.items) ? next.items : [];
  const base = connected ? incomingItems.slice(0, QUEUE_PAGE_SIZE) : [];
  const incomingLength = Number.isInteger(next?.length) ? next.length : base.length;
  const currentIndex = Number.isInteger(next?.currentIndex) ? next.currentIndex : null;
  const version = typeof next?.version === 'string' && next.version ? next.version : null;
  const sameQueue = connected && queueState.connected && queueState.items.length >= base.length
    && incomingLength === queueState.length
    && (version && queueState.version
      ? version === queueState.version
      : (!version && !queueState.version && queueItemsSignature(queueState.items.slice(0, base.length)) === queueItemsSignature(base)));

  if (sameQueue) {
    // 同一队列的定时广播只带首 50 首，保留用户已经滑出来的后续分页。
    const merged = queueState.items.slice();
    for (let index = 0; index < base.length; index += 1) merged[index] = base[index];
    queueState = {
      ...queueState,
      items: merged,
      currentIndex,
      length: incomingLength,
      version: version || queueState.version,
    };
  } else {
    if (dragInfo) finishSortDrag(true);
    queueEpoch += 1;
    queueLoadToken += 1;
    queueResetScroll = true;
    queueState = {
      connected,
      items: base,
      currentIndex,
      length: connected ? incomingLength : 0,
      version,
      loading: false,
      error: false,
    };
  }
  renderQueue();
  renderState();
}

/* ---------- 抽屉 ---------- */
function openDrawer(id) {
  if (activeDrawer === id) return;
  if (activeDrawer) closeDrawer();
  activeDrawer = id;
  const drawer = $(id);
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  $('drawerBackdrop').classList.remove('hidden');
  if (id === 'playlistDrawer') {
    showCollectionsView();
    if (!collectionsLoaded && !collectionsLoading) void loadCollections();
  }
}

function closeDrawer() {
  if (!activeDrawer) return;
  const drawer = $(activeDrawer);
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  activeDrawer = null;
  $('drawerBackdrop').classList.add('hidden');
  if (dragInfo) finishSortDrag(true);
}

/* ---------- 播放队列 ---------- */
function queueItemElement(item) {
  const element = document.createElement('li');
  element.className = 'queue-item';
  element.dataset.index = String(item.index);
  element.dataset.title = item.song.title || '';
  element.dataset.artist = item.song.artist || '';
  element.setAttribute('role', 'button');
  element.tabIndex = 0;

  const index = document.createElement('span');
  index.className = 'queue-index';
  index.textContent = String(item.index + 1).padStart(2, '0');
  const copy = document.createElement('span');
  copy.className = 'queue-copy';
  const title = document.createElement('strong');
  title.textContent = item.song.title || '未知歌曲';
  const artist = document.createElement('small');
  artist.textContent = item.song.artist || '未知歌手';
  copy.append(title, artist);
  element.append(index, copy);

  element.addEventListener('click', (event) => {
    if (suppressQueueClick) {
      suppressQueueClick = false;
      clearTimeout(suppressQueueClickTimer);
      suppressQueueClickTimer = 0;
      lastTap = { index: -1, time: 0 };
      return;
    }
    if (event.detail === 0 || event.detail >= 2) {
      lastTap = { index: -1, time: 0 };
      void action('playQueue', item.index);
      return;
    }
    const now = Date.now();
    if (lastTap.index === item.index && now - lastTap.time <= 420) {
      lastTap = { index: -1, time: 0 };
      void action('playQueue', item.index);
    } else {
      lastTap = { index: item.index, time: now };
    }
  });
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void action('playQueue', item.index);
    }
  });
  return element;
}

function renderQueueMeta() {
  const loaded = queueState.items.length;
  const total = queueState.length;
  $('queueCount').textContent = loaded ? (loaded < total ? `已加载 ${loaded} / 共 ${total} 首` : `共 ${total} 首`) : '';
  $('queueLabel').textContent = total ? `队列 ${total}` : '队列';
  if (dragInfo?.active) {
    $('queueHint').textContent = '拖到列表上端 / 下端自动滚动 · 松手保存';
  } else if (!queueState.connected) {
    $('queueHint').textContent = '长按歌曲拖动排序 · 播放器离线';
  } else if (queueState.loading) {
    $('queueHint').textContent = '正在加载更多歌曲…';
  } else if (queueState.error) {
    $('queueHint').textContent = '加载更多失败 · 滑到底重试';
  } else if (loaded >= total) {
    $('queueHint').textContent = loaded ? `长按歌曲拖动排序 · 双击切歌 · 已显示全部 ${total} 首` : `长按歌曲拖动排序 · 双击切歌 · 每批 ${QUEUE_PAGE_SIZE} 首`;
  } else {
    $('queueHint').textContent = `长按歌曲拖动排序 · 双击切歌 · 滑到底加载更多（每批 ${QUEUE_PAGE_SIZE} 首）`;
  }
}

function renderQueue() {
  if (dragInfo) {
    deferredQueueRender = true;
    return;
  }
  const list = $('queue');
  const resetting = queueResetScroll;
  queueResetScroll = false;
  if (resetting) queueScrollGuardUntil = performance.now() + 180;
  const previousScroll = resetting ? 0 : list.scrollTop;
  list.replaceChildren();
  renderQueueMeta();
  if (!queueState.items.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = queueState.connected ? '队列是空的' : '播放器离线';
    list.append(empty);
    list.scrollTop = 0;
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const item of queueState.items) fragment.append(queueItemElement(item));
  list.append(fragment);
  list.scrollTop = previousScroll;
}

async function loadMoreQueue() {
  if (queueState.loading || !queueState.connected || dragInfo) return false;
  if (queueState.items.length >= queueState.length) return false;
  const offset = queueState.items.length;
  const version = queueState.version;
  const epoch = queueEpoch;
  const token = ++queueLoadToken;
  queueState.loading = true;
  queueState.error = false;
  renderQueueMeta();
  try {
    const page = await action('queuePage', { offset, limit: QUEUE_PAGE_SIZE });
    if (token !== queueLoadToken || epoch !== queueEpoch) return false;
    if (!page) {
      queueState.error = true;
      return false;
    }
    if (version && page.version && page.version !== version) {
      queueState.error = true;
      await refreshQueue();
      return false;
    }
    if (Number.isInteger(page.length)) queueState.length = page.length;
    if (Number.isInteger(page.currentIndex)) queueState.currentIndex = page.currentIndex;
    if (typeof page.version === 'string' && page.version) queueState.version = page.version;
    const known = new Set(queueState.items.map((item) => item.index));
    let added = 0;
    for (const item of Array.isArray(page.items) ? page.items : []) {
      if (!item || !Number.isInteger(item.index) || known.has(item.index)) continue;
      queueState.items.push(item);
      known.add(item.index);
      added += 1;
    }
    if (!added && queueState.items.length < queueState.length) queueState.error = true;
    return added > 0;
  } finally {
    if (token === queueLoadToken) {
      queueState.loading = false;
      renderQueue();
      renderState();
    }
  }
}

function bindQueueScroll() {
  const list = $('queue');
  list.addEventListener('scroll', () => {
    if (activeDrawer !== 'queueDrawer' || dragInfo) return;
    if (performance.now() < queueScrollGuardUntil) return;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 96) void loadMoreQueue();
  }, { passive: true });
}

/* ---------- 歌曲列表与歌单 ---------- */
function trackRowElement(song) {
  const row = document.createElement('li');
  row.className = 'track-row';
  row.setAttribute('role', 'button');
  row.tabIndex = 0;

  const copy = document.createElement('div');
  copy.className = 'track-copy';
  const title = document.createElement('strong');
  title.textContent = song.title || '未知歌曲';
  const sub = document.createElement('small');
  sub.textContent = [song.artist || '未知歌手', song.album].filter(Boolean).join(' · ');
  copy.append(title, sub);

  const actions = document.createElement('div');
  actions.className = 'track-actions';
  const play = document.createElement('button');
  play.type = 'button';
  play.className = 'round-btn play';
  play.textContent = '▶';
  play.setAttribute('aria-label', `播放 ${song.title || ''}`);
  const enqueue = document.createElement('button');
  enqueue.type = 'button';
  enqueue.className = 'round-btn';
  enqueue.textContent = '+';
  enqueue.setAttribute('aria-label', `加入队列 ${song.title || ''}`);
  if (!song.token) {
    play.disabled = true;
    enqueue.disabled = true;
  }

  const playNow = async () => {
    const result = await action('playSong', song.token);
    if (result) showMessage(`正在播放：${song.title || '未知歌曲'}`, 'success');
  };
  play.addEventListener('click', (event) => {
    event.stopPropagation();
    void playNow();
  });
  enqueue.addEventListener('click', async (event) => {
    event.stopPropagation();
    const result = await action('enqueue', song.token);
    if (result) showMessage(`已加入播放队列：${song.title || '未知歌曲'}`, 'success');
  });
  row.addEventListener('click', () => { void playNow(); });
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void playNow();
    }
  });

  actions.append(play, enqueue);
  row.append(copy, actions);
  return row;
}

function renderTrackList(list, songs, emptyText) {
  list.replaceChildren();
  if (!songs.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = emptyText;
    list.append(empty);
    return;
  }
  for (const song of songs) list.append(trackRowElement(song));
}

function collectionRowElement(collection, kindClass) {
  const row = document.createElement('li');
  row.className = `collection-row ${kindClass}`;
  row.setAttribute('role', 'button');
  row.tabIndex = 0;

  const tile = document.createElement('span');
  tile.className = 'collection-tile';
  tile.textContent = (collection.name || '歌').trim().charAt(0).toUpperCase() || '歌';

  const copy = document.createElement('div');
  copy.className = 'collection-copy';
  const name = document.createElement('strong');
  name.className = 'collection-name';
  name.textContent = collection.name || '未命名';
  const meta = document.createElement('small');
  meta.className = 'collection-meta';
  const kindLabel = collection.kind === 'album'
    ? '专辑'
    : collection.kind === 'artist'
      ? '歌手'
      : collection.owned ? '自建歌单' : '收藏歌单';
  meta.textContent = [kindLabel, sourceLabel(collection.source), collection.trackCount ? `${collection.trackCount} 首` : '']
    .filter(Boolean)
    .join(' · ');
  copy.append(name, meta);

  const playAll = document.createElement('button');
  playAll.type = 'button';
  playAll.className = 'round-btn play';
  playAll.textContent = '▶';
  playAll.setAttribute('aria-label', `全部播放 ${collection.name || ''}`);
  playAll.addEventListener('click', (event) => {
    event.stopPropagation();
    void playCollection(collection);
  });

  row.append(tile, copy, playAll);
  row.addEventListener('click', () => { void loadCollectionTracks(collection); });
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadCollectionTracks(collection);
    }
  });
  return row;
}

function renderCollections() {
  const container = $('playlistCollections');
  container.replaceChildren();
  if (!collections.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '没有可显示的歌单';
    container.append(empty);
    return;
  }
  const owned = collections.filter((item) => item.kind === 'playlist' && item.owned);
  const collected = collections.filter((item) => item.kind === 'playlist' && !item.owned);
  const related = collections.filter((item) => item.kind !== 'playlist');
  const groups = [
    { title: '我的歌单', items: owned, kindClass: 'kind-owned' },
    { title: '收藏歌单', items: collected, kindClass: 'kind-collected' },
    { title: '专辑与歌手', items: related, kindClass: 'kind-related' },
  ].filter((group) => group.items.length);

  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'collection-section';
    const heading = document.createElement('h3');
    heading.className = 'section-title';
    heading.textContent = group.title;
    const count = document.createElement('small');
    count.textContent = String(group.items.length);
    heading.append(count);
    const list = document.createElement('ul');
    list.className = 'collection-list';
    for (const collection of group.items) list.append(collectionRowElement(collection, group.kindClass));
    section.append(heading, list);
    container.append(section);
  }
}

function showCollectionsView() {
  activeCollection = null;
  $('collectionsView').classList.remove('hidden');
  $('collectionDetail').classList.add('hidden');
  $('playlistDrawerTitle').textContent = '歌单';
}

async function loadCollections() {
  if (collectionsLoading) return;
  collectionsLoading = true;
  $('playlistStatus').textContent = '正在读取歌单…';
  try {
    const result = await action('playlistCollections');
    if (!result) {
      $('playlistStatus').textContent = '读取失败，请确认播放器已连接';
      return;
    }
    collections = Array.isArray(result.collections) ? result.collections : [];
    collectionsLoaded = true;
    renderCollections();
    $('playlistStatus').textContent = collections.length ? `共 ${collections.length} 个歌单` : '当前没有可读取的相关歌单';
  } finally {
    collectionsLoading = false;
  }
}

async function loadCollectionTracks(collection) {
  activeCollection = collection;
  $('collectionsView').classList.add('hidden');
  $('collectionDetail').classList.remove('hidden');
  $('playlistDrawerTitle').textContent = collection.kind === 'album' ? '专辑' : collection.kind === 'artist' ? '歌手' : '歌单';
  const label = collection.kind === 'album' ? '专辑' : collection.kind === 'artist' ? '歌手' : '歌单';
  $('playlistTracksTitle').textContent = `${label} · ${collection.name || ''}`;
  const list = $('playlistTracks');
  list.replaceChildren();
  const loading = document.createElement('li');
  loading.className = 'empty';
  loading.textContent = '正在加载歌曲…';
  list.append(loading);
  const result = await action('collectionTracks', collection.token);
  if (!result) {
    renderTrackList(list, [], '加载失败');
    return;
  }
  renderTrackList(list, Array.isArray(result.items) ? result.items : [], '歌单里没有歌曲');
}

async function playCollection(collection) {
  showMessage(`正在切换歌单：${collection.name || ''}`);
  const result = await action('playCollection', collection.token);
  if (result) {
    showMessage(`已开始播放：${collection.name || ''}`, 'success');
    closeDrawer();
  } else {
    showMessage('切换歌单失败');
  }
}

/* ---------- 队列长按拖拽排序 ---------- */
function suppressQueueClickOnce() {
  suppressQueueClick = true;
  clearTimeout(suppressQueueClickTimer);
  suppressQueueClickTimer = setTimeout(() => {
    suppressQueueClick = false;
    suppressQueueClickTimer = 0;
  }, 350);
}

function stopSortAutoScroll(candidate) {
  if (candidate.frame) cancelAnimationFrame(candidate.frame);
  candidate.frame = 0;
}

function queueEdgeStrength(list, y) {
  const rect = list.getBoundingClientRect();
  if (!(rect.height > 0)) return { direction: 0, strength: 0 };
  const zone = Math.min(72, Math.max(40, rect.height * 0.16));
  if (y < rect.top + zone) return { direction: -1, strength: Math.min(1, (rect.top + zone - y) / zone) };
  if (y > rect.bottom - zone) return { direction: 1, strength: Math.min(1, (y - (rect.bottom - zone)) / zone) };
  return { direction: 0, strength: 0 };
}

function stepSortAutoScroll(candidate) {
  if (dragInfo !== candidate || !candidate.active) return;
  const now = performance.now();
  const elapsed = Math.min(50, Math.max(0, now - candidate.frameTime));
  candidate.frameTime = now;
  const list = candidate.list;
  const { direction, strength } = queueEdgeStrength(list, candidate.lastY);
  if (direction && strength > 0) {
    const speed = QUEUE_SORT_AUTOSCROLL_MAX_SPEED * (0.15 + 0.85 * strength);
    const before = list.scrollTop;
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = Math.max(0, Math.min(maxScroll, before + direction * speed * elapsed / 1000));
    if (list.scrollTop !== before) moveSortItem(candidate, candidate.lastY);
  }
  candidate.frame = requestAnimationFrame(() => stepSortAutoScroll(candidate));
}

function beginSortCandidate(item, x, y, type, id) {
  const candidate = {
    item,
    list: item.parentElement,
    type,
    id,
    startX: x,
    startY: y,
    lastX: x,
    lastY: y,
    active: false,
    timer: null,
    frame: 0,
    frameTime: 0,
  };
  candidate.timer = setTimeout(() => {
    if (dragInfo !== candidate) return;
    if (activeDrawer !== 'queueDrawer') {
      cancelSortCandidate();
      return;
    }
    candidate.active = true;
    candidate.item.classList.add('dragging');
    candidate.list.classList.add('drag-active');
    renderQueueMeta();
    try { navigator.vibrate?.(10); } catch { /* 不支持震动。 */ }
    candidate.frameTime = performance.now();
    candidate.frame = requestAnimationFrame(() => stepSortAutoScroll(candidate));
  }, QUEUE_SORT_HOLD_MS);
  dragInfo = candidate;
}

function cancelSortCandidate() {
  if (!dragInfo) return;
  clearTimeout(dragInfo.timer);
  dragInfo = null;
  if (deferredQueueRender) {
    deferredQueueRender = false;
    renderQueue();
  } else {
    renderQueueMeta();
  }
}

function moveSortItem(candidate, clientY) {
  const list = candidate.list;
  const siblings = [...list.querySelectorAll('.queue-item')].filter((element) => element !== candidate.item);
  let before = null;
  for (const element of siblings) {
    const box = element.getBoundingClientRect();
    if (clientY < box.top + box.height / 2) {
      before = element;
      break;
    }
  }
  if (before) {
    if (candidate.item.nextElementSibling !== before) list.insertBefore(candidate.item, before);
  } else if (list.lastElementChild !== candidate.item) {
    list.append(candidate.item);
  }
}

function handleSortMove(event, x, y) {
  const candidate = dragInfo;
  if (!candidate) return;
  candidate.lastX = x;
  candidate.lastY = y;
  if (!candidate.active) {
    if (Math.hypot(x - candidate.startX, y - candidate.startY) > 10) cancelSortCandidate();
    return;
  }
  if (event.cancelable) event.preventDefault();
  moveSortItem(candidate, y);
}

async function submitReorder(order) {
  const result = await action('reorderQueue', order);
  if (!result) refreshQueue();
  else showMessage('播放顺序已保存', 'success');
}

function finishSortDrag(cancelled) {
  const candidate = dragInfo;
  if (!candidate) return;
  clearTimeout(candidate.timer);
  stopSortAutoScroll(candidate);
  const wasActive = candidate.active;
  candidate.item.classList.remove('dragging');
  candidate.list?.classList?.remove('drag-active');
  dragInfo = null;
  if (wasActive) suppressQueueClickOnce();
  if (!wasActive || cancelled) {
    if (deferredQueueRender) {
      deferredQueueRender = false;
      renderQueue();
    } else {
      renderQueueMeta();
    }
    return;
  }
  const order = [...candidate.list.querySelectorAll('.queue-item')].map((element) => Number(element.dataset.index));
  const original = queueState.items.map((item) => item.index);
  const changed = order.length === original.length && order.some((value, index) => value !== original[index]);
  if (changed) {
    const byIndex = new Map(queueState.items.map((item) => [item.index, item]));
    queueState.items = order.map((index) => byIndex.get(index)).filter(Boolean);
    deferredQueueRender = false;
    renderQueueMeta();
    void submitReorder(order);
  } else if (deferredQueueRender) {
    deferredQueueRender = false;
    renderQueue();
  } else {
    renderQueueMeta();
  }
}

function bindSortGestures() {
  const list = $('queue');
  list.addEventListener('touchstart', (event) => {
    if (dragInfo || event.touches.length !== 1) return;
    const item = event.target.closest?.('.queue-item');
    if (!item) return;
    const touch = event.touches[0];
    beginSortCandidate(item, touch.clientX, touch.clientY, 'touch', touch.identifier);
  }, { passive: true });
  list.addEventListener('touchmove', (event) => {
    if (!dragInfo || dragInfo.type !== 'touch') return;
    const touch = [...event.touches].find((entry) => entry.identifier === dragInfo.id) || event.touches[0];
    if (!touch) return;
    handleSortMove(event, touch.clientX, touch.clientY);
  }, { passive: false });
  list.addEventListener('touchend', (event) => {
    if (dragInfo?.type !== 'touch') return;
    const ended = [...event.changedTouches].some((entry) => entry.identifier === dragInfo.id);
    if (!ended) return;
    const wasActive = dragInfo.active;
    finishSortDrag(false);
    if (wasActive && event.cancelable) event.preventDefault();
  }, { passive: false });
  list.addEventListener('touchcancel', (event) => {
    if (dragInfo?.type !== 'touch') return;
    const ended = [...event.changedTouches].some((entry) => entry.identifier === dragInfo.id);
    if (ended) finishSortDrag(true);
  });
  list.addEventListener('pointerdown', (event) => {
    if (dragInfo || event.pointerType === 'touch' || event.button !== 0) return;
    const item = event.target.closest?.('.queue-item');
    if (!item) return;
    beginSortCandidate(item, event.clientX, event.clientY, 'pointer', event.pointerId);
  });
  window.addEventListener('pointermove', (event) => {
    if (!dragInfo || dragInfo.type !== 'pointer' || event.pointerId !== dragInfo.id) return;
    handleSortMove(event, event.clientX, event.clientY);
  });
  window.addEventListener('pointerup', (event) => {
    if (dragInfo?.type === 'pointer' && event.pointerId === dragInfo.id) finishSortDrag(false);
  });
  window.addEventListener('pointercancel', (event) => {
    if (dragInfo?.type === 'pointer' && event.pointerId === dragInfo.id) finishSortDrag(true);
  });
  list.addEventListener('contextmenu', (event) => {
    if (event.target.closest?.('.queue-item')) event.preventDefault();
  });
}

/* ---------- 实时连接 ---------- */
function closeEvents() {
  eventsOpen = false;
  if (eventsSource) {
    eventsSource.close();
    eventsSource = null;
  }
}

function connectEvents() {
  closeEvents();
  if (!('EventSource' in window)) return;
  eventsSource = new EventSource('/api/events');
  eventsSource.onopen = () => {
    eventsOpen = true;
  };
  eventsSource.addEventListener('state', (event) => {
    try {
      applyState(JSON.parse(event.data));
    } catch {
      // 忽略无法解析的推送。
    }
  });
  eventsSource.addEventListener('queue', (event) => {
    try {
      applyQueue(JSON.parse(event.data));
    } catch {
      // 忽略无法解析的推送。
    }
  });
  eventsSource.onerror = () => {
    eventsOpen = false;
  };
}

function startTimers() {
  clearInterval(pollTimer);
  clearInterval(tickTimer);
  pollTimer = setInterval(() => {
    if (!eventsOpen) {
      refreshState();
      refreshQueue();
      if (!eventsSource || eventsSource.readyState === 2) connectEvents();
    }
  }, 1200);
  tickTimer = setInterval(() => {
    if (state.state === 'playing') renderProgress();
  }, 200);
}

function showRemote() {
  $('loginView').classList.add('hidden');
  $('remoteView').classList.remove('hidden');
  $('password').value = '';
  showMessage();
  collectionsLoaded = false;
  refreshState();
  refreshQueue();
  connectEvents();
  startTimers();
}

function showLogin() {
  closeDrawer();
  $('remoteView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
  closeEvents();
  clearInterval(pollTimer);
  clearInterval(tickTimer);
  cancelSortCandidate();
  $('loginError').textContent = '';
  setTimeout(() => $('password').focus(), 50);
}

async function loginWithPassword(password) {
  $('loginError').textContent = '';
  const button = $('loginForm').querySelector('button');
  button.disabled = true;
  try {
    await request('/api/login', { method: 'POST', body: JSON.stringify({ password }) });
    showRemote();
    return true;
  } catch (error) {
    $('loginError').textContent = error.message;
    return false;
  } finally {
    button.disabled = false;
  }
}

async function loginWithPairing(token) {
  $('loginError').textContent = '';
  try {
    await request('/api/pair', { method: 'POST', body: JSON.stringify({ token }) });
    showRemote();
    return true;
  } catch (error) {
    $('loginError').textContent = error.message;
    return false;
  }
}

/* ---------- 事件绑定 ---------- */
$('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  await loginWithPassword($('password').value);
});

$('logout').addEventListener('click', async () => {
  try { await request('/api/logout', { method: 'POST' }); } catch { /* 本地退出仍执行。 */ }
  showLogin();
});

$('playPause').addEventListener('click', () => action('toggle'));
$('previous').addEventListener('click', () => action('previous'));
$('next').addEventListener('click', () => action('next'));
$('mute').addEventListener('click', () => action('muted', !state.muted));
$('loopMode').addEventListener('click', () => {
  const next = LOOP_ORDER[(LOOP_ORDER.indexOf(state.loopMode) + 1) % LOOP_ORDER.length];
  void action('loopMode', next);
});

$('toggleVolume').addEventListener('click', () => {
  const panel = $('volumePanel');
  panel.classList.toggle('hidden');
  $('toggleVolume').classList.toggle('active', !panel.classList.contains('hidden'));
});

const toggleDrawer = (id) => {
  if (activeDrawer === id) closeDrawer();
  else openDrawer(id);
};
$('openPlaylists').addEventListener('click', () => toggleDrawer('playlistDrawer'));
$('openQueueBottom').addEventListener('click', () => toggleDrawer('queueDrawer'));
$('drawerBackdrop').addEventListener('click', closeDrawer);
document.querySelectorAll('[data-close-drawer]').forEach((button) => {
  button.addEventListener('click', closeDrawer);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && activeDrawer) closeDrawer();
});

function bindDrawerSwipe(drawer) {
  let startY = 0;
  let currentY = 0;
  let dragging = false;
  drawer.addEventListener('touchstart', (event) => {
    if (!drawer.classList.contains('open') || event.touches.length !== 1) return;
    if (!event.target.closest?.('.drawer-grip, .drawer-head')) return;
    startY = event.touches[0].clientY;
    currentY = startY;
    dragging = true;
  }, { passive: true });
  drawer.addEventListener('touchmove', (event) => {
    if (!dragging) return;
    currentY = event.touches[0].clientY;
    const delta = Math.max(0, currentY - startY);
    if (delta > 0 && event.cancelable) event.preventDefault();
    drawer.style.transition = 'none';
    drawer.style.transform = `translateY(${delta}px)`;
  }, { passive: false });
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    const delta = Math.max(0, currentY - startY);
    drawer.style.transform = '';
    drawer.style.transition = '';
    if (delta > 80) closeDrawer();
  };
  drawer.addEventListener('touchend', finish);
  drawer.addEventListener('touchcancel', finish);
}
DRAWERS.forEach((id) => bindDrawerSwipe($(id)));

$('refreshPlaylists').addEventListener('click', () => {
  showCollectionsView();
  collectionsLoaded = false;
  void loadCollections();
});

$('backToCollections').addEventListener('click', showCollectionsView);

$('playCollection').addEventListener('click', () => {
  if (!activeCollection) {
    showMessage('请先选择一个歌单');
    return;
  }
  void playCollection(activeCollection);
});

$('searchForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = $('searchQuery').value.trim();
  if (!query) {
    $('searchQuery').focus();
    return;
  }
  openDrawer('searchDrawer');
  const button = $('searchSubmit');
  button.disabled = true;
  $('searchStatus').textContent = '搜索中…';
  $('searchResults').replaceChildren();
  const loading = document.createElement('li');
  loading.className = 'empty';
  loading.textContent = '正在搜索…';
  $('searchResults').append(loading);
  try {
    const result = await action('searchSongs', query);
    if (!result) {
      renderTrackList($('searchResults'), [], '搜索失败');
      $('searchStatus').textContent = '搜索失败';
      return;
    }
    const items = Array.isArray(result.items) ? result.items : [];
    renderTrackList($('searchResults'), items, '没有找到歌曲');
    $('searchStatus').textContent = items.length ? `找到 ${items.length} 首` : '没有找到歌曲';
  } finally {
    button.disabled = false;
  }
});

$('seek').addEventListener('pointerdown', () => { seekDragging = true; });
$('seek').addEventListener('input', () => {
  // 键盘方向键调节时没有 pointerdown，也从这一下开始视为正在拖动。
  seekDragging = true;
  const percent = Number($('seek').value) / 10;
  $('position').textContent = formatTime(state.duration * percent / 100);
  setRangeFill($('seek'), percent);
});
const commitSeek = () => {
  if (!seekDragging) return;
  seekDragging = false;
  if (!(state.duration > 0)) {
    refreshState();
    return;
  }
  const position = state.duration * Number($('seek').value) / 1000;
  anchorPosition = position;
  anchorTime = performance.now();
  const entry = setPendingSeek(position);
  void action('seek', position).then((result) => {
    if (!result) {
      if (pendingSeek === entry) {
        clearPendingSeek();
        resetAnchor();
        renderState();
      }
      return;
    }
    if (pendingSeek === entry) void refreshState();
  });
};
$('seek').addEventListener('change', commitSeek);
$('seek').addEventListener('pointerup', commitSeek);
$('seek').addEventListener('pointercancel', () => { seekDragging = false; refreshState(); });

$('volume').addEventListener('pointerdown', () => { volumeDragging = true; });
$('volume').addEventListener('input', () => {
  // 键盘方向键调节时没有 pointerdown，也从这一下开始视为正在拖动。
  volumeDragging = true;
  const percent = Number($('volume').value);
  $('volumeValue').textContent = `${percent}%`;
  setRangeFill($('volume'), percent);
});
const commitVolume = () => {
  if (!volumeDragging) return;
  volumeDragging = false;
  const value = Number($('volume').value) / 100;
  const entry = setPendingVolume(value);
  renderState();
  void action('volume', value).then((result) => {
    if (!result) {
      if (pendingVolume === entry) {
        clearPendingVolume();
        renderState();
      }
      return;
    }
    if (pendingVolume === entry) void refreshState();
  });
};
$('volume').addEventListener('change', commitVolume);
$('volume').addEventListener('pointerup', commitVolume);
$('volume').addEventListener('pointercancel', () => { volumeDragging = false; refreshState(); });

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if ($('remoteView').classList.contains('hidden')) return;
  refreshState();
  refreshQueue();
  if (!eventsOpen && (!eventsSource || eventsSource.readyState === 2)) connectEvents();
});

bindSortGestures();
bindQueueScroll();

(async () => {
  const params = new URLSearchParams(location.hash.slice(1));
  const scannedCode = params.get('code');
  const pairingToken = params.get('pair');
  if (scannedCode || pairingToken) history.replaceState(null, '', location.pathname + location.search);
  try {
    const data = await request('/api/state');
    applyState(data.state);
    showRemote();
  } catch (error) {
    showLogin();
    if (pairingToken) {
      await loginWithPairing(pairingToken);
    } else if (scannedCode) {
      $('password').value = scannedCode;
      await loginWithPassword(scannedCode);
    }
  }
})();
