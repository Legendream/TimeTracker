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
        { key: 'done', name: '完成', def: '不需要任何人再動作（只顯示最近 7 天，超過自動歸入封存庫）', collapsible: true }
    ],
    AREAS: {
        work: { name: '接案', color: 'var(--area-work)' },
        personal: { name: '個人', color: 'var(--area-personal)' },
        home: { name: '家裡', color: 'var(--area-home)' }
    },
    SOURCES: { manual: '手動新增', trello: 'Trello 搬家', claude: 'Claude 建議', antigravity: 'Antigravity 建議' },
    DONE_DAYS: 7,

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
    isArchived: (t) => t.column === 'done' && !!t.doneAt && TaskRules.daysUntil(t.doneAt) < -TaskRules.DONE_DAYS,

    // 換欄：更新 column、columnChangedAt；進完成記完成日，離開完成清掉
    applyMove: (t, col) => {
        t.column = col;
        t.columnChangedAt = new Date().toISOString();
        t.doneAt = col === 'done' ? TaskRules.isoDate() : '';
    },

    // 欄內排序：截止日近到遠，沒截止日放最後；「完成」欄改依完成日新到舊。
    // 同日或都沒日期時照 order（原本的先後），再照 id，排序結果固定
    sortCards: (list, col) => {
        const byOrder = (a, b) => ((a.order ?? 0) - (b.order ?? 0)) || ((a.id ?? 0) - (b.id ?? 0));
        if (col === 'done') {
            return [...list].sort((a, b) => (b.doneAt || '').localeCompare(a.doneAt || '') || byOrder(a, b));
        }
        return [...list].sort((a, b) => {
            if (!!a.dueDate !== !!b.dueDate) return a.dueDate ? -1 : 1;
            return (a.dueDate || '').localeCompare(b.dueDate || '') || byOrder(a, b);
        });
    },

    checklistOf: (t) => Array.isArray(t?.checklist) ? t.checklist : [],
    checklistProgress: (t) => {
        const list = TaskRules.checklistOf(t);
        return { done: list.filter(x => x.done).length, total: list.length };
    },

    newTask: (fields) => ({
        title: '', area: 'work', projectId: null, stage: '', column: 'later', order: 0,
        columnChangedAt: new Date().toISOString(), startDate: '', dueDate: '', note: '',
        source: 'manual', sourceRef: '', createdAt: new Date().toISOString(), doneAt: '', links: [], checklist: [],
        ...fields
    })
};

app.views['tasks'] = {
    tasks: [],
    projects: [],
    collapsed: { someday: true, done: true },
    viewMode: 'board',  // 'board' | 'archive'
    archiveQuery: '',
    filterArea: 'all',
    filterProject: '',
    draft: null,        // 面板正在看的任務（新增時是尚未存檔的物件）
    isNew: false,
    copyFrom: null,     // 複製模式：原卡標題，只用來顯示
    dragId: null,
    clDragIdx: null,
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

    // 新卡的領域：看板篩選成某個領域時跟著篩選，否則預設接案
    defaultArea: () => { const a = app.views['tasks'].filterArea; return a === 'all' ? 'work' : a; },

    // 注音、拼音選字時按的 Enter 不算數
    isImeEnter: (ev) => ev.isComposing || ev.keyCode === 229,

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
        const cl = TaskRules.checklistProgress(t);
        const clBadge = cl.total
            ? `<span class="t-cl-badge ${cl.done === cl.total ? 'all-done' : ''}" title="待辦清單 ${cl.done}/${cl.total}">${Icons.render('check-square', { size: 12 })} ${cl.done}/${cl.total}</span>`
            : '';
        const nLinks = v.linksOf(t).filter(id => v.tasks.some(x => x.id === id)).length;
        const icons = clBadge +
            (t.note ? `<span title="有備註">${Icons.render('file-text', { size: 13 })}</span>` : '') +
            (nLinks ? `<span title="${nLinks} 張相關卡片">${Icons.render('link', { size: 13 })}${nLinks}</span>` : '') +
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

    renderArchiveList: () => {
        const v = app.views['tasks'];
        const listEl = document.getElementById('task-archive-list');
        const countHint = document.getElementById('task-archive-hint');
        if (!listEl) return;
        const allArchived = TaskRules.sortCards(v.tasks.filter(t => TaskRules.isArchived(t) && v.visible(t)), 'done');
        const q = v.archiveQuery.trim().toLowerCase();
        const filtered = allArchived.filter(t => {
            if (!q) return true;
            const p = v.proj(t.projectId);
            const pName = p ? (p.shortName || p.name || '') : '';
            return (t.title || '').toLowerCase().includes(q) ||
                (t.note || '').toLowerCase().includes(q) ||
                pName.toLowerCase().includes(q);
        });
        if (countHint) {
            countHint.textContent = q
                ? `符合 ${filtered.length} / ${allArchived.length} 張（完成超過 ${TaskRules.DONE_DAYS} 天自動歸入）`
                : `完成超過 ${TaskRules.DONE_DAYS} 天自動歸入封存（目前篩選共 ${allArchived.length} 張）`;
        }
        if (!filtered.length) {
            listEl.innerHTML = `<div class="archive-empty">${allArchived.length ? '沒有符合搜尋條件的封存卡片' : `目前沒有已封存的卡片（完成超過 ${TaskRules.DONE_DAYS} 天會自動歸入這裡）`}</div>`;
            return;
        }
        const curYear = String(TaskRules.today().getFullYear());
        const groups = new Map();
        for (const t of filtered) {
            const [y, m] = (t.doneAt || '').split('-');
            const label = y && m ? `${y} 年 ${Number(m)} 月` : '較早完成';
            if (!groups.has(label)) groups.set(label, []);
            groups.get(label).push(t);
        }
        listEl.innerHTML = [...groups.entries()].map(([month, items]) => `
            <div class="archive-month">
                <div class="archive-month-head">
                    <span>${Utils.escapeHtml(month)}</span>
                    <span class="archive-month-count">${items.length} 張</span>
                </div>
                <div class="archive-list">
                    ${items.map(t => {
                        const p = v.proj(t.projectId);
                        const area = TaskRules.AREAS[t.area] || TaskRules.AREAS.personal;
                        const cl = TaskRules.checklistProgress(t);
                        const clBadge = cl.total
                            ? `<span class="t-cl-badge ${cl.done === cl.total ? 'all-done' : ''}" title="待辦清單 ${cl.done}/${cl.total}">${Icons.render('check-square', { size: 12 })} ${cl.done}/${cl.total}</span>`
                            : '';
                        const nLinks = v.linksOf(t).filter(id => v.tasks.some(x => x.id === id)).length;
                        const icons = clBadge +
                            (t.note ? `<span title="有備註">${Icons.render('file-text', { size: 13 })}</span>` : '') +
                            (nLinks ? `<span title="${nLinks} 張相關卡片">${Icons.render('link', { size: 13 })}${nLinks}</span>` : '') +
                            (['claude', 'antigravity'].includes(t.source) ? `<span title="AI 建議的任務">${Icons.render('sparkles', { size: 13 })}</span>` : '');
                        const selected = v.draft && !v.isNew && v.draft.id === t.id;
                        const dateTxt = t.doneAt
                            ? (t.doneAt.startsWith(curYear + '-') ? t.doneAt.slice(5).replace('-', '/') : t.doneAt.replace(/-/g, '/')) + ' 完成'
                            : '';
                        return `<div class="archive-row ${selected ? 'selected' : ''}" data-archive-id="${t.id}">
                            <span class="archive-check" aria-hidden="true">${Icons.render('check', { size: 12 })}</span>
                            <div class="archive-main">
                                <div class="archive-title">${Utils.escapeHtml(t.title)}</div>
                                <div class="archive-meta">
                                    <span class="t-meta" data-area="${t.area in TaskRules.AREAS ? t.area : 'personal'}"><span class="area-dot" style="background:${area.color}"></span>${p ? Utils.escapeHtml(p.shortName || p.name) : area.name}</span>
                                    ${icons ? `<span class="t-icons">${icons}</span>` : ''}
                                </div>
                            </div>
                            <div class="archive-right">
                                <button type="button" class="archive-restore-btn" data-restore="${t.id}" title="移回「本週」欄">還原到看板</button>
                                <span class="archive-date">${dateTxt}</span>
                            </div>
                        </div>`;
                    }).join('')}
                </div>
            </div>
        `).join('');
    },

    renderArchive: () => {
        const v = app.views['tasks'];
        const box = document.getElementById('task-archive');
        if (!box) return;
        if (!document.getElementById('task-archive-search')) {
            box.innerHTML = `
                <div class="archive-bar">
                    <div class="archive-search-wrap">
                        ${Icons.render('search', { size: 14 })}
                        <input type="text" id="task-archive-search" class="archive-search-input" placeholder="搜尋封存卡片標題、專案或備註…">
                    </div>
                    <div class="archive-bar-right">
                        <span class="archive-hint" id="task-archive-hint"></span>
                        <button type="button" class="btn btn-secondary archive-back-btn" data-task-mode="board">${Icons.render('arrow-left', { size: 14 })} 返回看板</button>
                    </div>
                </div>
                <div id="task-archive-list"></div>
            `;
            document.getElementById('task-archive-search').addEventListener('input', (e) => {
                v.archiveQuery = e.target.value;
                v.renderArchiveList();
            });
        }
        const searchEl = document.getElementById('task-archive-search');
        if (searchEl && document.activeElement !== searchEl) searchEl.value = v.archiveQuery;
        v.renderArchiveList();
    },

    render: () => {
        const v = app.views['tasks'];
        const board = document.getElementById('task-board');
        const archive = document.getElementById('task-archive');
        if (!board) return;
        v.renderHero();

        const archivedVisible = v.tasks.filter(t => TaskRules.isArchived(t) && v.visible(t));
        const countEl = document.getElementById('task-archive-count');
        if (countEl) countEl.textContent = String(archivedVisible.length);
        document.querySelectorAll('#task-mode-switch [data-task-mode]').forEach(btn => {
            const on = btn.dataset.taskMode === v.viewMode;
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-selected', on ? 'true' : 'false');
        });

        const isArchiveMode = v.viewMode === 'archive';
        board.hidden = isArchiveMode;
        if (archive) archive.hidden = !isArchiveMode;
        if (isArchiveMode) {
            v.renderArchive();
            return;
        }

        board.innerHTML = TaskRules.COLUMNS.map(c => {
            const all = TaskRules.sortCards(v.tasks.filter(t => t.column === c.key && v.visible(t)), c.key);
            const shown = c.key === 'done' ? all.filter(TaskRules.isRecentDone) : all;
            const older = c.key === 'done' ? all.length - shown.length : 0;
            if (c.collapsible && v.collapsed[c.key]) {
                return `<section class="col collapsed" data-col="${c.key}" title="${c.def}（點一下展開）"><div class="col-head"><span>${c.name}</span><span class="count">${shown.length}</span></div></section>`;
            }
            const olderLink = (c.key === 'done' && older)
                ? `<a href="#" class="older-link" data-open-archive>${Icons.render('archive', { size: 13 })} 查看 ${older} 張已封存 →</a>`
                : '';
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

    // 換欄：欄內位置由排序規則決定，所以只換欄、排到該欄 order 最後；同欄不動
    moveCard: async (id, col) => {
        const v = app.views['tasks'];
        const t = v.tasks.find(x => x.id === id);
        if (!t || t.column === col) return;
        TaskRules.applyMove(t, col);
        t.order = v.nextOrder(col);
        v.render();
        try {
            await v.save(t);
            v.toast(`已移到「${TaskRules.columnName(col)}」`, 3000);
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
            if (v.isImeEnter(ev)) return;
            if (ev.key === 'Escape') { ev.stopPropagation(); v.render(); }
            if (ev.key === 'Enter' && input.value.trim() && !busy) {
                busy = true;
                const t = TaskRules.newTask({
                    title: input.value.trim(),
                    area: v.defaultArea(),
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
    // copyOf：複製模式，以這張卡為底開一張還沒存檔的新卡
    openPanel: (id, copyOf = null) => {
        const v = app.views['tasks'];
        v.isNew = id == null;
        v.copyFrom = copyOf ? copyOf.title : null;
        if (copyOf) {
            v.draft = TaskRules.newTask({
                title: copyOf.title, note: copyOf.note || '', projectId: copyOf.projectId ?? null,
                area: copyOf.area, column: copyOf.column === 'done' ? 'week' : copyOf.column,
                checklist: TaskRules.checklistOf(copyOf).map(item => ({ text: item.text, done: false }))
            });
        } else {
            v.draft = v.isNew ? TaskRules.newTask({ area: v.defaultArea() }) : v.tasks.find(t => t.id === id);
        }
        if (!v.draft) return;
        const clInput = document.getElementById('tf-cl-input');
        if (clInput) clInput.value = '';
        v.render();
        v.fillPanel();
        document.getElementById('task-panel').classList.add('open');
        document.getElementById('task-panel-backdrop').classList.add('open');
        if (v.isNew) setTimeout(() => document.getElementById('tf-title').focus(), 250);
    },

    closePanel: () => {
        const v = app.views['tasks'];
        if (document.getElementById('task-note-modal')?.classList.contains('active')) {
            document.getElementById('task-note-modal').classList.remove('active');
            document.getElementById('task-note-modal').setAttribute('aria-hidden', 'true');
        }
        // 焦點留在面板裡的話，下次開新卡時 fillPanel 會以為「正在打字」而不清空標題
        if (document.getElementById('task-panel').contains(document.activeElement)) document.activeElement.blur();
        document.getElementById('task-panel').classList.remove('open');
        document.getElementById('task-panel-backdrop').classList.remove('open');
        v.draft = null;
        v.isNew = false;
        v.copyFrom = null;
        const clInput = document.getElementById('tf-cl-input');
        if (clInput) clInput.value = '';
        v.closeLinkSearch();
        v.render();
    },

    // 新卡存檔：面板的「儲存」與標題欄 Enter 共用
    saveNew: async () => {
        const v = app.views['tasks'];
        const $ = (id) => document.getElementById(id);
        const t = v.draft;
        if (!t || !v.isNew || v._saving) return;
        if (document.activeElement?.classList.contains('cl-edit-input')) document.activeElement.blur();
        t.title = $('tf-title').value.trim();
        if (!t.title) { v.toast('標題必填'); $('tf-title').focus(); return; }
        t.note = $('tf-note').value;
        t.startDate = $('tf-start').value;
        t.dueDate = $('tf-due').value;
        const pendingCl = ($('tf-cl-input')?.value || '').trim();
        if (pendingCl) {
            t.checklist = [...TaskRules.checklistOf(t), { text: pendingCl, done: false }];
            $('tf-cl-input').value = '';
        }
        t.order = v.nextOrder(t.column);
        t.createdAt = new Date().toISOString();
        t.columnChangedAt = t.createdAt;
        v._saving = true;
        try {
            const saved = await db.add('tasks', t);
            v.tasks.push(saved);
            v.toast(`已新增到「${TaskRules.columnName(saved.column)}」`);
            v.closePanel();
        } catch (err) { v.toast('新增失敗'); }
        v._saving = false;
    },

    // 既有卡的欄位改完就自動存，「儲存」只是讓正在打字的欄位送出（blur 觸發 change），再關面板
    saveExisting: async () => {
        const v = app.views['tasks'];
        if (!v.draft || v.isNew) return;
        const pendingCl = (document.getElementById('tf-cl-input')?.value || '').trim();
        if (pendingCl) await v.addChecklistItem(false);
        v.closePanel();
        v.toast('已儲存');
    },

    // 新卡、既有卡共用的「存檔」入口
    savePanel: () => {
        const v = app.views['tasks'];
        if (v.isNew) v.saveNew(); else v.saveExisting();
    },

    // ---- 備註：網址萃取、一鍵複製、放大檢視與編輯 ----
    extractNoteUrls: (text) => {
        if (!text) return [];
        const raw = text.match(/https?:\/\/[^\s<>"'）)】]+/g) || [];
        const seen = new Set();
        const out = [];
        for (const item of raw) {
            const clean = item.replace(/[.,;:!?，。；：！？]+$/, '');
            if (clean && !seen.has(clean)) {
                seen.add(clean);
                out.push(clean);
            }
        }
        return out;
    },

    formatNoteUrlLabel: (urlStr) => {
        try {
            const u = new URL(urlStr);
            const pathDec = decodeURIComponent(u.pathname || '');
            const base = pathDec.split('/').filter(Boolean).pop() || '';
            if (/\.(png|jpe?g|webp|gif|svg)$/i.test(base)) {
                return { icon: 'image', label: `開啟圖片：${base}` };
            }
            const shortPath = pathDec && pathDec !== '/' ? pathDec.slice(0, 22) + (pathDec.length > 22 ? '…' : '') : '';
            return { icon: 'external-link', label: `${u.hostname}${shortPath}` };
        } catch {
            return { icon: 'external-link', label: urlStr.slice(0, 32) };
        }
    },

    renderNoteLinks: (text) => {
        const v = app.views['tasks'];
        const urls = v.extractNoteUrls(text);
        const html = urls.map(url => {
            const { icon, label } = v.formatNoteUrlLabel(url);
            return `<a class="note-link-chip" href="${Utils.escapeHtml(url)}" target="_blank" rel="noopener" title="${Utils.escapeHtml(url)}">${Icons.render(icon, { size: 12 })}<span>${Utils.escapeHtml(label)}</span></a>`;
        }).join('');
        for (const id of ['tf-note-links', 'note-modal-links']) {
            const el = document.getElementById(id);
            if (!el) continue;
            el.innerHTML = html;
            el.hidden = urls.length === 0;
        }
    },

    copyNote: async (sourceId = 'tf-note') => {
        const v = app.views['tasks'];
        const el = document.getElementById(sourceId);
        const text = (el ? el.value : (v.draft?.note || '')).trim();
        if (!text) { v.toast('備註目前是空的'); return; }
        try {
            await navigator.clipboard.writeText(text);
            v.toast('已複製備註全文');
        } catch {
            const tmp = document.createElement('textarea');
            tmp.value = text;
            document.body.appendChild(tmp);
            tmp.select();
            document.execCommand('copy');
            tmp.remove();
            v.toast('已複製備註全文');
        }
    },

    openNoteModal: () => {
        const v = app.views['tasks'];
        if (!v.draft) return;
        const modal = document.getElementById('task-note-modal');
        const modalTa = document.getElementById('note-modal-textarea');
        const panelTa = document.getElementById('tf-note');
        const titleEl = document.getElementById('note-modal-title');
        if (!modal || !modalTa || !panelTa) return;
        const val = panelTa.value;
        const titleTxt = (document.getElementById('tf-title')?.value || '').trim() || v.draft.title || '新任務';
        if (titleEl) titleEl.textContent = titleTxt;
        modalTa.value = val;
        v.renderNoteLinks(val);
        modal.classList.add('active');
        modal.setAttribute('aria-hidden', 'false');
        setTimeout(() => {
            modalTa.focus();
            modalTa.setSelectionRange(0, 0);
            modalTa.scrollTop = 0;
        }, 60);
    },

    closeNoteModal: async () => {
        const v = app.views['tasks'];
        const modal = document.getElementById('task-note-modal');
        const modalTa = document.getElementById('note-modal-textarea');
        const panelTa = document.getElementById('tf-note');
        if (!modal || !modal.classList.contains('active')) return;
        const val = modalTa ? modalTa.value : '';
        if (panelTa) panelTa.value = val;
        v.renderNoteLinks(val);
        modal.classList.remove('active');
        modal.setAttribute('aria-hidden', 'true');
        if (v.draft && val !== (v.draft.note || '')) {
            await v.commit('note', val);
        }
    },

    // ---- 待辦清單（Checklist）：單一清單，陣列順序即顯示順序 ----
    renderChecklist: () => {
        const v = app.views['tasks'];
        const t = v.draft;
        const box = document.getElementById('tf-checklist');
        const countEl = document.getElementById('tf-cl-count');
        const progEl = document.getElementById('tf-cl-progress');
        const fillEl = document.getElementById('tf-cl-progress-fill');
        if (!t || !box) return;
        const list = TaskRules.checklistOf(t);
        const { done, total } = TaskRules.checklistProgress(t);
        const allDone = total > 0 && done === total;
        if (countEl) {
            countEl.hidden = total === 0;
            countEl.textContent = `${done} / ${total}`;
            countEl.classList.toggle('all-done', allDone);
        }
        if (progEl && fillEl) {
            progEl.hidden = total === 0;
            fillEl.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
            fillEl.classList.toggle('all-done', allDone);
        }
        box.innerHTML = list.map((item, idx) => `<div class="cl-item ${item.done ? 'done' : ''}" draggable="true" data-cl-idx="${idx}">
                <span class="cl-drag" title="拖曳調整順序">${Icons.render('grip-vertical', { size: 14 })}</span>
                <input type="checkbox" class="cl-check" data-cl-toggle="${idx}" ${item.done ? 'checked' : ''} aria-label="完成狀態">
                <span class="cl-text" data-cl-edit="${idx}" title="點擊編輯">${Utils.escapeHtml(item.text)}</span>
                <button type="button" class="cl-del" data-cl-del="${idx}" title="刪除項目">✕</button>
            </div>`).join('');
    },

    commitChecklist: async () => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        v.renderChecklist();
        if (v.isNew) return;
        v.render();
        try { await v.save(t); } catch (e) { v.toast('存檔失敗，請重新整理'); }
    },

    addChecklistItem: async (keepFocus = true) => {
        const v = app.views['tasks'];
        const t = v.draft;
        const input = document.getElementById('tf-cl-input');
        if (!t || !input) return false;
        const text = input.value.trim();
        if (!text) return false;
        t.checklist = [...TaskRules.checklistOf(t), { text, done: false }];
        input.value = '';
        await v.commitChecklist();
        if (keepFocus) input.focus();
        return true;
    },

    toggleChecklistItem: async (idx) => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const list = TaskRules.checklistOf(t).map(x => ({ ...x }));
        if (!list[idx]) return;
        list[idx].done = !list[idx].done;
        t.checklist = list;
        await v.commitChecklist();
    },

    deleteChecklistItem: async (idx) => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const list = TaskRules.checklistOf(t).filter((_, i) => i !== idx);
        t.checklist = list;
        await v.commitChecklist();
    },

    moveChecklistItem: async (fromIdx, targetPos) => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const list = TaskRules.checklistOf(t).map(x => ({ ...x }));
        if (fromIdx < 0 || fromIdx >= list.length) return;
        const insertAt = fromIdx < targetPos ? targetPos - 1 : targetPos;
        if (insertAt === fromIdx || insertAt < 0 || insertAt >= list.length) return;
        const [moved] = list.splice(fromIdx, 1);
        list.splice(insertAt, 0, moved);
        t.checklist = list;
        await v.commitChecklist();
    },

    startEditChecklistItem: (idx, spanEl) => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const list = TaskRules.checklistOf(t);
        if (!list[idx]) return;
        const row = spanEl.closest('.cl-item');
        if (row) row.draggable = false;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'cl-edit-input';
        input.value = list[idx].text;
        spanEl.replaceWith(input);
        input.focus();
        input.select();
        let finished = false;
        const finish = async (cancel) => {
            if (finished) return;
            finished = true;
            if (cancel) { v.renderChecklist(); return; }
            const val = input.value.trim();
            if (!val) { v.toast('項目不能空白，已還原'); v.renderChecklist(); return; }
            if (val === list[idx].text) { v.renderChecklist(); return; }
            const next = TaskRules.checklistOf(t).map((x, i) => i === idx ? { ...x, text: val } : { ...x });
            t.checklist = next;
            await v.commitChecklist();
        };
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(true); return; }
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !v.isImeEnter(e)) {
                e.preventDefault(); e.stopPropagation(); finish(false);
            }
        });
        input.addEventListener('blur', () => finish(false));
    },

    // ---- 卡片連結：雙向，兩張卡的 links 都要改 ----
    linksOf: (t) => Array.isArray(t.links) ? t.links : [],

    setLink: async (otherId, on) => {
        const v = app.views['tasks'];
        const t = v.draft;
        const o = v.tasks.find(x => x.id === otherId);
        if (!t || v.isNew || !o || o.id === t.id) return;
        for (const [a, b] of [[t, o], [o, t]]) {
            const rest = v.linksOf(a).filter(x => x !== b.id);
            a.links = on ? [...rest, b.id] : rest;
        }
        v.render(); v.fillPanel();
        try {
            await v.save(t); await v.save(o);
            v.toast(on ? `已連結「${o.title}」` : '已取消連結');
        } catch (e) { v.toast('存檔失敗，請重新整理'); }
    },

    renderLinks: () => {
        const v = app.views['tasks'];
        const t = v.draft;
        const box = document.getElementById('tf-links');
        if (!t || !box) return;
        const linked = v.linksOf(t).map(id => v.tasks.find(x => x.id === id)).filter(Boolean);
        box.innerHTML = linked.length ? linked.map(o => `<div class="link-item ${o.column === 'done' ? 'done' : ''}" data-link-open="${o.id}" title="開啟這張卡">
                ${Icons.render('link', { size: 13 })}<span class="link-title">${Utils.escapeHtml(o.title)}</span>
                <span class="link-col">${TaskRules.columnName(o.column)}</span>
                <button type="button" class="link-del" data-link-del="${o.id}" title="取消連結">✕</button>
            </div>`).join('') : '<div class="link-empty">還沒有相關卡片</div>';
    },

    searchLinks: (kw) => {
        const v = app.views['tasks'];
        const t = v.draft;
        const out = document.getElementById('tf-link-results');
        if (!t || !out) return;
        const k = kw.trim().toLowerCase();
        if (!k) { out.innerHTML = ''; return; }
        const linked = new Set(v.linksOf(t));
        const hits = v.tasks.filter(x => x.id !== t.id && !linked.has(x.id) && x.title.toLowerCase().includes(k)).slice(0, 8);
        out.innerHTML = hits.length ? hits.map(x => `<button type="button" class="link-hit" data-link-add="${x.id}">
                <span class="link-title">${Utils.escapeHtml(x.title)}</span><span class="link-col">${TaskRules.columnName(x.column)}</span></button>`).join('')
            : '<div class="link-empty">找不到符合的卡片</div>';
    },

    closeLinkSearch: () => {
        const box = document.getElementById('tf-link-search-box');
        if (!box) return;
        box.hidden = true;
        document.getElementById('tf-link-search').value = '';
        document.getElementById('tf-link-results').innerHTML = '';
        document.getElementById('tf-link-add').hidden = false;
    },

    // 專案下拉沿用計時頁：只列未結案專案，加上這張卡目前掛的；已結案的標「[已結案]」
    projectOptions: (currentId) => {
        const v = app.views['tasks'];
        const list = v.projects.filter(p => p.status !== 'closed' || Number(p.id) === Number(currentId));
        const groups = [...new Set(list.map(p => p.client || '未指定客戶'))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
        return '<option value="">（不掛專案）</option>' + groups.map(g =>
            `<optgroup label="${Utils.escapeHtml(g)}">${list.filter(p => (p.client || '未指定客戶') === g).map(p =>
                `<option value="${p.id}">${p.status === 'closed' ? '[已結案] ' : ''}${Utils.escapeHtml(p.name)}</option>`).join('')}</optgroup>`
        ).join('');
    },

    fillPanel: () => {
        const v = app.views['tasks'];
        const t = v.draft;
        if (!t) return;
        const $ = (id) => document.getElementById(id);
        $('tf-project').innerHTML = v.projectOptions(t.projectId);
        $('task-panel-mode').textContent = v.copyFrom ? '複製成新卡' : v.isNew ? '新增任務' : (TaskRules.isArchived(t) ? '完成（已封存）' : TaskRules.columnName(t.column));
        // 正在打字的欄位不覆蓋
        const setVal = (id, val) => { if (document.activeElement !== $(id)) $(id).value = val; };
        setVal('tf-title', t.title || '');
        $('tf-column').value = t.column;
        setVal('tf-start', t.startDate || '');
        setVal('tf-due', t.dueDate || '');
        $('tf-project').value = t.projectId != null ? String(t.projectId) : '';
        setVal('tf-note', t.note || '');
        const noteModal = $('task-note-modal');
        if (noteModal?.classList.contains('active') && document.activeElement !== $('note-modal-textarea')) {
            $('note-modal-textarea').value = t.note || '';
        }
        v.renderNoteLinks(t.note || '');
        document.querySelectorAll('#tf-area button').forEach(b => b.classList.toggle('on', b.dataset.v === t.area));
        const p = v.proj(t.projectId);
        $('tf-area-hint').textContent = p ? `依專案類別自動帶入「${TaskRules.AREAS[TaskRules.areaFromProject(p)].name}」，可手動改` : '沒掛專案，請自己選';
        $('task-info-section').style.display = v.isNew ? 'none' : '';
        $('task-links-section').style.display = v.isNew ? 'none' : '';
        v.renderChecklist();
        v.renderLinks();
        const created = t.createdAt ? TaskRules.isoDate(new Date(t.createdAt)) : '';
        const ref = t.sourceRef && /^https?:\/\//.test(t.sourceRef)
            ? `<span>原卡片</span><a href="${Utils.escapeHtml(t.sourceRef)}" target="_blank" rel="noopener">開啟${t.source === 'trello' ? ' Trello ' : ''}原卡片</a>`
            : (t.sourceRef ? `<span>來源參照</span><span>${Utils.escapeHtml(t.sourceRef)}</span>` : '');
        $('tf-info').innerHTML = `<span>來源</span><span>${TaskRules.SOURCES[t.source] || t.source || ''}</span>${ref}` +
            `<span>建立</span><span>${created}</span>` + (t.doneAt ? `<span>完成</span><span>${t.doneAt}</span>` : '');
        $('task-panel-foot').innerHTML = v.isNew
            ? `<button type="button" class="btn btn-primary" id="tact-save">儲存</button><button type="button" class="btn btn-secondary" id="tact-cancel">取消</button>`
            : `<button type="button" class="btn btn-primary" id="tact-save-existing" title="Enter（標題欄）或 ⌘Enter">儲存</button>
               ${TaskRules.isStale(t) ? `<button type="button" class="btn btn-secondary" id="tact-keep">留在本週</button>` : ''}
               ${t.column !== 'done' ? `<button type="button" class="btn btn-secondary" id="tact-done">${Icons.render('check', { size: 14 })} 標記完成</button>` : ''}
               ${TaskRules.isArchived(t) ? `<button type="button" class="btn btn-secondary" id="tact-restore">還原到本週</button>` : ''}
               <button type="button" class="btn btn-secondary" id="tact-copy" title="以這張卡為底開新卡">${Icons.render('copy', { size: 14 })} 複製</button>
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
            const openArc = e.target.closest('[data-open-archive]');
            if (openArc) { e.preventDefault(); v.viewMode = 'archive'; v.render(); return; }
            const modeBtn = e.target.closest('[data-task-mode]');
            if (modeBtn) { v.viewMode = modeBtn.dataset.taskMode; v.render(); return; }
            const restoreBtn = e.target.closest('[data-restore]');
            if (restoreBtn) { e.stopPropagation(); v.moveCard(Number(restoreBtn.dataset.restore), 'week'); return; }
            const arcRow = e.target.closest('[data-archive-id]');
            if (arcRow) { v.openPanel(Number(arcRow.dataset.archiveId)); return; }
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
            // 同欄依截止日排序，不能拖曳調整上下，不接受放下
            const dragged = v.tasks.find(x => x.id === v.dragId);
            if (dragged && dragged.column === body.dataset.col) {
                view.querySelectorAll('.drag-over').forEach(x => x.classList.remove('drag-over'));
                return;
            }
            e.preventDefault();
            view.querySelectorAll('.drag-over').forEach(x => x !== body && x.classList.remove('drag-over'));
            body.classList.add('drag-over');
        });
        view.addEventListener('drop', (e) => {
            const body = e.target.closest('.col-body') || e.target.closest('.col.collapsed');
            if (!body || v.dragId == null) return;
            e.preventDefault();
            const id = v.dragId;
            endDrag();
            v.moveCard(id, body.dataset.col);
        });

        // 面板
        $('task-panel-close').addEventListener('click', v.closePanel);
        $('task-panel-backdrop').addEventListener('click', v.closePanel);
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if ($('task-note-modal')?.classList.contains('active')) {
                e.preventDefault();
                e.stopPropagation();
                v.closeNoteModal();
                return;
            }
            if ($('task-panel').classList.contains('open') && !e.target.classList?.contains('quick-add')) v.closePanel();
        });
        // 標題欄 Enter：存檔並關閉（不換行）
        $('tf-title').addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || v.isImeEnter(e)) return;
            e.preventDefault();
            v.savePanel();
        });
        // 面板內任何欄位按 ⌘Enter（Windows 為 Ctrl+Enter）：存檔並關閉；備註欄的一般 Enter 照常換行
        $('task-panel').addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || v.isImeEnter(e)) return;
            if (e.target.id === 'tf-link-search') return;
            e.preventDefault();
            v.savePanel();
        });
        $('tf-title').addEventListener('change', (e) => {
            const val = e.target.value.trim();
            if (!val && !v.isNew) { e.target.value = v.draft.title; v.toast('標題不能空白，已還原'); return; }
            v.commit('title', val);
        });
        $('task-links-section').addEventListener('click', (e) => {
            const del = e.target.closest('[data-link-del]');
            if (del) { v.setLink(Number(del.dataset.linkDel), false); return; }
            const add = e.target.closest('[data-link-add]');
            if (add) { v.closeLinkSearch(); v.setLink(Number(add.dataset.linkAdd), true); return; }
            const open = e.target.closest('[data-link-open]');
            if (open) { v.closeLinkSearch(); v.openPanel(Number(open.dataset.linkOpen)); return; }
            if (e.target.closest('#tf-link-add')) {
                $('tf-link-add').hidden = true;
                $('tf-link-search-box').hidden = false;
                $('tf-link-search').focus();
            }
        });
        $('tf-link-search').addEventListener('input', (e) => v.searchLinks(e.target.value));
        $('tf-link-search').addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); v.closeLinkSearch(); }
        });
        $('tf-column').addEventListener('change', (e) => v.commit('column', e.target.value));
        $('tf-start').addEventListener('change', (e) => v.commit('startDate', e.target.value));
        $('tf-due').addEventListener('change', (e) => v.commit('dueDate', e.target.value));
        $('tf-note').addEventListener('input', (e) => v.renderNoteLinks(e.target.value));
        $('tf-note').addEventListener('change', (e) => v.commit('note', e.target.value));
        $('tf-note-expand').addEventListener('click', () => v.openNoteModal());
        $('tf-note-copy').addEventListener('click', () => v.copyNote('tf-note'));
        $('note-modal-close').addEventListener('click', () => v.closeNoteModal());
        $('note-modal-done').addEventListener('click', () => v.closeNoteModal());
        $('note-modal-copy').addEventListener('click', () => v.copyNote('note-modal-textarea'));
        $('task-note-modal').addEventListener('click', (e) => {
            if (e.target.id === 'task-note-modal') v.closeNoteModal();
        });
        $('note-modal-textarea').addEventListener('input', (e) => {
            const val = e.target.value;
            $('tf-note').value = val;
            v.renderNoteLinks(val);
        });
        $('note-modal-textarea').addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !v.isImeEnter(e)) {
                e.preventDefault();
                v.closeNoteModal();
            }
        });

        // 待辦清單（Checklist）
        $('tf-cl-add').addEventListener('click', () => v.addChecklistItem(true));
        $('tf-cl-input').addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && e.target.value) { e.stopPropagation(); e.target.value = ''; return; }
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !v.isImeEnter(e)) {
                e.preventDefault(); e.stopPropagation();
                v.addChecklistItem(true);
            }
        });
        $('tf-checklist').addEventListener('change', (e) => {
            const cb = e.target.closest('[data-cl-toggle]');
            if (cb) v.toggleChecklistItem(Number(cb.dataset.clToggle));
        });
        $('tf-checklist').addEventListener('click', (e) => {
            const del = e.target.closest('[data-cl-del]');
            if (del) { v.deleteChecklistItem(Number(del.dataset.clDel)); return; }
            const edit = e.target.closest('[data-cl-edit]');
            if (edit) { v.startEditChecklistItem(Number(edit.dataset.clEdit), edit); }
        });
        const clearClDrop = () => {
            $('tf-checklist').querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after'));
        };
        $('tf-checklist').addEventListener('dragstart', (e) => {
            const row = e.target.closest('.cl-item');
            if (!row || row.querySelector('.cl-edit-input')) { e.preventDefault(); return; }
            e.stopPropagation();
            v.clDragIdx = Number(row.dataset.clIdx);
            row.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(v.clDragIdx));
        });
        $('tf-checklist').addEventListener('dragover', (e) => {
            if (v.clDragIdx == null) return;
            const row = e.target.closest('.cl-item');
            if (!row) return;
            e.preventDefault();
            e.stopPropagation();
            clearClDrop();
            const rect = row.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            row.classList.add(after ? 'drop-after' : 'drop-before');
        });
        $('tf-checklist').addEventListener('drop', (e) => {
            if (v.clDragIdx == null) return;
            const row = e.target.closest('.cl-item');
            if (!row) return;
            e.preventDefault();
            e.stopPropagation();
            const fromIdx = v.clDragIdx;
            const rect = row.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            const targetPos = Number(row.dataset.clIdx) + (after ? 1 : 0);
            v.clDragIdx = null;
            clearClDrop();
            v.moveChecklistItem(fromIdx, targetPos);
        });
        $('tf-checklist').addEventListener('dragend', (e) => {
            e.stopPropagation();
            const row = e.target.closest('.cl-item');
            if (row) row.classList.remove('dragging');
            v.clDragIdx = null;
            clearClDrop();
        });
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
            if (id === 'tact-save') v.saveNew();
            if (id === 'tact-save-existing') v.saveExisting();
            if (id === 'tact-copy') { v.closeLinkSearch(); v.openPanel(null, t); }
            if (id === 'tact-cancel') v.closePanel();
            if (id === 'tact-done') {
                await v.commit('column', 'done');
                v.collapsed.done = false;
                v.closePanel();
            }
            if (id === 'tact-restore') {
                await v.commit('column', 'week');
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
                    // 先清掉別張卡指向這張的連結，再刪
                    for (const o of v.tasks.filter(x => x.id !== t.id && v.linksOf(x).includes(t.id))) {
                        o.links = v.linksOf(o).filter(x => x !== t.id);
                        await v.save(o);
                    }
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
