document.addEventListener('DOMContentLoaded', () => {
    const engineSelect = document.getElementById('engineSelect');
    const batchSize = document.getElementById('batchSize');
    const batchWarn = document.getElementById('batchWarn');
    const b2bCard = document.getElementById('b2bCard');
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('fileInput');
    const browseBtn = document.getElementById('browseBtn');
    const fileInfo = document.getElementById('fileInfo');
    const fileNameDisplay = document.getElementById('fileNameDisplay');
    const fileSizeDisplay = document.getElementById('fileSizeDisplay');
    const startBtn = document.getElementById('startBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const progressArea = document.getElementById('progressArea');
    const progressBar = document.getElementById('progressBar');
    const bytesProcessedEl = document.getElementById('bytesProcessed');
    const rowsProcessedEl = document.getElementById('rowsProcessed');
    const consoleBody = document.getElementById('consoleBody');
    const copyBtn = document.getElementById('copyBtn');

    let selectedFile = null;
    let worker = null;
    let writableStream = null;
    let blobChunks = [];
    let useFallback = false;
    let sqlPreviewText = "";
    let writePromise = Promise.resolve(); // Strict FIFO Queue

    engineSelect.addEventListener('change', (e) => {
        const val = e.target.value;
        if (val === 'sqlserver') {
            batchSize.value = 1000;
            batchWarn.style.display = 'block';
        } else {
            batchWarn.style.display = 'none';
            if (val === 'postgresql') batchSize.value = 5000;
            if (val === 'mysql') batchSize.value = 2500;
            if (val === 'sqlite') batchSize.value = 1000;
        }

        if (val === 'postgresql') {
            b2bCard.innerHTML = `<p style="font-weight:600; color:var(--accent);">Recommended for PostgreSQL</p><p>Deploy serverless Postgres with <a href="https://neon.tech" target="_blank" rel="noopener noreferrer">Neon</a>, build faster with <a href="https://supabase.com" target="_blank" rel="noopener noreferrer">Supabase</a>, or scale on <a href="https://m.do.co/c/762b0869a0e9" target="_blank" rel="noopener noreferrer">DigitalOcean Managed Postgres</a>.</p>`;
            b2bCard.style.display = 'block';
        } else if (val === 'mysql') {
            b2bCard.innerHTML = `<p style="font-weight:600; color:var(--accent);">Recommended for MySQL</p><p>Scale effortlessly with <a href="https://planetscale.com" target="_blank" rel="noopener noreferrer">PlanetScale</a> or deploy on <a href="https://m.do.co/c/762b0869a0e9" target="_blank" rel="noopener noreferrer">DigitalOcean</a>.</p>`;
            b2bCard.style.display = 'block';
        } else {
            b2bCard.innerHTML = `<p style="font-weight:600; color:var(--accent);">Support Privacy</p><p>If this tool saved you time, consider supporting on <a href="https://github.com/sponsors" target="_blank" rel="noopener noreferrer">GitHub Sponsors</a>.</p>`;
            b2bCard.style.display = 'block';
        }
    });

    // Pre-configure dialect based on page's data-engine attribute
    const initialEngine = document.body.getAttribute('data-engine');
    if (initialEngine) {
        engineSelect.value = initialEngine;
        engineSelect.dispatchEvent(new Event('change'));
    }

    batchSize.addEventListener('input', (e) => {
        if (engineSelect.value === 'sqlserver' && e.target.value > 1000) {
            e.target.value = 1000;
        }
    });

    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
    });
    browseBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
        if (e.target.files.length) handleFile(e.target.files[0]);
    });

    function handleFile(file) {
        const lowerName = file.name.toLowerCase();
        if (!lowerName.endsWith('.csv') && !lowerName.endsWith('.tsv')) {
            alert('Please select a valid CSV or TSV file.');
            return;
        }
        selectedFile = file;
        fileNameDisplay.textContent = file.name;
        fileSizeDisplay.textContent = (file.size / (1024 * 1024)).toFixed(2) + ' MB';
        fileInfo.style.display = 'block';
        startBtn.disabled = false;
    }

    function highlightSQLLines(sql) {
        const lines = sql.split('\n');
        let out = '<div class="console-table">';
        for (let i = 0; i < lines.length; i++) {
            let formatted = lines[i]
                .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
                .replace(/\b(INSERT INTO|VALUES|CREATE TABLE|VARCHAR|INTEGER|BIGINT|NUMERIC|TIMESTAMP|BOOLEAN|BIT|TEXT|TRUE|FALSE|NULL)\b/ig, '<span class="keyword">$1</span>')
                .replace(/('.*?')/g, '<span class="string">$1</span>')
                .replace(/\b(\d+)\b/g, '<span class="number">$1</span>');
            out += `<div class="console-line"><div class="console-line-num">${i + 1}</div><div class="console-line-code">${formatted || ' '}</div></div>`;
        }
        out += '</div>';
        return out;
    }

    startBtn.addEventListener('click', async () => {
        if (!selectedFile) return;

        const outName = selectedFile.name.replace(/\.[^/.]+$/, "") + ".sql";
        try {
            if (window.showSaveFilePicker) {
                const fileHandle = await window.showSaveFilePicker({
                    suggestedName: outName,
                    types: [{ description: 'SQL Script', accept: { 'application/sql': ['.sql'] } }]
                });
                writableStream = await fileHandle.createWritable();
                useFallback = false;
            } else {
                throw new Error('File System Access API not supported (iOS/Firefox)');
            }
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.warn('Using Blob Fallback for download (iOS Jetsam Prevention)', err);
            useFallback = true;
            blobChunks = [];
        }

        startBtn.disabled = true;
        cancelBtn.disabled = false;
        engineSelect.disabled = true;
        document.getElementById('tableName').disabled = true;
        batchSize.disabled = true;
        document.getElementById('includeDDL').disabled = true;
        document.getElementById('emptyAsNull').disabled = true;
        browseBtn.disabled = true;

        progressArea.style.display = 'block';
        progressBar.style.width = '0%';
        consoleBody.innerHTML = '<div style="padding: 1rem;">Initializing Web Worker and processing chunks...</div>';
        sqlPreviewText = "";
        writePromise = Promise.resolve();

        // Load static Web Worker
        worker = new Worker('/assets/worker.js');

        worker.onmessage = async function(e) {
            const data = e.data;
            if (data.type === 'preview') {
                sqlPreviewText = data.sql;
                consoleBody.innerHTML = highlightSQLLines(sqlPreviewText + "\n/* ... Streaming directly to disk to preserve memory ... */");
                copyBtn.disabled = false;
            } else if (data.type === 'chunk') {
                if (useFallback) {
                    blobChunks.push(new Blob([data.sql], { type: 'text/plain' }));
                } else {
                    writePromise = writePromise.then(async () => {
                        if (writableStream) {
                            await writableStream.write(data.sql);
                        }
                    });
                }
            } else if (data.type === 'progress') {
                let pct = Math.min(100, Math.round((data.bytes / data.totalBytes) * 100));
                if (isNaN(pct)) pct = 0;
                progressBar.style.width = pct + '%';
                bytesProcessedEl.textContent = `${(data.bytes / (1024 * 1024)).toFixed(2)} / ${(data.totalBytes / (1024 * 1024)).toFixed(2)} MB`;
                rowsProcessedEl.textContent = `${data.rows.toLocaleString()} rows compiled`;
            } else if (data.type === 'done') {
                cleanup(true, data.rows);
            } else if (data.type === 'error') {
                consoleBody.innerHTML = '<div style="padding: 1rem; color:var(--danger)">Error: ' + data.error + '</div>';
                cleanup(false);
            }
        };

        worker.postMessage({
            type: 'start',
            file: selectedFile,
            engine: engineSelect.value,
            tableName: document.getElementById('tableName').value,
            batchSize: parseInt(batchSize.value, 10),
            includeDDL: document.getElementById('includeDDL').checked,
            emptyAsNull: document.getElementById('emptyAsNull').checked
        });
    });

    cancelBtn.addEventListener('click', () => {
        cleanup(false);
        consoleBody.innerHTML = '<div style="padding: 1rem; color:var(--danger)">Process aborted by user.</div>';
    });

    async function cleanup(success, finalRows = 0) {
        if (worker) {
            worker.terminate();
            worker = null;
        }

        await writePromise;

        if (writableStream) {
            await writableStream.close();
            writableStream = null;
        } else if (useFallback && success) {
            const blob = new Blob(blobChunks, { type: 'application/sql' });
            blobChunks = [];
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = selectedFile.name.replace(/\.[^/.]+$/, "") + ".sql";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 100);
        }

        startBtn.disabled = false;
        cancelBtn.disabled = true;
        engineSelect.disabled = false;
        document.getElementById('tableName').disabled = false;
        batchSize.disabled = false;
        document.getElementById('includeDDL').disabled = false;
        document.getElementById('emptyAsNull').disabled = false;
        browseBtn.disabled = false;

        if (success) {
            progressBar.style.width = '100%';
            consoleBody.innerHTML = highlightSQLLines(sqlPreviewText) + `<div style="padding: 1rem; color: var(--success); font-family: var(--font-mono); font-size: 0.875rem;">/* Successfully compiled ${finalRows.toLocaleString()} rows directly to local disk. */</div>`;
        }
    }

    copyBtn.addEventListener('click', () => {
        if (sqlPreviewText) {
            navigator.clipboard.writeText(sqlPreviewText).then(() => {
                const orig = copyBtn.textContent;
                copyBtn.textContent = 'Copied!';
                setTimeout(() => copyBtn.textContent = orig, 2000);
            });
        }
    });

    // Modal Logic (Privacy Policy & Terms of Service)
    const privacyModal = document.getElementById('privacyModal');
    const termsModal = document.getElementById('termsModal');
    const privacyLink = document.getElementById('privacyLink');
    const termsLink = document.getElementById('termsLink');
    const closePrivacyBtn = document.getElementById('closePrivacyBtn');
    const closeTermsBtn = document.getElementById('closeTermsBtn');
    const confirmPrivacyBtn = document.getElementById('confirmPrivacyBtn');
    const confirmTermsBtn = document.getElementById('confirmTermsBtn');

    function openModal(modal, hash) {
        if (modal && typeof modal.showModal === 'function') {
            modal.showModal();
            history.replaceState(null, null, hash);
        }
    }

    function closeModal(modal) {
        if (modal && modal.open) {
            modal.close();
            history.replaceState(null, null, window.location.pathname + window.location.search);
        }
    }

    if (privacyLink) {
        privacyLink.addEventListener('click', (e) => {
            e.preventDefault();
            openModal(privacyModal, '#privacy');
        });
    }

    if (termsLink) {
        termsLink.addEventListener('click', (e) => {
            e.preventDefault();
            openModal(termsModal, '#terms');
        });
    }

    [closePrivacyBtn, confirmPrivacyBtn].forEach(btn => {
        if (btn) btn.addEventListener('click', () => closeModal(privacyModal));
    });

    [closeTermsBtn, confirmTermsBtn].forEach(btn => {
        if (btn) btn.addEventListener('click', () => closeModal(termsModal));
    });

    // Close modal when clicking outside the dialog window (on the backdrop) & sync URL on Escape
    [privacyModal, termsModal].forEach(modal => {
        if (!modal) return;
        modal.addEventListener('click', (e) => {
            const rect = modal.getBoundingClientRect();
            const isInDialog = (
                rect.top <= e.clientY &&
                e.clientY <= rect.top + rect.height &&
                rect.left <= e.clientX &&
                e.clientX <= rect.left + rect.width
            );
            if (!isInDialog) {
                closeModal(modal);
            }
        });
        modal.addEventListener('close', () => {
            if (window.location.hash === '#privacy' || window.location.hash === '#terms') {
                history.replaceState(null, null, window.location.pathname + window.location.search);
            }
        });
    });

    // Open modal automatically if URL hash is present on load
    if (window.location.hash === '#privacy') {
        openModal(privacyModal, '#privacy');
    } else if (window.location.hash === '#terms') {
        openModal(termsModal, '#terms');
    }
});
