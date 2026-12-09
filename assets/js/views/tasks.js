/**
 * 任務看板（第 1 期）
 * 規格：docs/任務管理_第1期設計.md；資料規則：docs/資料規則.md
 * 資料存在 tasks store，跟 projects、entries 同一個 json。
 */

// ---- 規則層：純函式，不碰畫面。改這裡前先讀 docs/資料規則.md ----
const TaskRules = {
    COLUMNS: [
        { key: 'someday', name: '有時間再做', def: '還沒決定要不要做的想法', collapsible: true },
        { key: 'later', name: '待排程', def: '決定要做，預計下個月以後開始，或還沒決定哪個月' },
        { key: 'month', name: '本月', def: '決定要做，預計本月開始，但不在本週' },
        { key: 'week', name: '本週', def: '決定要做，預計本週（週一到週日）開始，還沒動手' },
        { key: 'doing', name: '進行中', def: '已經動手，下一步在我，這週會繼續' },
        { key: 'waiting', name: '等待對方', def: '還沒結束，但下一步在別人手上' },
        { key: 'done', name: '完成', def: '不需要任何人再動作（只顯示最近 14 天）', collapsible: true }
    ],
    AREAS: {
        work: { name: '接案', color: 'var(--area-work)' },
        personal: { name: '個人', color: 'var(--area-personal)' },
        home: { name: '家裡', color: 'var(--area-home)' }
    },
    SOURCES: { manual: '手動新增', trello: 'Trello 搬家', claude: 'Claude 建議', antigravity: 'Antigravity 建議' },
    DONE_DAYS: 14,

    // 本機日期 YYYY-MM-DD
    isoDate: (d = new Date()) => {
        const x = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
        return x.toISOString().slice(0, 10);
    },
    today: () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; },
    thisMonday: () => {
        const d = TaskRules.today();
        d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
        return d;
    },
    daysUntil: (dateStr) => Math.round((new Date(dateStr + 'T00:00:00') - TaskRules.today()) / 86400000),
    columnName: (key) => (TaskRules.COLUMNS.find(c => c.key === key) || {}).name || key,

    // 領域預設：商業委託 → 接案；其他類別 → 個人；沒專案 → null（手動選）
    areaFromProject: (p) => p ? (p.category === 'commercial' ? 'work' : 'personal') : null,

    // 「上週」標記：在本週欄，且最近一次換欄早於本週一 00:00
    isStale: (t) => t.column === 'week' && !!t.columnChangedAt && new Date(t.columnChangedAt) < TaskRules.thisMonday(),
    isRecentDone: (t) => t.column !== 'done' || !t.doneAt || TaskRules.daysUntil(t.doneAt) >= -TaskRules.DONE_DAYS,

    // 換欄：更新 column、columnChangedAt；進完成記完成日，離開完成清掉
    applyMove: (t, col) => {
        t.column = col;
        t.columnChangedAt = new Date().toISOString();
        t.doneAt = col === 'done' ? TaskRules.isoDate() : '';
    },

    newTask: (fields) => ({
        title: '', area: 'personal', projectId: null, stage: '', column: 'later', order: 0,
        columnChangedAt: new Date().toISOString(), startDate: '', dueDate: '', note: '',
        source: 'manual', sourceRef: '', createdAt: new Date().toISOString(), doneAt: '',
        ...fields
    })
};

app.views['tasks'] = {
    tasks: [],
    projects: [],
    collapsed: { someday: true, done: true },
    showOlderDone: false,
    filterArea: 'all',
    filterProject: '',
    draft: null,        // 面板正在看的任務（新增時是尚未存檔的物件）
    isNew: false,
    dragId: null,
    bound: false,

    init: async () => {
        const v = app.views['tasks'];
        if (!v.bound) { v.bindEvents(); v.bound = true; }
        await v.reload();
    },

    reload: async () => {
        const v = app.views['tasks'];
        const [tasks, projects] = await Promise.all([db.getAll('tasks'), db.getAll('projects')]);
        v.tasks = tasks;
        v.projects = projects;
        // 篩選中的專案被刪掉時回到全部
        v.fillProjectFilter();
        v.render();
        // 面板開著（編輯既有卡）時，用最新資料重畫；卡片已被別的分頁刪除就關掉
        if (v.draft && !v.isNew) {
            const fresh = v.tasks.find(t => t.id === v.draft.id);
            if (fresh) { v.draft = fresh; v.fillPanel(); } else { v.closePanel(); }
        }
    },

    proj: (id) => app.views['tasks'].projects.find(p => Number(p.id) === Number(id)),
    el: (sel) => document.querySelector(`#tasks-view ${sel}`),

    toast: (msg, ms = 1800) => {
        const el = document.getElementById('tasks-toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(app.views['tasks']._toastT);
        app.views['tasks']._toastT = setTimeout(() => el.classList.remove('show'), ms);
    },

    visible: (t) => {
        const v = app.views['tasks'];
        return (v.filterArea === 'all' || t.area === v.filterArea) &&
            (!v.filterProject || String(t.projectId) === v.filterProject);
    },

    // 專案篩選只列目前領域底下、且有卡片或進行中的專案；原選專案不在清單就回到「全部專案」
    fillProjectFilter: () => {
        const v = app.views['tasks'];
        const sel = document.getElementById('task-filter-project');
        if (!sel) return;
        const used = new Set(v.tasks.map(t => String(t.projectId)));
        const list = v.projects
            .filter(p => p.status !== 'closed' || used.has(String(p.id)))
            .filter(p => v.filterArea === 'all' || TaskRules.areaFromProject(p) === v.filterArea)
            .sort((a, b) => (a.shortName || a.name).localeCompare(b.shortName || b.name, 'zh-Hant'));
        if (!list.some(p => String(p.id) === v.filterProject)) v.filterProject = '';
        sel.innerHTML = '<option value="">全部專案</option>' +
            list.map(p => `<option value="${p.id}">${Utils.escapeHtml(p.shortName || p.name)}</option>`).join('');
        sel.value = v.filterProject;
    },

    cardHTML: (t) => {
        const v = app.views['tasks'];
        const p = v.proj(t.projectId);
        const area = TaskRules.AREAS[t.area] || TaskRules.AREAS.personal;
        let due = '';
        if (t.dueDate && t.column !== 'done') {
            const n = TaskRules.daysUntil(t.dueDate);
            const cls = n < 0 ? 'overdue' : n <= 3 ? 'soon' : '';
            const label = n < 0 ? `逾期 ${-n} 天` : n === 0 ? '今天' : '';
            const d = new Date(t.dueDate + 'T00:00:00');
            const txt = `${d.getMonth() + 1}/${d.getDate()}（${'日一二三四五六'[d.getDay()]}）`;
            due = `<span class="t-due ${cls}">${Icons.render('calendar', { size: 13 })} ${txt}${label ? ' · ' + label : ''}</span>`;
        }
        const icons = (t.note ? `<span title="有備註">${Icons.render('file-text', { size: 13 })}</span>` : '') +
            (['claude', 'antigravity'].includes(t.source) ? `<span title="AI 建議的任務">${Icons.render('sparkles', { size: 13 })}</span>` : '');
        const selected = v.draft && !v.isNew && v.draft.id === t.id;
        return `<div class="tcard ${t.column === 'done' ? 'done' : ''} ${selected ? 'selected' : ''}" draggable="true" data-id="${t.id}">
            ${TaskRules.isStale(t) ? '<span class="badge-stale" title="上週就排進本週，還沒動">上週</span>' : ''}
            <div class="t-title">${Utils.escapeHtml(t.title)}</div>
            <div class="t-meta" data-area="${t.area in TaskRules.AREAS ? t.area : 'personal'}"><span class="area-dot" style="background:${area.color}"></span>${p ? Utils.escapeHtml(p.shortName || p.name) : area.name}</div>
            ${due || icons ? `<div class="t-foot"><span>${due}</span><span class="t-icons">${icons}</span></div>` : ''}
        </div>`;
    },

    // 問候列：日期與摘要膠囊，跟著目前的篩選計算
    renderHero: () => {
        const v = app.views['tasks'];
        const dateEl = document.getElementById('tasks-hero-date');
        const chipsEl = document.getElementById('tasks-hero-chips');
        if (!dateEl || !chipsEl) return;
        const d = TaskRules.today();
        dateEl.textContent = `${TaskRules.isoDate(d).replace(/-/g, '.')}  ${['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][d.getDay()]}`;
        const open = v.tasks.filter(t => t.column !== 'done' && v.visible(t));
        const due = (t) => t.dueDate ? TaskRules.daysUntil(t.dueDate) : null;
        const overdue = open.filter(t => due(t) !== null && due(t) < 0).length;
        const soon = open.filter(t => due(t) !== null && due(t) >= 0 && due(t) <= 3).length;
        const active = open.filter(t => t.column === 'week' || t.column === 'doing').length;
        chipsEl.innerHTML =
            `<span class="hero-chip"><span class="area-dot dot-pink"></span>逾期 ${overdue} 張</span>` +
            `<span class="hero-chip"><span class="area-dot dot-yellow"></span>3 天內到期 ${soon} 張</span>` +
            `<span class="hero-chip"><span class="area-dot dot-blue"></span>本週與進行中 ${active} 張</span>`;
    },

    render: () => {
        const v = app.views['tasks'];
        const board = document.getElementById('task-board');
        if (!board) return;
        v.renderHero();
        board.innerHTML = TaskRules.COLUMNS.map(c => {
            const all = v.tasks.filter(t => t.column === c.key && v.visible(t)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            const shown = (c.key === 'done' && !v.showOlderDone) ? all.filter(TaskRules.isRecentDone) : all;
            const older = all.length - all.filter(TaskRules.isRecentDone).length;
            if (c.collapsible && v.collapsed[c.key]) {
                return `<section class="col collapsed" data-col="${c.key}" title="${c.def}（點一下展開）"><div class="col-head"><span>${c.name}</span><span class="count">${shown.length}</span></div></section>`;
            }
            let olderLink = '';
            if (c.key === 'done' && older) {
                olderLink = v.showOlderDone
                    ? `<a href="#" class="older-link" data-older="hide">只看最近 ${TaskRules.DONE_DAYS} 天</a>`
                    : `<a href="#" class="older-link" data-older="show">另有 ${older} 張較早完成 →</a>`;
            }
            return `<section class="col" data-col="${c.key}">
                <div class="col-head" title="${c.def}"><span>${c.name} <span class="count">${shown.length}</span></span>${c.collapsible ? `<button type="button" class="toggle" data-collapse="${c.key}" title="收合">‹</button>` : ''}</div>
                <div class="col-body" data-col="${c.key}">${shown.map(v.cardHTML).join('') || '<div class="empty">沒有卡片</div>'}</div>
                <div class="col-foot">
                    ${olderLink}
                    ${c.key !== 'done' ? `<button type="button" class="add-btn" data-add="${c.key}">${Icons.render('plus', { size: 14 })} 新增</button>` : ''}
                </div>
            </section>`;
        }).join('');
    },

    nextOrder: (col) => Math.max(-1, ...app.views['tasks'].tasks.filter(t => t.column === col).map(t => t.order ?? 0)) + 1,

    // ---- 寫入：每個操作都直接存檔 ----
    save: async (t) => {
        const saved = await db.put('tasks', t);
        return saved;
    },

    moveCard: async (id, col, beforeId) => {
        const v = app.views['tasks'];
        const t = v.tasks.find(x => x.id === id);
        if (!t) return;
        const siblings = v.tasks.filter(x => x.column === col && x.id !== id).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const idx = beforeId != null ? siblings.findIndex(x => x.id === beforeId) : -1;
        siblings.splice(idx < 0 ? siblings.length : idx, 0, t);
        const changedCol = t.column !== col;
        if (changedCol) TaskRules.applyMove(t, col);
        const dirty = [];
        siblings.forEach((x, i) => { if (x.order !== i || x === t) { x.order = i; dirty.push(x); } });
        v.render();
        try {
            for (const x of dirty) await v.save(x);
            if (changedCol) v.toast(`已移到「${TaskRules.columnName(col)}」`, 3000);
        } catch (e) {
            v.toast('存檔失敗，請重新整理');
        }
        if (v.draft && v.draft.id === id) v.fillPanel();
    },

    quickAdd: (btn) => {
        const v = app.views['tasks'];
        const foot = btn.parentElement;
        const col = btn.dataset.add;
        btn.outerHTML = `<input class="quick-add" placeholder="輸入標題，Enter 新增，Esc 取消">`;
        const input = foot.querySelector('.quick-add');
        input.focus();
        let busy = false;
        input.addEventListener('keydown', async (ev) => {
            if (ev.key === 'Escape') { ev.stopPropagation(); v.render(); }
            if (ev.key === 'Enter' && input.value.trim() && !busy) {
                busy = true;
                const t = TaskRules.newTask({
                    title: input.value.trim(),
                    area: v.filterArea === 'all' ? 'personal' : v.filterArea,
                    column: col,
                    order: v.nextOrder(col)
                });
                try {
                    const saved = await db.add('tasks', t);
                    v.tasks.push(saved);
                    v.render();
                    v.toast('已新增，點卡片補細節');
                } catch (e) { v.toast('新增失敗'); busy = false; }
            }
        });
        input.addEventListener('blur', () => setTimeout(() => { if (!busy) v.render(); }, 150));
    },

    // ---- 側邊面板 ----
    openPanel: (id) => {
        const v = app.views['tasks'];
        v.isNew = id == null;
        v.draft = v.isNew ? TaskRules.newTask({}) : v.tasks.find(t => t.id === id);
        if (!v.draft) return;
        v.render();
        v.fillPanel();
        document.getElementById('task-panel').classList.add('open');
        document.getElementById('task-panel-backdrop').classList.add('open');
        if (v.isNew) setTimeout(() => document.getElementById('tf-title').focus(), 250);
    },

    closePanel: () => {
        const v = app.views['tasks'];
        document.getElementById('task-panel').classList.remove('open');
        document.getElementById('task-panel-backdrop').classList.remove('open');
        v.draft = null;
        v.isNew = false;
        v.render();
    },

    // 專案下拉沿用計時頁：只列未結案專案，加上這張卡目前掛的；已結案的標「[已結案/封存]」
    projectOptions: (currentId) => {
        const v = app.views['tasks'];
        const list = v.projects.filter(p => p.status !== 'closed' || Number(p.id) === Number(currentId));
        const groups = [...new Set(list.map(p => p.client || '未指定客戶'))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
        return '<option value="">（不掛專案）</option>' + groups.map(g =>
            `<optgroup label="${Utils.escapeHtml(g)}">${list.filter(p => (p.client || '未指定客戶') === g).map(p =>
                `<option value="${p.id}">${p.status === 'closed' ? '[已結案/封存] ' : ''}${Utils.escapeHtml(p.name)}</option>`).join('')}</optgroup>`
        ).join('');
    },

    fillPanel: () => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const $ = (id) => document.getElementById(id);
        $('tf-project').innerHTML = v.projectOptions(t.projectId);
        $('task-panel-mode').textContent = v.isNew ? '新增任務' : TaskRules.columnName(t.column);
        // 正在打字的欄位不覆蓋
        const setVal = (id, val) => { if (document.activeElement !== $(id)) $(id).value = val; };
        setVal('tf-title', t.title || '');
        $('tf-column').value = t.column;
        setVal('tf-start', t.startDate || '');
        setVal('tf-due', t.dueDate || '');
        $('tf-project').value = t.projectId != null ? String(t.projectId) : '';
        setVal('tf-note', t.note || '');
        document.querySelectorAll('#tf-area button').forEach(b => b.classList.toggle('on', b.dataset.v === t.area));
        const p = v.proj(t.projectId);
        $('tf-area-hint').textContent = p ? `依專案類別自動帶入「${TaskRules.AREAS[TaskRules.areaFromProject(p)].name}」，可手動改` : '沒掛專案，請自己選';
        $('task-info-section').style.display = v.isNew ? 'none' : '';
        const created = t.createdAt ? TaskRules.isoDate(new Date(t.createdAt)) : '';
        const ref = t.sourceRef && /^https?:\/\//.test(t.sourceRef)
            ? `<span>原卡片</span><a href="${Utils.escapeHtml(t.sourceRef)}" target="_blank" rel="noopener">開啟${t.source === 'trello' ? ' Trello ' : ''}原卡片</a>`
            : (t.sourceRef ? `<span>來源參照</span><span>${Utils.escapeHtml(t.sourceRef)}</span>` : '');
        $('tf-info').innerHTML = `<span>來源</span><span>${TaskRules.SOURCES[t.source] || t.source || ''}</span>${ref}` +
            `<span>建立</span><span>${created}</span>` + (t.doneAt ? `<span>完成</span><span>${t.doneAt}</span>` : '');
        $('task-panel-foot').innerHTML = v.isNew
            ? `<button type="button" class="btn btn-primary" id="tact-save">儲存</button><button type="button" class="btn btn-secondary" id="tact-cancel">取消</button>`
            : `${t.column !== 'done' ? `<button type="button" class="btn btn-primary" id="tact-done">${Icons.render('check', { size: 15 })} 標記完成</button>` : ''}
               ${TaskRules.isStale(t) ? `<button type="button" class="btn btn-secondary" id="tact-keep">留在本週</button>` : ''}
               <button type="button" class="btn-danger-text" id="tact-del">${Icons.render('trash', { size: 14 })} 刪除</button>`;
    },

    // 面板改欄位：既有卡直接存檔；新增中的卡只改草稿
    commit: async (field, value) => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        if (field === 'column') {
            if (v.isNew) { t.column = value; return; }
            if (value === t.column) return;
            TaskRules.applyMove(t, value);
            t.order = v.nextOrder(value);
            v.toast(`已移到「${TaskRules.columnName(value)}」`);
        } else {
            t[field] = value;
        }
        if (v.isNew) { v.fillPanel(); return; }
        v.render();
        v.fillPanel();
        try { await v.save(t); } catch (e) { v.toast('存檔失敗，請重新整理'); }
    },

    bindEvents: () => {
        const v = app.views['tasks'];
        const view = document.getElementById('tasks-view');
        const $ = (id) => document.getElementById(id);
        $('tf-column').innerHTML = TaskRules.COLUMNS.map(c => `<option value="${c.key}">${c.name}</option>`).join('');

        view.addEventListener('click', (e) => {
            const older = e.target.closest('[data-older]');
            if (older) { e.preventDefault(); v.showOlderDone = older.dataset.older === 'show'; v.render(); return; }
            const coll = e.target.closest('.col.collapsed');
            if (coll) { v.collapsed[coll.dataset.col] = false; v.render(); return; }
            const tg = e.target.closest('[data-collapse]');
            if (tg) { v.collapsed[tg.dataset.collapse] = true; v.render(); return; }
            const add = e.target.closest('[data-add]');
            if (add) { v.quickAdd(add); return; }
            const card = e.target.closest('.tcard');
            if (card) { v.openPanel(Number(card.dataset.id)); return; }
            const chip = e.target.closest('[data-area-filter]');
            if (chip) {
                v.filterArea = chip.dataset.areaFilter;
                view.querySelectorAll('[data-area-filter]').forEach(c => c.classList.toggle('active', c === chip));
                v.fillProjectFilter();
                v.render();
            }
        });
        $('task-filter-project').addEventListener('change', (e) => { v.filterProject = e.target.value; v.render(); });
        $('btn-new-task').addEventListener('click', () => v.openPanel(null));

        // 拖曳
        view.addEventListener('dragstart', (e) => {
            const c = e.target.closest('.tcard');
            if (!c) return;
            v.dragId = Number(c.dataset.id);
            c.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', c.dataset.id);
            // 收合的欄在拖曳時展開成放置區；延到下一輪再改版面，避免瀏覽器取消拖曳
            setTimeout(() => { if (v.dragId != null) $('task-board').classList.add('drag-active'); }, 0);
        });
        const endDrag = () => {
            $('task-board').classList.remove('drag-active');
            view.querySelectorAll('.drag-over').forEach(x => x.classList.remove('drag-over'));
            v.dragId = null;
        };
        view.addEventListener('dragend', (e) => {
            const c = e.target.closest('.tcard');
            if (c) c.classList.remove('dragging');
            endDrag();
        });
        view.addEventListener('dragover', (e) => {
            const body = e.target.closest('.col-body') || e.target.closest('.col.collapsed');
            if (!body || v.dragId == null) return;
            e.preventDefault();
            view.querySelectorAll('.drag-over').forEach(x => x !== body && x.classList.remove('drag-over'));
            body.classList.add('drag-over');
        });
        view.addEventListener('drop', (e) => {
            const body = e.target.closest('.col-body') || e.target.closest('.col.collapsed');
            if (!body || v.dragId == null) return;
            e.preventDefault();
            const id = v.dragId;
            // 先用拖曳中的版面算插入位置，再收回放置區（收回會改變欄寬與卡片高度）
            const after = [...body.querySelectorAll('.tcard:not(.dragging)')]
                .find(el => e.clientY < el.getBoundingClientRect().top + el.offsetHeight / 2);
            endDrag();
            v.moveCard(id, body.dataset.col, after ? Number(after.dataset.id) : null);
        });

        // 面板
        $('task-panel-close').addEventListener('click', v.closePanel);
        $('task-panel-backdrop').addEventListener('click', v.closePanel);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && $('task-panel').classList.contains('open') && !e.target.classList?.contains('quick-add')) v.closePanel();
        });
        $('tf-title').addEventListener('change', (e) => {
            const val = e.target.value.trim();
            if (!val && !v.isNew) { e.target.value = v.draft.title; v.toast('標題不能空白，已還原'); return; }
            v.commit('title', val);
        });
        $('tf-column').addEventListener('change', (e) => v.commit('column', e.target.value));
        $('tf-start').addEventListener('change', (e) => v.commit('startDate', e.target.value));
        $('tf-due').addEventListener('change', (e) => v.commit('dueDate', e.target.value));
        $('tf-note').addEventListener('change', (e) => v.commit('note', e.target.value));
        $('tf-project').addEventListener('change', async (e) => {
            const p = v.proj(e.target.value);
            v.draft.projectId = p ? Number(p.id) : null;
            if (p) v.draft.area = TaskRules.areaFromProject(p);
            await v.commit('projectId', v.draft.projectId);
        });
        $('tf-area').addEventListener('click', (e) => {
            const b = e.target.closest('button');
            if (b) v.commit('area', b.dataset.v);
        });
        $('task-panel-foot').addEventListener('click', async (e) => {
            const id = e.target.closest('button')?.id;
            const t = v.draft;
            if (!t) return;
            if (id === 'tact-save') {
                t.title = $('tf-title').value.trim();
                if (!t.title) { v.toast('標題必填'); $('tf-title').focus(); return; }
                t.note = $('tf-note').value;
                t.startDate = $('tf-start').value;
                t.dueDate = $('tf-due').value;
                t.order = v.nextOrder(t.column);
                t.createdAt = new Date().toISOString();
                t.columnChangedAt = t.createdAt;
                try {
                    const saved = await db.add('tasks', t);
                    v.tasks.push(saved);
                    v.toast('已新增');
                    v.closePanel();
                } catch (err) { v.toast('新增失敗'); }
            }
            if (id === 'tact-cancel') v.closePanel();
            if (id === 'tact-done') {
                await v.commit('column', 'done');
                v.collapsed.done = false;
                v.closePanel();
            }
            if (id === 'tact-keep') {
                t.columnChangedAt = new Date().toISOString();
                v.render(); v.fillPanel();
                try { await v.save(t); v.toast('已清除「上週」標記'); } catch (err) { v.toast('存檔失敗'); }
            }
            if (id === 'tact-del') {
                if (!confirm(`確定刪除「${t.title}」？刪除後無法復原。`)) return;
                try {
                    await db.delete('tasks', t.id);
                    v.tasks = v.tasks.filter(x => x.id !== t.id);
                    v.toast('已刪除');
                    v.closePanel();
                } catch (err) { v.toast('刪除失敗'); }
            }
        });

        // 跨分頁同步：其他分頁改了任務或專案就重讀。
        // 掛在 db.channel（送訊息的同一個物件）上，自己這個分頁送出的訊息不會收到，避免存檔途中重讀
        db.channel.addEventListener('message', (event) => {
            const store = event.data && event.data.store;
            if (store !== 'tasks' && store !== 'projects') return;
            if (document.getElementById('tasks-view').classList.contains('active')) v.reload();
        });
    }
};
