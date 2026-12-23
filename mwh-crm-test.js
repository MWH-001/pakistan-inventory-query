/* Isolated read-only CRM adapter. Never modifies mwh.html or snapshot files.
 * Backend contract: {inventory:{code:{_desc?,_group?,warehouse:{Good,Frozen}}},
 * inTransit:{code:{_desc?,warehouse:qty}},queriedAt,source:'CRM',complete:true}.
 * Both maps must explicitly contain every requested code ({} means confirmed zero).
 * Backend must enforce its own authorization, CORS and CRM read-only permissions.
 */
(() => {
    'use strict';
    const originalSearch = search;
    const button = document.getElementById('searchBtn');
    const mode = document.getElementById('crmTestMode');
    const base = document.getElementById('crmTestBase');
    const status = document.getElementById('crmTestStatus');
    const card = document.getElementById('resultCard');
    let snapshotInventory, snapshotTransit, graph;
    let ready = false;
    let busy = false;
    const MAX_CODES = 30;
    const controls = () => [button, mode, base,
        document.getElementById('materialCode'), document.getElementById('warehouseSearch'),
        ...document.querySelectorAll('#warehouseList input[type="checkbox"]')];
    const setBusy = value => controls().forEach(el => { el.disabled = value; });
    const sourceLabel = () => mode.value === 'live' ? 'CRM (requires backend)' : 'Snapshot';
    function report(source, time, count, completion) {
        status.textContent = `Source: ${source} | Time: ${time || 'not queried'} | Count: ${count} | Completion: ${completion}`;
    }
    function clearResults() {
        card.classList.remove('show');
        document.getElementById('summary').innerHTML = '';
        document.getElementById('resultBody').innerHTML = '';
    }
    function restoreSnapshot() {
        inventoryData = snapshotInventory;
        inTransitData = snapshotTransit;
    }
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    // This graph intentionally over-collects. Original search applies all model rules.
    function buildGraph(mapping) {
        const edges = new Map();
        const add = (a, b) => {
            if (!edges.has(a)) edges.set(a, new Set());
            edges.get(a).add(b);
        };
        for (const [parent, entries] of Object.entries(mapping)) {
            if (!Array.isArray(entries)) throw new Error('Invalid substitute mapping.');
            for (const entry of entries) {
                if (!entry || typeof entry.code !== 'string' || !entry.code) {
                    throw new Error('Invalid substitute graph code.');
                }
                add(parent, entry.code);
                add(entry.code, parent);
            }
        }
        return edges;
    }
    function candidates(root) {
        const found = new Set([root]);
        const queue = [root];
        for (let i = 0; i < queue.length; i++) {
            for (const code of graph.get(queue[i]) || []) {
                if (found.has(code)) continue;
                found.add(code);
                if (found.size > MAX_CODES) {
                    throw new Error('Substitute graph exceeds 30 codes (at least 31). No request sent; candidates are not truncated.');
                }
                queue.push(code);
            }
        }
        return queue;
    }
    function endpoint() {
        const value = base.value.trim();
        if (!value) throw new Error('CRM live requires a backend base URL.');
        let url;
        try { url = new URL(value); } catch (_) { throw new Error('Invalid backend URL.'); }
        if (url.username || url.password || url.search || url.hash) {
            throw new Error('Backend URL must not contain user info, query parameters or fragments.');
        }
        const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
            throw new Error('Backend must use HTTPS, or HTTP localhost / 127.0.0.1 only.');
        }
        url.pathname = url.pathname.replace(/\/+$/, '') + '/api/crm/materials';
        return url.href;
    }
    // Original renderer interpolates strings into HTML. Escape metadata/warehouse labels.
    const safeText = value => String(value).replace(/[&<>"']/g, c =>
        ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
    function validateResponse(data, codes) {
        if (!record(data) || data.source !== 'CRM' || data.complete !== true ||
            !record(data.inventory) || !record(data.inTransit) ||
            typeof data.queriedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(data.queriedAt) ||
            !Number.isFinite(Date.parse(data.queriedAt))) {
            throw new Error('Invalid or incomplete CRM response: explicit source, completion and timestamp required.');
        }
        const allowed = new Set(codes);
        for (const map of [data.inventory, data.inTransit]) {
            if (Object.keys(map).some(code => !allowed.has(code))) {
                throw new Error('CRM response contains unrequested material codes.');
            }
            for (const code of codes) {
                if (!own(map, code) || !record(map[code])) {
                    throw new Error(`Incomplete CRM response: missing explicit material entry ${code}.`);
                }
                for (const [key, value] of Object.entries(map[code])) {
                    if (key.startsWith('_')) {
                        if (!['_desc', '_group'].includes(key) || typeof value !== 'string') {
                            throw new Error('Invalid CRM metadata.');
                        }
                    } else if (/[<>"']/.test(key)) {
                        throw new Error('Invalid CRM warehouse label: markup is not allowed.');
                    } else if (map === data.inventory) {
                        if (!record(value) || typeof value.Good !== 'number' || !Number.isFinite(value.Good) ||
                            typeof value.Frozen !== 'number' || !Number.isFinite(value.Frozen)) {
                            throw new Error('Invalid CRM stock: finite Good and Frozen numbers required.');
                        }
                    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
                        throw new Error('Invalid CRM transit quantity.');
                    }
                }
            }
        }
        const inv = Object.create(null);
        const transit = Object.create(null);
        for (const code of codes) {
            inv[code] = Object.create(null);
            transit[code] = Object.create(null);
            // Metadata only: never copy snapshot warehouse quantities into live maps.
            for (const field of ['_desc', '_group']) {
                const fallback = snapshotInventory[code]?.[field];
                const value = data.inventory[code][field] || fallback;
                if (typeof value === 'string') inv[code][field] = safeText(value);
            }
            for (const [wh, quantities] of Object.entries(data.inventory[code])) {
                if (!wh.startsWith('_')) inv[code][wh] = {Good: quantities.Good, Frozen: quantities.Frozen};
            }
            const description = data.inTransit[code]._desc || snapshotTransit[code]?._desc;
            if (typeof description === 'string') transit[code]._desc = safeText(description);
            for (const [wh, quantity] of Object.entries(data.inTransit[code])) {
                if (!wh.startsWith('_')) transit[code][wh] = quantity;
            }
        }
        return {inv, transit};
    }
    // Remove the exact original click callback, then replace the global binding.
    // The existing Enter listener resolves search dynamically; no new key listener.
    button.removeEventListener('click', originalSearch);
    search = async function crmTestSearch() {
        if (busy) return;
        clearResults();
        hideError();
        if (!ready) {
            showError('Snapshot maps are not ready. Wait for loading to finish.');
            return;
        }
        busy = true;
        setBusy(true);
        let count = 0;
        try {
            const root = document.getElementById('materialCode').value.trim();
            if (!root) throw new Error('Please enter a material code');
            if (mode.value === 'snapshot') {
                restoreSnapshot();
                count = 1;
                report('Snapshot', 'local bundled snapshot (not live)', count, 'querying');
                await originalSearch();
                report('Snapshot', 'local bundled snapshot (not live)', count, 'complete; count is root request count');
            } else {
                // Clear old quantities immediately. Failures cannot display snapshot stock.
                inventoryData = Object.create(null);
                inTransitData = Object.create(null);
                const url = endpoint();
                const codes = candidates(root);
                count = codes.length;
                report('CRM', null, count, 'pending backend response');
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 30000);
                let data;
                try {
                    const response = await fetch(url, {
                        method: 'POST', headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({codes}), credentials: 'omit',
                        cache: 'no-store', redirect: 'error', signal: controller.signal
                    });
                    if (!response.ok) throw new Error(`CRM backend HTTP ${response.status}.`);
                    data = await response.json();
                } finally { clearTimeout(timer); }
                const fresh = validateResponse(data, codes);
                inventoryData = fresh.inv;
                inTransitData = fresh.transit;
                await originalSearch();
                report('CRM', data.queriedAt, count, 'complete: true; all requested codes confirmed');
            }
        } catch (error) {
            if (mode.value === 'live') {
                inventoryData = Object.create(null);
                inTransitData = Object.create(null);
            }
            clearResults();
            report(sourceLabel(), null, count, 'FAILED / not complete');
            showError(error.name === 'AbortError' ? 'CRM backend timed out. No snapshot fallback.' :
                `${error.message || 'Query failed.'}${mode.value === 'live' ? ' No snapshot fallback.' : ''}`);
        } finally {
            busy = false;
            setBusy(false);
        }
    };
    button.addEventListener('click', search);
    const invalidate = () => {
        if (busy) return;
        clearResults();
        hideError();
        if (ready) {
            if (mode.value === 'snapshot') restoreSnapshot();
            else { inventoryData = Object.create(null); inTransitData = Object.create(null); }
            report(sourceLabel(), null, 0, 'not queried');
        }
    };
    mode.addEventListener('change', invalidate);
    base.addEventListener('input', invalidate);
    // loadData() has already started in the preserved inline script. Wait for all
    // three maps AND the populated warehouse UI, not merely the first fetch.
    button.disabled = true;
    const start = Date.now();
    function waitForMaps() {
        if (record(inventoryData) && record(substituteData) && record(inTransitData) &&
            document.querySelectorAll('#warehouseList input[type="checkbox"]').length > 0) {
            try {
                snapshotInventory = inventoryData;
                snapshotTransit = inTransitData;
                graph = buildGraph(substituteData);
                ready = true;
                button.disabled = false;
                invalidate();
            } catch (error) {
                clearResults();
                report(sourceLabel(), null, 0, 'FAILED loading maps');
                showError(error.message);
            }
        } else if (Date.now() - start >= 45000 ||
            (document.getElementById('errorMsg').classList.contains('show') &&
                document.getElementById('errorMsg').textContent === 'Failed to load data. Please try again later.')) {
            clearResults();
            report(sourceLabel(), null, 0, 'FAILED loading maps; reload required');
            showError('Failed to initialize snapshot maps. Reload this test page; queries remain disabled.');
        } else {
            setTimeout(waitForMaps, 50);
        }
    }
    waitForMaps();
})();
