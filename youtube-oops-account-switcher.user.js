// ==UserScript==
// @name         YouTube /oops 账号切换助手
// @namespace    https://github.com/Noctyn/youtube-oops-account-switcher
// @version      2.0.0
// @description  当默认 Google 账号在 YouTube 触发 /oops 或无法正常切换账号时，自动读取已登录 Google 账号列表并通过官方 ServiceLogin/SetSID 链路可靠切换账号
// @author       Noctyn
// @license      MIT
// @homepageURL  https://github.com/Noctyn/youtube-oops-account-switcher
// @supportURL   https://github.com/Noctyn/youtube-oops-account-switcher/issues
// @updateURL    https://raw.githubusercontent.com/Noctyn/youtube-oops-account-switcher/main/youtube-oops-account-switcher.user.js
// @downloadURL  https://raw.githubusercontent.com/Noctyn/youtube-oops-account-switcher/main/youtube-oops-account-switcher.user.js
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @match        https://m.youtube.com/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.xmlHttpRequest
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      accounts.google.com
// @run-at       document-start
// @noframes
// ==/UserScript==

(async () => {
    'use strict';

    const STORAGE_KEY = 'yt_oops_switcher_config';
    const LOOP_GUARD_KEY = 'yt_oops_auto_guard';
    const LOOP_WINDOW_MS = 15000;

    const DEFAULT_CONFIG = {
        autoSwitch: false,
        targetAccount: '1',
        switchMode: 'servicelogin',
        quickSlots: 4,
    };

    const VALID_MODES = new Set(['servicelogin', 'signin']);

    const isMobile = location.hostname === 'm.youtube.com';
    const ytOrigin = isMobile ? 'https://m.youtube.com' : 'https://www.youtube.com';
    const appParam = isMobile ? 'm' : 'desktop';

    let stylesInjected = false;
    let cachedAccounts = null;
    let accountsPromise = null;

    /**
     * Load persisted configuration merged with defaults, migrating legacy direct mode.
     * @returns {Promise<typeof DEFAULT_CONFIG>}
     */
    async function loadConfig() {
        try {
            const raw = await GM.getValue(STORAGE_KEY, null);
            if (raw && typeof raw === 'object') {
                const merged = { ...DEFAULT_CONFIG, ...raw };
                if (!VALID_MODES.has(merged.switchMode)) {
                    merged.switchMode = DEFAULT_CONFIG.switchMode;
                }
                const slots = Number(merged.quickSlots);
                merged.quickSlots = Number.isInteger(slots) && slots >= 1 && slots <= 10
                    ? slots
                    : DEFAULT_CONFIG.quickSlots;
                merged.targetAccount = String(merged.targetAccount ?? DEFAULT_CONFIG.targetAccount).trim();
                merged.autoSwitch = Boolean(merged.autoSwitch);
                return merged;
            }
        } catch (err) {
            console.error('[YT Oops Switcher] 读取配置失败:', err);
        }
        return { ...DEFAULT_CONFIG };
    }

    /**
     * Save partial configuration updates.
     * @param {Partial<typeof DEFAULT_CONFIG>} patch
     * @returns {Promise<typeof DEFAULT_CONFIG>}
     */
    async function saveConfig(patch) {
        const current = await loadConfig();
        const next = { ...current, ...patch };
        if (!VALID_MODES.has(next.switchMode)) {
            next.switchMode = DEFAULT_CONFIG.switchMode;
        }
        if (next.targetAccount !== undefined) {
            next.targetAccount = String(next.targetAccount).trim();
        }
        try {
            await GM.setValue(STORAGE_KEY, next);
        } catch (err) {
            console.error('[YT Oops Switcher] 保存配置失败:', err);
        }
        return next;
    }

    /**
     * Resolve clean target path after switching accounts, stripping stale authuser/signin params.
     * @returns {string}
     */
    function getNextPath() {
        if (/^\/oops(\/|$)/i.test(location.pathname)) {
            return '/';
        }
        try {
            const u = new URL(location.href);
            u.searchParams.delete('authuser');
            u.searchParams.delete('pli');
            u.searchParams.delete('u');
            u.searchParams.delete('pageid');
            u.searchParams.delete('action_handle_signin');
            return (u.pathname || '/') + u.search + u.hash;
        } catch {
            return '/';
        }
    }

    /**
     * Build YouTube's native /signin endpoint URL.
     * @param {string} nextPath
     * @param {string | number | null} numericAuthUser
     * @returns {string}
     */
    function buildYouTubeSigninUrl(nextPath = '/', numericAuthUser = null) {
        const base = `${ytOrigin}/signin?action_handle_signin=true&app=${appParam}&feature=masthead_switcher&skip_identity_prompt=true&next=${encodeURIComponent(nextPath || '/')}`;
        if (numericAuthUser !== null && numericAuthUser !== undefined && String(numericAuthUser).trim() !== '') {
            return `${base}&authuser=${encodeURIComponent(String(numericAuthUser).trim())}`;
        }
        return base;
    }

    /**
     * Build the Google AccountChooser URL targeting YouTube signin.
     * @param {string} nextPath
     * @returns {string}
     */
    function buildAccountChooserUrl(nextPath = '/') {
        const ytSignin = buildYouTubeSigninUrl(nextPath);
        return `https://accounts.google.com/AccountChooser?service=youtube&continue=${encodeURIComponent(ytSignin)}`;
    }

    /**
     * Build a reliable account-switch URL for a numeric index or email address.
     * @param {string} account
     * @param {string} mode
     * @param {string} nextPath
     * @param {Array<{ index: string, email: string }>} accounts
     * @returns {string}
     */
    function buildDirectSwitchUrl(account, mode = 'servicelogin', nextPath = '/', accounts = []) {
        const target = String(account || '').trim();
        const cleanNext = nextPath || '/';

        if (mode === 'signin') {
            if (/^\d+$/.test(target)) {
                return buildYouTubeSigninUrl(cleanNext, target);
            }
            const lower = target.toLowerCase();
            const matched = Array.isArray(accounts)
                ? accounts.find((acc) => String(acc.email || '').toLowerCase() === lower)
                : null;
            if (matched && /^\d+$/.test(String(matched.index))) {
                return buildYouTubeSigninUrl(cleanNext, matched.index);
            }
        }

        const ytSignin = buildYouTubeSigninUrl(cleanNext);
        return `https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=true&sacu=1&authuser=${encodeURIComponent(target)}&continue=${encodeURIComponent(ytSignin)}`;
    }

    /**
     * Parse Google ListAccounts postMessage HTML payload.
     * @param {string} text
     * @returns {Array<{ index: string, name: string, email: string, isDefault: boolean, isSignedIn: boolean }>}
     */
    function parseListAccountsHtml(text) {
        if (!text || typeof text !== 'string') return [];
        const m = text.match(/postMessage\('((?:\\.|[^'\\])*)'/);
        if (!m) return [];

        try {
            const decoded = m[1]
                .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
                .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
                .replace(/\\\//g, '/')
                .replace(/\\'/g, "'");
            const parsed = JSON.parse(decoded);
            const list = Array.isArray(parsed?.[1]) ? parsed[1] : [];
            return list
                .map((item, idx) => ({
                    index: String(typeof item?.[7] === 'number' ? item[7] : idx),
                    name: String(item?.[2] || ''),
                    email: String(item?.[3] || ''),
                    isDefault: Boolean(item?.[5]),
                    isSignedIn: item?.[9] === 1 || Boolean(item?.[6]),
                }))
                .filter((acc) => acc.email);
        } catch (err) {
            console.error('[YT Oops Switcher] 解析 ListAccounts 失败:', err);
            return [];
        }
    }

    /**
     * Fetch logged-in Google accounts from accounts.google.com/ListAccounts.
     * @returns {Promise<Array<{ index: string, name: string, email: string, isDefault: boolean, isSignedIn: boolean }>>}
     */
    function fetchLoggedInAccounts() {
        if (cachedAccounts) {
            return Promise.resolve(cachedAccounts);
        }
        if (accountsPromise) {
            return accountsPromise;
        }
        if (typeof GM === 'undefined' || typeof GM.xmlHttpRequest !== 'function') {
            return Promise.resolve([]);
        }

        const url = `https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&origin=${encodeURIComponent(ytOrigin)}`;
        accountsPromise = (async () => {
            try {
                const res = await GM.xmlHttpRequest({
                    method: 'GET',
                    url,
                    anonymous: false,
                    timeout: 8000,
                });
                const list = parseListAccountsHtml(res?.responseText || '');
                cachedAccounts = list;
                return list;
            } catch (err) {
                console.warn('[YT Oops Switcher] 获取 Google 账号列表失败，将使用手动模式:', err);
                return [];
            } finally {
                accountsPromise = null;
            }
        })();

        return accountsPromise;
    }

    /**
     * Safely read current YouTube SESSION_INDEX from page ytcfg.
     * @returns {string | null}
     */
    function getCurrentSessionIndex() {
        try {
            const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
            const val = win?.ytcfg?.get?.('SESSION_INDEX');
            if (val !== undefined && val !== null && String(val).trim() !== '') {
                return String(val).trim();
            }
        } catch {
            // Ignore cross-context access issues
        }
        return null;
    }

    /**
     * Read anti-loop guard state from sessionStorage.
     * @returns {{ ts: number, account: string } | null}
     */
    function readLoopGuard() {
        try {
            const raw = sessionStorage.getItem(LOOP_GUARD_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.ts === 'number') {
                return parsed;
            }
        } catch {
            // Ignore storage access or parse errors
        }
        return null;
    }

    /**
     * Write anti-loop guard state to sessionStorage.
     * @param {string} account
     */
    function writeLoopGuard(account) {
        try {
            sessionStorage.setItem(LOOP_GUARD_KEY, JSON.stringify({
                ts: Date.now(),
                account,
            }));
        } catch {
            // Ignore storage access errors
        }
    }

    /**
     * Clear anti-loop guard once outside /oops.
     */
    function clearLoopGuard() {
        try {
            sessionStorage.removeItem(LOOP_GUARD_KEY);
        } catch {
            // Ignore storage access errors
        }
    }

    /**
     * Wait until document.body is available.
     * @returns {Promise<HTMLElement>}
     */
    function waitForBody() {
        if (document.body) {
            return Promise.resolve(document.body);
        }
        return new Promise((resolve) => {
            const onReady = () => {
                if (document.body) {
                    resolve(document.body);
                }
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', onReady, { once: true });
            } else {
                onReady();
            }
        });
    }

    /**
     * Inject scoped CSS styles via GM_addStyle once.
     */
    function injectStyles() {
        if (stylesInjected || typeof GM_addStyle !== 'function') return;
        stylesInjected = true;
        GM_addStyle(`
            #yt-oops-switcher-backdrop {
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.55);
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 16px;
                z-index: 2147483647;
            }
            #yt-oops-switcher-card {
                box-sizing: border-box;
                width: 100%;
                max-width: 560px;
                margin: 20px auto;
                padding: 18px 20px;
                background: #ffffff;
                color: #1f1f1f;
                border: 1px solid #d9dce0;
                border-radius: 12px;
                box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Microsoft YaHei", sans-serif;
                font-size: 14px;
                line-height: 1.5;
                text-align: left;
                position: relative;
                z-index: 99999;
                max-height: 90vh;
                overflow-y: auto;
            }
            #yt-oops-switcher-backdrop #yt-oops-switcher-card {
                margin: 0;
            }
            #yt-oops-switcher-card * {
                box-sizing: border-box;
            }
            #yt-oops-switcher-card .yt-oops-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                margin-bottom: 8px;
            }
            #yt-oops-switcher-card .yt-oops-title {
                margin: 0;
                font-size: 17px;
                font-weight: 700;
                color: #111111;
            }
            #yt-oops-switcher-card .yt-oops-close-btn {
                border: none;
                background: #f1f5f9;
                color: #475569;
                width: 28px;
                height: 28px;
                border-radius: 6px;
                font-size: 18px;
                line-height: 1;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
            }
            #yt-oops-switcher-card .yt-oops-close-btn:hover {
                background: #e2e8f0;
                color: #0f172a;
            }
            #yt-oops-switcher-card .yt-oops-desc {
                margin: 0 0 14px 0;
                color: #4b5563;
                font-size: 13px;
            }
            #yt-oops-switcher-card .yt-oops-warn {
                margin: 0 0 14px 0;
                padding: 10px 12px;
                background: #fff4e5;
                border: 1px solid #f59e0b;
                border-radius: 8px;
                color: #92400e;
                font-size: 13px;
            }
            #yt-oops-switcher-card .yt-oops-primary-btn {
                display: block;
                width: 100%;
                padding: 10px 14px;
                margin-bottom: 14px;
                border: none;
                border-radius: 8px;
                background: #065fd4;
                color: #ffffff;
                font-size: 14px;
                font-weight: 600;
                cursor: pointer;
                transition: background-color 0.15s ease;
            }
            #yt-oops-switcher-card .yt-oops-primary-btn:hover {
                background: #0551b5;
            }
            #yt-oops-switcher-card .yt-oops-section-label {
                margin: 0 0 8px 0;
                font-size: 12px;
                font-weight: 600;
                color: #6b7280;
            }
            #yt-oops-switcher-card .yt-oops-account-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-bottom: 14px;
            }
            #yt-oops-switcher-card .yt-oops-account-btn {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                width: 100%;
                padding: 10px 12px;
                border: 1px solid #cbd5e1;
                border-radius: 8px;
                background: #f8fafc;
                color: #1e293b;
                text-align: left;
                cursor: pointer;
                transition: background-color 0.15s ease, border-color 0.15s ease;
            }
            #yt-oops-switcher-card .yt-oops-account-btn:hover {
                background: #eef2ff;
                border-color: #6366f1;
            }
            #yt-oops-switcher-card .yt-oops-account-btn.is-current {
                background: #ecfdf5;
                border-color: #10b981;
            }
            #yt-oops-switcher-card .yt-oops-account-btn.is-target:not(.is-current) {
                background: #eff6ff;
                border-color: #065fd4;
            }
            #yt-oops-switcher-card .yt-oops-account-main {
                display: flex;
                flex-direction: column;
                min-width: 0;
            }
            #yt-oops-switcher-card .yt-oops-account-name {
                font-size: 14px;
                font-weight: 600;
                color: #111827;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            #yt-oops-switcher-card .yt-oops-account-email {
                font-size: 12px;
                color: #4b5563;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            #yt-oops-switcher-card .yt-oops-badges {
                display: flex;
                flex-wrap: wrap;
                gap: 4px;
                flex-shrink: 0;
                align-items: center;
            }
            #yt-oops-switcher-card .yt-oops-badge {
                padding: 2px 6px;
                border-radius: 999px;
                font-size: 11px;
                font-weight: 600;
                background: #e2e8f0;
                color: #334155;
            }
            #yt-oops-switcher-card .yt-oops-badge.is-current {
                background: #d1fae5;
                color: #065f46;
            }
            #yt-oops-switcher-card .yt-oops-badge.is-default {
                background: #fee2e2;
                color: #991b1b;
            }
            #yt-oops-switcher-card .yt-oops-slots {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                margin-bottom: 14px;
            }
            #yt-oops-switcher-card .yt-oops-slot-btn {
                flex: 1 1 90px;
                padding: 8px 10px;
                border: 1px solid #cbd5e1;
                border-radius: 8px;
                background: #f8fafc;
                color: #1e293b;
                font-size: 13px;
                font-weight: 500;
                cursor: pointer;
                transition: background-color 0.15s ease, border-color 0.15s ease;
            }
            #yt-oops-switcher-card .yt-oops-slot-btn:hover {
                background: #eef2ff;
                border-color: #6366f1;
            }
            #yt-oops-switcher-card .yt-oops-slot-btn.is-active {
                background: #e8f0fe;
                border-color: #065fd4;
                color: #065fd4;
                font-weight: 700;
            }
            #yt-oops-switcher-card .yt-oops-custom-row {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                margin-bottom: 12px;
            }
            #yt-oops-switcher-card .yt-oops-input {
                flex: 1 1 200px;
                min-width: 0;
                padding: 8px 10px;
                border: 1px solid #cbd5e1;
                border-radius: 8px;
                font-size: 13px;
                color: #111827;
                background: #ffffff;
            }
            #yt-oops-switcher-card .yt-oops-select {
                flex: 0 1 175px;
                padding: 8px 10px;
                border: 1px solid #cbd5e1;
                border-radius: 8px;
                font-size: 13px;
                color: #111827;
                background: #ffffff;
            }
            #yt-oops-switcher-card .yt-oops-go-btn {
                flex: 0 0 auto;
                padding: 8px 14px;
                border: none;
                border-radius: 8px;
                background: #111827;
                color: #ffffff;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
            }
            #yt-oops-switcher-card .yt-oops-go-btn:hover {
                background: #374151;
            }
            #yt-oops-switcher-card .yt-oops-auto-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding-top: 10px;
                border-top: 1px solid #e5e7eb;
                margin-bottom: 10px;
            }
            #yt-oops-switcher-card .yt-oops-checkbox-label {
                display: inline-flex;
                align-items: center;
                gap: 8px;
                cursor: pointer;
                font-size: 13px;
                color: #1f2937;
                user-select: none;
            }
            #yt-oops-switcher-card .yt-oops-status {
                font-size: 12px;
                color: #059669;
                font-weight: 600;
                min-height: 18px;
            }
            #yt-oops-switcher-card .yt-oops-tip {
                margin: 0;
                font-size: 12px;
                color: #6b7280;
            }
        `);
    }

    /**
     * Navigate cleanly to switch into the given account.
     * @param {string} target
     * @param {string} mode
     * @param {Array<{ index: string, email: string }>} accounts
     */
    async function performSwitch(target, mode, accounts) {
        const cleanTarget = String(target || '').trim();
        if (!cleanTarget) return;
        await saveConfig({
            targetAccount: cleanTarget,
            switchMode: mode,
        });
        clearLoopGuard();
        window.location.assign(buildDirectSwitchUrl(cleanTarget, mode, getNextPath(), accounts));
    }

    /**
     * Build a Trusted-Types-safe account switcher card element with live-updatable accounts area.
     * @param {{
     *   config: typeof DEFAULT_CONFIG,
     *   accounts: Array<{ index: string, name: string, email: string, isDefault: boolean, isSignedIn: boolean }>,
     *   activeIndex: string | null,
     *   loopBlocked: boolean,
     *   isModal: boolean,
     *   onClose?: () => void,
     * }} options
     */
    function buildSwitcherCard(options) {
        injectStyles();

        let currentConfig = { ...options.config };
        let currentAccounts = Array.isArray(options.accounts) ? [...options.accounts] : [];
        const activeIndex = options.activeIndex;
        let statusTimer = null;

        const card = document.createElement('section');
        card.id = 'yt-oops-switcher-card';
        card.setAttribute('aria-label', 'YouTube 账号切换助手');

        const header = document.createElement('div');
        header.className = 'yt-oops-header';

        const title = document.createElement('h2');
        title.className = 'yt-oops-title';
        title.textContent = 'YouTube 账号切换助手';
        header.appendChild(title);

        if (options.isModal && typeof options.onClose === 'function') {
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'yt-oops-close-btn';
            closeBtn.setAttribute('aria-label', '关闭面板');
            closeBtn.textContent = '×';
            closeBtn.addEventListener('click', options.onClose);
            header.appendChild(closeBtn);
        }
        card.appendChild(header);

        const desc = document.createElement('p');
        desc.className = 'yt-oops-desc';
        desc.textContent = options.isModal
            ? '点击下方任意已登录的 Google 账号即可通过官方 ServiceLogin 链路切换，并同步更新 YouTube 会话 Cookie。'
            : '当前默认 Google 账号无法访问 YouTube（/oops）。你可以直接点击下方检测到的其他已登录账号，或唤起 Google 账号选择器。';
        card.appendChild(desc);

        if (options.loopBlocked) {
            const warn = document.createElement('div');
            warn.className = 'yt-oops-warn';
            warn.textContent = `自动切换到账号「${currentConfig.targetAccount}」后仍被跳回 /oops（可能是该账号也受限或未登录），已暂停本次自动跳转。请从下方选择其他可用账号。`;
            card.appendChild(warn);
        }

        const chooserBtn = document.createElement('button');
        chooserBtn.type = 'button';
        chooserBtn.className = 'yt-oops-primary-btn';
        chooserBtn.textContent = '打开 Google 账号选择器（AccountChooser）';
        chooserBtn.addEventListener('click', () => {
            window.location.assign(buildAccountChooserUrl(getNextPath()));
        });
        card.appendChild(chooserBtn);

        const accountsContainer = document.createElement('div');
        card.appendChild(accountsContainer);

        const customLabel = document.createElement('div');
        customLabel.className = 'yt-oops-section-label';
        customLabel.textContent = '自定义账号与切换方式：';
        card.appendChild(customLabel);

        const customRow = document.createElement('div');
        customRow.className = 'yt-oops-custom-row';

        const accountInput = document.createElement('input');
        accountInput.type = 'text';
        accountInput.className = 'yt-oops-input';
        accountInput.placeholder = '输入编号（如 1、2）或邮箱（如 xxx@gmail.com）';
        accountInput.value = currentConfig.targetAccount;

        const modeSelect = document.createElement('select');
        modeSelect.className = 'yt-oops-select';
        modeSelect.setAttribute('aria-label', '切换方式');

        const modeOptions = [
            { value: 'servicelogin', label: 'ServiceLogin 强制同步（推荐）' },
            { value: 'signin', label: 'YouTube Signin（按编号）' },
        ];
        for (const opt of modeOptions) {
            const optionEl = document.createElement('option');
            optionEl.value = opt.value;
            optionEl.textContent = opt.label;
            if (currentConfig.switchMode === opt.value) {
                optionEl.selected = true;
            }
            modeSelect.appendChild(optionEl);
        }

        const goBtn = document.createElement('button');
        goBtn.type = 'button';
        goBtn.className = 'yt-oops-go-btn';
        goBtn.textContent = '立即切换';

        const showStatus = (msg) => {
            statusText.textContent = msg;
            if (statusTimer !== null) {
                clearTimeout(statusTimer);
            }
            statusTimer = setTimeout(() => {
                statusText.textContent = '';
                statusTimer = null;
            }, 2500);
        };

        const renderAccountsSection = (list) => {
            currentAccounts = Array.isArray(list) ? list : [];
            accountsContainer.replaceChildren();

            if (currentAccounts.length > 0) {
                const label = document.createElement('div');
                label.className = 'yt-oops-section-label';
                label.textContent = `已检测到 ${currentAccounts.length} 个已登录 Google 账号（点击立即切换）：`;
                accountsContainer.appendChild(label);

                const listEl = document.createElement('div');
                listEl.className = 'yt-oops-account-list';

                for (const acc of currentAccounts) {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'yt-oops-account-btn';
                    const isCurrent = activeIndex !== null && acc.index === activeIndex;
                    const isTarget = currentConfig.targetAccount.toLowerCase() === acc.email.toLowerCase()
                        || currentConfig.targetAccount === acc.index;
                    if (isCurrent) btn.classList.add('is-current');
                    if (isTarget) btn.classList.add('is-target');

                    const main = document.createElement('div');
                    main.className = 'yt-oops-account-main';

                    const nameEl = document.createElement('div');
                    nameEl.className = 'yt-oops-account-name';
                    nameEl.textContent = acc.name || acc.email;

                    const emailEl = document.createElement('div');
                    emailEl.className = 'yt-oops-account-email';
                    emailEl.textContent = acc.email;

                    main.appendChild(nameEl);
                    main.appendChild(emailEl);
                    btn.appendChild(main);

                    const badges = document.createElement('div');
                    badges.className = 'yt-oops-badges';

                    const idxBadge = document.createElement('span');
                    idxBadge.className = 'yt-oops-badge';
                    idxBadge.textContent = `#${acc.index}`;
                    badges.appendChild(idxBadge);

                    if (acc.isDefault) {
                        const defBadge = document.createElement('span');
                        defBadge.className = 'yt-oops-badge is-default';
                        defBadge.textContent = '默认';
                        badges.appendChild(defBadge);
                    }

                    if (isCurrent) {
                        const curBadge = document.createElement('span');
                        curBadge.className = 'yt-oops-badge is-current';
                        curBadge.textContent = '当前使用中';
                        badges.appendChild(curBadge);
                    }

                    btn.appendChild(badges);
                    btn.addEventListener('click', () => {
                        accountInput.value = acc.email;
                        performSwitch(acc.email, modeSelect.value, currentAccounts);
                    });
                    listEl.appendChild(btn);
                }
                accountsContainer.appendChild(listEl);
                return;
            }

            const slotsLabel = document.createElement('div');
            slotsLabel.className = 'yt-oops-section-label';
            slotsLabel.textContent = '快速切换到指定账号槽位（authuser）：';
            accountsContainer.appendChild(slotsLabel);

            const slotsRow = document.createElement('div');
            slotsRow.className = 'yt-oops-slots';

            for (let i = 1; i <= currentConfig.quickSlots; i++) {
                const slotValue = String(i);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'yt-oops-slot-btn';
                if (currentConfig.targetAccount === slotValue) {
                    btn.classList.add('is-active');
                }
                btn.textContent = `账号 ${slotValue}`;
                btn.addEventListener('click', () => {
                    accountInput.value = slotValue;
                    performSwitch(slotValue, modeSelect.value, currentAccounts);
                });
                slotsRow.appendChild(btn);
            }
            accountsContainer.appendChild(slotsRow);
        };

        renderAccountsSection(currentAccounts);

        const handleDirectSwitch = async () => {
            const target = accountInput.value.trim();
            if (!target) {
                accountInput.focus();
                showStatus('请先输入账号编号或邮箱');
                return;
            }
            await performSwitch(target, modeSelect.value, currentAccounts);
        };

        goBtn.addEventListener('click', handleDirectSwitch);
        accountInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleDirectSwitch();
            }
        });

        customRow.appendChild(accountInput);
        customRow.appendChild(modeSelect);
        customRow.appendChild(goBtn);
        card.appendChild(customRow);

        const autoRow = document.createElement('div');
        autoRow.className = 'yt-oops-auto-row';

        const checkboxLabel = document.createElement('label');
        checkboxLabel.className = 'yt-oops-checkbox-label';

        const autoCheckbox = document.createElement('input');
        autoCheckbox.type = 'checkbox';
        autoCheckbox.checked = Boolean(currentConfig.autoSwitch);

        const checkboxText = document.createElement('span');
        checkboxText.textContent = '下次遇到 /oops 时自动切换到上述账号';

        checkboxLabel.appendChild(autoCheckbox);
        checkboxLabel.appendChild(checkboxText);

        const statusText = document.createElement('span');
        statusText.className = 'yt-oops-status';

        autoCheckbox.addEventListener('change', async () => {
            const target = accountInput.value.trim() || currentConfig.targetAccount || '1';
            const mode = modeSelect.value;
            currentConfig = await saveConfig({
                autoSwitch: autoCheckbox.checked,
                targetAccount: target,
                switchMode: mode,
            });
            showStatus('已保存设置');
        });

        modeSelect.addEventListener('change', async () => {
            currentConfig = await saveConfig({ switchMode: modeSelect.value });
            showStatus('已保存设置');
        });

        autoRow.appendChild(checkboxLabel);
        autoRow.appendChild(statusText);
        card.appendChild(autoRow);

        const tip = document.createElement('p');
        tip.className = 'yt-oops-tip';
        tip.textContent = '提示：已自动清洗跳转 URL 中的残留 authuser 参数，并强制通过 ServiceLogin + SetSID 写入新账号会话。在正常 YouTube 页面可按 Alt+Shift+A 打开本面板。';
        card.appendChild(tip);

        return {
            card,
            updateAccounts: renderAccountsSection,
        };
    }

    /**
     * Toggle modal switcher overlay on normal YouTube pages.
     */
    async function toggleSwitcherModal() {
        const existing = document.getElementById('yt-oops-switcher-backdrop');
        if (existing) {
            existing.remove();
            return;
        }

        await waitForBody();
        const latestConfig = await loadConfig();
        const activeIndex = getCurrentSessionIndex();
        const initialList = cachedAccounts || [];

        const backdrop = document.createElement('div');
        backdrop.id = 'yt-oops-switcher-backdrop';

        const closeModal = () => {
            backdrop.remove();
            document.removeEventListener('keydown', onEsc, true);
        };

        const onEsc = (e) => {
            if (e.key === 'Escape') {
                closeModal();
            }
        };

        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) {
                closeModal();
            }
        });
        document.addEventListener('keydown', onEsc, true);

        const { card, updateAccounts } = buildSwitcherCard({
            config: latestConfig,
            accounts: initialList,
            activeIndex,
            loopBlocked: false,
            isModal: true,
            onClose: closeModal,
        });

        backdrop.appendChild(card);
        document.body.appendChild(backdrop);

        if (!cachedAccounts) {
            const list = await fetchLoggedInAccounts();
            if (list.length > 0 && document.body.contains(backdrop)) {
                updateAccounts(list);
            }
        }
    }

    /**
     * Register base Tampermonkey extension menu commands.
     * @param {typeof DEFAULT_CONFIG} config
     */
    function registerBaseMenus(config) {
        if (typeof GM_registerMenuCommand !== 'function') return;

        GM_registerMenuCommand('打开账号切换面板 (Alt+Shift+A)', () => {
            toggleSwitcherModal();
        });

        GM_registerMenuCommand('打开 Google 账号选择器', () => {
            window.location.assign(buildAccountChooserUrl(getNextPath()));
        });

        GM_registerMenuCommand(`立即切换到目标账号 (${config.targetAccount || '未设置'})`, async () => {
            const latest = await loadConfig();
            const target = latest.targetAccount || '1';
            const accounts = await fetchLoggedInAccounts();
            window.location.assign(buildDirectSwitchUrl(target, latest.switchMode, getNextPath(), accounts));
        });

        GM_registerMenuCommand(`设置默认目标账号 (当前: ${config.targetAccount || '未设置'})`, async () => {
            const latest = await loadConfig();
            const input = window.prompt(
                '请输入要切换的 Google 账号编号（如 1、2）或完整邮箱（如 example@gmail.com）：',
                latest.targetAccount || '1'
            );
            if (input === null) return;
            const trimmed = input.trim();
            if (!trimmed) return;
            await saveConfig({ targetAccount: trimmed });
            window.alert(`已保存默认目标账号：${trimmed}`);
            if (/^\/oops(\/|$)/i.test(location.pathname)) {
                window.location.reload();
            }
        });

        GM_registerMenuCommand(`${config.autoSwitch ? '关闭' : '开启'} /oops 自动切换`, async () => {
            const latest = await loadConfig();
            const nextAuto = !latest.autoSwitch;
            await saveConfig({ autoSwitch: nextAuto });
            if (/^\/oops(\/|$)/i.test(location.pathname)) {
                window.location.reload();
            } else {
                window.alert(`已${nextAuto ? '开启' : '关闭'} /oops 自动切换`);
            }
        });
    }

    /**
     * Register one-click per-account menu commands after fetching ListAccounts.
     * @param {Array<{ index: string, name: string, email: string }>} accounts
     */
    function registerAccountMenus(accounts) {
        if (typeof GM_registerMenuCommand !== 'function' || !Array.isArray(accounts) || accounts.length === 0) {
            return;
        }
        const activeIndex = getCurrentSessionIndex();
        for (const acc of accounts) {
            const label = acc.name ? `${acc.name} (${acc.email})` : acc.email;
            const currentTag = activeIndex !== null && acc.index === activeIndex ? ' ✓当前' : '';
            GM_registerMenuCommand(`切换账号: ${label} [#${acc.index}]${currentTag}`, async () => {
                const latest = await loadConfig();
                await performSwitch(acc.email, latest.switchMode, accounts);
            });
        }
    }

    const config = await loadConfig();
    const isOopsPage = /^\/oops(\/|$)/i.test(location.pathname);

    registerBaseMenus(config);

    if (!isOopsPage) {
        clearLoopGuard();

        document.addEventListener('keydown', (e) => {
            if (e.altKey && e.shiftKey && (e.code === 'KeyA' || e.key.toLowerCase() === 'a')) {
                e.preventDefault();
                toggleSwitcherModal();
            }
        });

        await waitForBody();
        const accounts = await fetchLoggedInAccounts();
        registerAccountMenus(accounts);
        return;
    }

    let loopBlocked = false;
    if (config.autoSwitch && config.targetAccount) {
        const guard = readLoopGuard();
        if (guard && (Date.now() - guard.ts) < LOOP_WINDOW_MS) {
            loopBlocked = true;
        } else {
            writeLoopGuard(config.targetAccount);
            const accounts = await fetchLoggedInAccounts();
            window.location.replace(buildDirectSwitchUrl(config.targetAccount, config.switchMode, '/', accounts));
            return;
        }
    }

    const accountsPromiseEarly = fetchLoggedInAccounts();
    await waitForBody();

    if (!document.getElementById('yt-oops-switcher-card')) {
        const { card, updateAccounts } = buildSwitcherCard({
            config,
            accounts: cachedAccounts || [],
            activeIndex: null,
            loopBlocked,
            isModal: false,
        });

        const anchor = document.querySelector('#error-page')
            || document.querySelector('.yt-alert')
            || document.querySelector('[role="alert"]');

        if (anchor && anchor.parentNode) {
            anchor.parentNode.insertBefore(card, anchor.nextSibling);
        } else {
            document.body.prepend(card);
        }

        const accounts = await accountsPromiseEarly;
        if (accounts.length > 0) {
            updateAccounts(accounts);
            registerAccountMenus(accounts);
        }
    }
})();
