(() => {
  'use strict';
  const orca = window.orca;
  const $ = (id) => document.getElementById(id);
  const HOUR = 3600000;
  const QUIET_MS = 12 * HOUR;
  const POLL_MS = 10000;
  const RANK = { wait: 0, unread: 1, run: 2, idle: 3 };
  const LABEL = { wait: '等你回覆', unread: '完成，還沒看', run: '執行中', idle: '已看過' };
  const SORTS = [['need', '需要我的'], ['recent', '最近有動靜'], ['long', '跑最久'], ['name', '名稱']];

  let board = null;
  let sort = 'need';
  let showPaused = null; // 第一次讀到資料時沿用上次的選擇
  let hours = 12;
  let creating = ''; // 正在填「開新工作」的專案
  let form = null; // 重畫時沿用同一份表單，保留輸入
  let quietOpen = '';
  let refreshing = false;
  let again = false;
  let loadFailed = false;
  const drafts = new Map();

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v);
    }
    node.append(...children.filter((c) => c != null));
    return node;
  }
  const request = (name, input) => orca.plugin.request(name, input);
  const errorText = (e) => e?.message || '操作失敗。';
  function notice(message) { $('notice').textContent = message || ''; $('notice').hidden = !message; }

  function span(ms) {
    const min = Math.max(0, Math.floor(ms / 60000));
    return min < 1 ? '' : min < 60 ? `${min} 分鐘` : min < 1440 ? `${Math.floor(min / 60)} 小時` : `${Math.floor(min / 1440)} 天`;
  }
  function timeText(j, now) {
    if (!j.since) return '';
    const t = span(now - j.since);
    if (j.status === 'run') return t ? `已跑 ${t}` : '剛開始';
    if (j.status === 'wait') return t ? `等了 ${t}` : '剛剛';
    return t ? `${t}前` : '剛剛';
  }

  /** 時間的顏色：執行超過 30 分鐘提醒，剛完成的亮、放久的淡 */
  function timeTone(j, now) {
    const min = (now - j.since) / 60000;
    if (j.status === 'run') return min >= 30 ? 't-long' : 't-run';
    if (j.status === 'wait') return 't-wait';
    return min < 60 ? 't-fresh' : '';
  }
  /** 畫面每次更新都會重建元素，用時鐘對齊動畫進度才不會跳動 */
  function inStep(node, ms) { node.style.animationDelay = `-${Date.now() % ms}ms`; return node; }

  /** 已暫停且沒有事要處理的 Bot，剛停下來的先留在原位 */
  const isPaused = (j) => Boolean(j.paused) && j.status === 'idle' && !j.held;
  const top = (p) => Math.min(...p.jobs.map((j) => RANK[j.status]));
  // 剛停下來的專案先留在執行中的位置（held），執行中的依固定座位（seat）排，卡片才不會一直互換
  const place = (p) => (p.held && top(p) === RANK.idle ? RANK.run : top(p));
  const bySeat = (a, b) => (a.seat ?? 1e9) - (b.seat ?? 1e9) || (a.id < b.id ? -1 : 1);
  const recent = (p, now) => (p.held ? now : Math.max(...p.jobs.map((j) => (j.status === 'run' ? now : j.since))));
  const longest = (p, now) => Math.max(0, ...p.jobs.filter((j) => j.status === 'run').map((j) => now - j.since));
  const byRecent = (now) => (a, b) => recent(b, now) - recent(a, now) || bySeat(a, b);
  function sorter(now) {
    const r = byRecent(now);
    return {
      need: (a, b) => place(a) - place(b) || r(a, b),
      recent: r,
      long: (a, b) => longest(b, now) - longest(a, now) || r(a, b),
      name: (a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true })
    }[sort];
  }

  function bar(j, now) {
    const from = now - hours * HOUR;
    // 現在在最左邊，越往右越久以前
    const pct = (t) => `${(100 * (now - Math.max(t, from))) / (now - from)}%`;
    const node = el('span', { className: 'bar', 'aria-hidden': 'true' });
    for (const [s, e, kind] of j.segs) {
      const end = Math.min(e ?? now, now);
      if (end <= from) continue;
      const i = el('i', { className: `${kind === 'w' ? 'w' : ''} ${e === null && kind === 'r' ? 'live' : ''}`.trim() });
      if (i.classList.contains('live')) inStep(i, 2000);
      i.style.left = pct(end);
      i.style.width = `${(100 * (end - Math.max(s, from))) / (now - from)}%`;
      node.append(i);
    }
    if (j.status === 'unread' && j.since > from) {
      const m = el('i', { className: 'mark' });
      m.style.left = pct(j.since);
      node.append(m);
    }
    return node;
  }

  async function go(j, button) {
    button.classList.add('busy');
    try { const r = await request('job.focus', { id: j.id }); notice(r?.message); } catch (e) { notice(errorText(e)); } finally { button.classList.remove('busy'); }
  }

  function toggleCreate(id) {
    creating = creating === id ? '' : id;
    form = null;
    render(true);
    if (creating) $('draft')?.focus();
  }

  // Agent 用平台標誌區分；沒有標誌的平台顯示方框並保留名稱
  const ICONS = window.AGENT_ICONS;
  const iconOf = (id) => (Object.hasOwn(ICONS, id) ? ICONS[id] : null);
  function glyph(j) {
    const ns = 'http://www.w3.org/2000/svg';
    const icon = iconOf(j.agentId);
    const { box, d, color, line } = icon ?? { box: 16, line: true, d: 'M2.5 2.5h11v11h-11z' };
    const svg = document.createElementNS(ns, 'svg');
    const path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', `0 0 ${box} ${box}`);
    svg.setAttribute('class', `glyph${line ? '' : ' brand'}`);
    if (icon) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', j.agent); } else svg.setAttribute('aria-hidden', 'true');
    if (color) svg.style.setProperty('--brand', color);
    path.setAttribute('d', d);
    path.setAttribute('fill-rule', 'evenodd');
    svg.append(path);
    return svg;
  }

  /** 名稱縮寫：「3. 開發」取編號，中文取第一個字，其餘取前兩段的字首 */
  function initials(name) {
    const number = /^(\d{1,2})\./.exec(name);
    if (number) return number[1];
    const parts = name.split(/[\s_\-.]+/).filter(Boolean).map((w) => [...w][0]);
    return /^[\u3400-\u9fff]/.test(name) ? parts[0] : parts.slice(0, 2).join('').toUpperCase();
  }
  function badge(p) {
    const node = el('span', { className: 'badge', 'aria-hidden': 'true', textContent: initials(p.name) });
    node.style.background = p.color;
    return node;
  }

  function agentRow(j, now, showBranch) {
    const name = showBranch && j.branch ? j.branch : j.title;
    return el('button', { type: 'button', className: `agent line is-${j.status}`, 'data-key': `job:${j.id}`, title: `${j.agent}，切到這個工作`, onclick: (e) => go(j, e.currentTarget) },
      el('span', { className: 'who' }, el('b', {}, glyph(j), iconOf(j.agentId) ? name : `${j.agent}，${name}`),
        j.folder ? el('span', { className: 'tag', textContent: j.folder }) : null,
        // Bot 主聊天的標題就是 Bot 名稱，不重複顯示
        j.title === name ? null : el('small', { textContent: j.title })),
      el('span', { className: 'now' },
        el('small', {}, j.status === 'run' ? inStep(el('i', { className: 'spin', 'aria-hidden': 'true' }), 1000) : null,
          el('b', { className: isPaused(j) ? 's-paused' : `s-${j.status}`, textContent: isPaused(j) ? '已暫停' : LABEL[j.status] }), el('span', { className: `time ${timeTone(j, now)}`, textContent: timeText(j, now) })),
        el('span', { className: 'act', textContent: j.progress })),
      bar(j, now));
  }

  function projectRow(p, now) {
    const branches = new Set(p.jobs.map((j) => j.branch));
    const kind = ['wait', 'unread', 'run', 'idle'][top(p)];
    const isCreating = creating === p.id;
    if (isCreating) form ??= createForm(p);
    return el('section', { className: `project ${kind}` },
      el('div', { className: 'head' }, badge(p),
        el('div', {}, el('h2', { textContent: p.name }),
          // 只剩一個 Bot 時，工作區名稱就是下面那一列的名稱，不重複顯示
          branches.size === 1 && p.jobs.some((j) => j.title !== j.branch) ? el('p', { className: 'branch', textContent: p.jobs[0].branch }) : null),
        el('button', { type: 'button', className: 'new', textContent: '＋', title: '開新工作', 'data-key': `new:${p.id}`, 'aria-label': `在 ${p.name} 開新工作`, 'aria-expanded': String(isCreating), onclick: () => toggleCreate(p.id) })),
      el('div', {}, isCreating ? form : null, ...p.jobs.map((j) => agentRow(j, now, branches.size > 1))));
  }

  function choice(list, current, pick) {
    return list.map(([k, label]) => el('button', { type: 'button', 'data-key': `pick:${k}`, 'aria-pressed': String(k === current), textContent: label, onclick: () => { pick(k); render(true); } }));
  }

  function render(force) {
    if (!board) return;
    // 正在輸入時不重畫，避免打斷中文輸入法；離開輸入框後會補上
    if (!force && document.activeElement?.id === 'draft') return;
    const now = Date.now();
    const focused = document.activeElement?.dataset?.key;

    const paused = board.projects.flatMap((p) => p.jobs).filter(isPaused).length;
    const projects = showPaused ? board.projects
      : board.projects.map((p) => ({ ...p, jobs: p.jobs.filter((j) => !isPaused(j)) })).filter((p) => p.jobs.length);
    const all = projects.flatMap((p) => p.jobs);
    const isQuiet = (p) => top(p) === RANK.idle && now - recent(p, now) > QUIET_MS;
    const active = projects.filter((p) => !isQuiet(p)).sort(sorter(now));
    const quiet = projects.filter(isQuiet).sort(sort === 'name' ? sorter(now) : byRecent(now));
    const count = (s) => projects.filter((p) => p.jobs.some((j) => j.status === s)).length;
    const running = all.filter((j) => j.status === 'run').length;

    $('headline').textContent = count('wait') ? `${count('wait')} 個專案在等你`
      : count('unread') ? `${count('unread')} 個專案有新結果` : running ? '都在順利進行' : '目前沒有需要你的事';
    $('summary').textContent = !all.length ? '在 Orca 開啟 Agent 後會出現在這裡。' : [
      running ? `${running} 個 Agent 正在執行` : '沒有 Agent 在執行',
      count('wait') && count('unread') ? `${count('unread')} 個專案有完成的結果還沒看` : '',
      quiet.length ? `${quiet.length} 個專案沒有動靜` : ''].filter(Boolean).join('，');
    $('paused').hidden = !paused;
    $('paused-label').textContent = `顯示已暫停的 Bot（${paused}）`;
    $('show-paused').checked = showPaused;
    $('sorts').replaceChildren(...choice(SORTS, sort, (k) => { sort = k; }));
    $('ranges').replaceChildren(...choice([[4, '4 小時'], [12, '12 小時'], [24, '24 小時']], hours, (k) => { hours = k; }));
    $('ticks').replaceChildren(...[0, 0.25, 0.5, 0.75, 1].map((f) => {
      const t = el('span', { textContent: f ? `${hours * f} 小時前` : '現在' });
      t.style.left = `${100 * f}%`;
      return t;
    }));
    $('axis').hidden = !active.length;
    $('active').replaceChildren(...active.map((p) => projectRow(p, now)));

    $('quiet').hidden = !quiet.length;
    $('quiet-list').replaceChildren(...quiet.map((p) => el('button', {
      type: 'button', 'data-key': `quiet:${p.id}`, title: p.jobs.length === 1 ? '切到這個工作' : `${p.jobs.length} 個工作`,
      ...(p.jobs.length > 1 ? { 'aria-expanded': String(quietOpen === p.id) } : {}),
      onclick: (e) => {
        if (p.jobs.length === 1) { go(p.jobs[0], e.currentTarget); return; }
        quietOpen = quietOpen === p.id ? '' : p.id; render(true); if (quietOpen) $('quiet-open').scrollIntoView({ block: 'nearest' });
      }
    }, badge(p), el('span', { className: 'name', textContent: p.name, title: p.name }), el('span', { className: 'tag', textContent: `${p.jobs.length} 個未處理`, title: '還沒關閉的工作' }), el('span', { className: 'when', textContent: `${span(now - recent(p, now))}前` }))));
    const shown = quiet.find((p) => p.id === quietOpen);
    $('quiet-open').replaceChildren(...(shown ? [projectRow(shown, now)] : []));

    if (focused) [...document.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focused)?.focus({ preventScroll: true });
  }

  async function run(button, task, done) {
    button.disabled = true;
    try { await task(); notice(done || ''); } catch (e) { notice(errorText(e)); return false; } finally { button.disabled = false; }
    refresh(true);
    return true;
  }

  const draftBox = (key, placeholder) => el('textarea', {
    id: 'draft', rows: 3, placeholder, value: drafts.get(key) || '',
    oninput: (e) => drafts.set(key, e.target.value), onblur: () => setTimeout(render, 150)
  });
  function createForm(p) {
    const box = draftBox(`new:${p.id}`, '可以留空，開啟後再輸入');
    const agent = el('select', { id: 'agent' }, ...board.installed.map((a) => el('option', { value: a.id, textContent: a.name })));
    const tree = el('select', { id: 'tree' }, ...p.worktrees.map((w) => el('option', { value: w.id, textContent: w.branch || p.name })));
    const start = el('button', { type: 'submit', className: 'go', textContent: '開始工作' });
    return el('div', { className: 'create' }, el('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        if (await run(start, () => request('job.create', { projectId: p.id, agent: agent.value, worktreeId: tree.value, text: box.value }), '已開新工作。')) {
          drafts.delete(`new:${p.id}`); creating = ''; form = null; render(true);
        }
      }
    }, el('label', { htmlFor: 'agent', textContent: 'Agent' }), agent, el('label', { htmlFor: 'tree', textContent: '分支' }), tree,
    el('label', { htmlFor: 'draft', textContent: '要交代的內容' }), box, start));
  }

  async function refresh(force) {
    if (refreshing) { again = again || force === true; return; }
    refreshing = true;
    try {
      board = await request('board.get', { force: force === true });
      showPaused ??= board.showPaused === true;
      if (loadFailed || $('notice').dataset.first) { loadFailed = false; delete $('notice').dataset.first; notice(''); }
      render();
    } catch (e) {
      loadFailed = true;
      notice(`讀取工作失敗：${errorText(e)}`);
    } finally {
      refreshing = false;
      if (again) { again = false; refresh(true); }
    }
  }

  $('show-paused').addEventListener('change', (e) => {
    showPaused = e.target.checked;
    render(true);
    request('paused.show', { on: showPaused }).catch((err) => notice(errorText(err)));
  });
  orca.plugin.on?.('board.changed', () => { if (!document.hidden) refresh(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
  $('notice').dataset.first = '1';
  notice('正在讀取工作…');
  refresh();
})();
