/**
 * 結案封存提醒：專案改成「已結案」時問要不要封存，沒封存完的留「未封存」標記。
 * WorkTime 只負責提醒和記錄狀態，封存本身在 Claude 裡做。規則見 docs/資料規則.md。
 */
const ArchiveReminder = {
    MODAL_ID: 'archive-reminder-modal',
    projectId: null,

    /**
     * 換專案狀態時一律經過這裡（只改物件，不存檔）。
     * 回傳 true 代表剛結案，存檔後要跳提醒。
     */
    applyStatus: (project, newStatus) => {
        const justClosed = Boolean(project.status) && project.status !== 'closed' && newStatus === 'closed';
        project.status = newStatus;
        if (justClosed) project.archiveStatus = 'pending';
        else if (newStatus !== 'closed') delete project.archiveStatus;
        return justClosed;
    },

    isPending: (project) => project.status === 'closed' && project.archiveStatus === 'pending',

    command: (project) => {
        const name = String(project.name || '').trim();
        return `幫我封存${name}${name.endsWith('專案') ? '' : '專案'}`;
    },

    renderBadge: (project) => ArchiveReminder.isPending(project)
        ? `<button type="button" class="archive-pending-badge" data-id="${project.id}" title="點這裡處理封存">${Icons.render('archive', { size: 12 })} 未封存</button>`
        : '',

    /** justClosed：true 為剛結案的提醒，false 為點「未封存」標記。 */
    open: (project, justClosed) => {
        const modal = ArchiveReminder.getModal();
        const $ = (name) => modal.querySelector(`[data-role="${name}"]`);
        ArchiveReminder.projectId = project.id;
        $('title').textContent = justClosed ? `「${project.name}」結案了，要封存嗎？` : `「${project.name}」還沒封存`;
        $('message').textContent = '按下按鈕會複製這句話，貼到 Claude 就會開始封存：';
        $('command').value = ArchiveReminder.command(project);
        $('copy').textContent = justClosed ? '要，複製這句話' : '複製這句話';
        $('later').textContent = justClosed ? '還沒' : '關閉';
        $('archived').hidden = justClosed;
        modal.classList.add('active');
        $('copy').focus();
    },

    close: () => {
        document.getElementById(ArchiveReminder.MODAL_ID)?.classList.remove('active');
        ArchiveReminder.projectId = null;
    },

    copy: async () => {
        const modal = ArchiveReminder.getModal();
        const $ = (name) => modal.querySelector(`[data-role="${name}"]`);
        const input = $('command');
        try {
            await navigator.clipboard.writeText(input.value);
            $('message').textContent = '已複製，貼到 Claude 就會開始封存。封存好之後，點專案上的「未封存」標記改成已封存。';
        } catch (e) {
            console.warn('複製失敗，改請使用者手動複製', e);
            $('message').textContent = '沒辦法自動複製，請按 Cmd + C 複製下面這句話，再貼到 Claude：';
            input.focus();
            input.select();
        }
        $('later').textContent = '關閉';
    },

    /** status：archived（已封存）或 skipped（不用封存） */
    setStatus: async (status) => {
        const id = ArchiveReminder.projectId;
        try {
            const project = await db.get('projects', id);
            if (!project) throw new Error('讀不到專案資料');
            // 視窗開著時專案可能已在別的分頁重新開啟，這時不寫入
            if (project.status === 'closed') {
                project.archiveStatus = status;
                await db.put('projects', project);
            }
            ArchiveReminder.close();
            await ArchiveReminder.refresh(id);
        } catch (e) {
            console.error('更新封存狀態失敗', e);
            alert('更新封存狀態失敗：' + e.message);
        }
    },

    refresh: async (id) => {
        await app.views['dashboard'].renderProjects();
        const details = app.views['project-details'];
        if (Number(details.currentProjectId) === Number(id)) await details.loadProjectDetails(id);
    },

    openById: async (id) => {
        const project = await db.get('projects', id);
        if (project && ArchiveReminder.isPending(project)) ArchiveReminder.open(project, false);
        else if (project) await ArchiveReminder.refresh(id);
    },

    getModal: () => {
        const existing = document.getElementById(ArchiveReminder.MODAL_ID);
        if (existing) return existing;

        const modal = document.createElement('div');
        modal.id = ArchiveReminder.MODAL_ID;
        modal.className = 'modal-overlay';
        modal.innerHTML = `
            <div class="modal-card archive-reminder-card" role="dialog" aria-modal="true" aria-labelledby="archive-reminder-title">
                <h3 id="archive-reminder-title" data-role="title"></h3>
                <p data-role="message" aria-live="polite"></p>
                <input type="text" data-role="command" aria-label="要貼到 Claude 的話" readonly>
                <div class="archive-reminder-actions">
                    <button type="button" class="btn btn-secondary" data-role="skip">不用封存</button>
                    <button type="button" class="btn btn-secondary" data-role="archived">已封存</button>
                    <button type="button" class="btn btn-secondary" data-role="later"></button>
                    <button type="button" class="btn btn-primary" data-role="copy"></button>
                </div>
            </div>`;
        document.body.appendChild(modal);

        // 結案當下就存成「未封存」，所以直接關掉視窗等於選「還沒」
        const actions = {
            copy: ArchiveReminder.copy,
            later: ArchiveReminder.close,
            archived: () => ArchiveReminder.setStatus('archived'),
            skip: () => ArchiveReminder.setStatus('skipped')
        };
        modal.addEventListener('click', (e) => {
            if (e.target === modal) ArchiveReminder.close();
            else actions[e.target.closest('button')?.dataset.role]?.();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && modal.classList.contains('active')) ArchiveReminder.close();
        });
        return modal;
    }
};
