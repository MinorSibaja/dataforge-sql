importScripts('https://cdnjs.cloudflare.com/ajax/libs/PapaParse/5.4.1/papaparse.min.js');

let engine = 'postgresql';
let tableName = 'imported_data';
let batchSize = 5000;
let includeDDL = true;
let emptyAsNull = true;

let headers = [];
let columnTypes = []; // "BOOLEAN", "INTEGER", "BIGINT", "NUMERIC", "TIMESTAMP", "VARCHAR"
let isFirstChunk = true;
let rowsProcessed = 0;

// Accumulators for the first 1000 rows to infer types
let inferenceBuffer = [];
let inferenceLimit = 1000;
let ddlWritten = false;
let previewSent = false;

// Chunk batching
let currentBatch = [];
let currentBatchCount = 0;

function inferType(val) {
    if (val === null || val === undefined || val.trim() === "") return "NULL";
    if (/^(true|false|1|0|t|f|y|yes|no)$/i.test(val.trim())) return "BOOLEAN";
    if (/^-?\d+$/.test(val.trim())) {
        try {
            const n = BigInt(val.trim());
            if (n >= -2147483648n && n <= 2147483647n) return "INTEGER";
            return "BIGINT";
        } catch (e) { return "VARCHAR"; }
    }
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(val.trim())) return "NUMERIC";
    if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(val.trim())) return "TIMESTAMP";
    return "VARCHAR";
}

function resolveTypeHierarchy(current, incoming) {
    if (incoming === "NULL") return current;
    if (current === "NULL") return incoming;
    const hierarchy = { "VARCHAR": 6, "TIMESTAMP": 5, "NUMERIC": 4, "BIGINT": 3, "INTEGER": 2, "BOOLEAN": 1 };
    const cLvl = hierarchy[current] || 6;
    const iLvl = hierarchy[incoming] || 6;
    return cLvl >= iLvl ? current : incoming;
}

function sanitizeHeader(header, index) {
    let clean = header.replace(/[^a-zA-Z0-9_]/g, '');
    if (!clean || clean.match(/^\d/)) clean = "col_" + (index + 1) + (clean ? "_" + clean : "");
    return clean;
}

function quoteIdent(ident) {
    if (engine === 'mysql') return '`' + ident + '`';
    if (engine === 'sqlserver') return '[' + ident + ']';
    return '"' + ident + '"';
}

function escapeValue(val, type) {
    if (val === null || val === undefined || val.trim() === "") {
        if (type !== "VARCHAR" || emptyAsNull) return "NULL";
        return "''";
    }

    // CSV Injection mitigation (Fixed to avoid corrupting phone numbers)
    if (/^=/.test(val)) val = "'" + val;

    if (engine === 'postgresql') {
        val = val.replace(/\0/g, ''); // strip null bytes
        return "'" + val.replace(/'/g, "''") + "'";
    }
    if (engine === 'mysql') {
        return "'" + val.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
    }
    if (engine === 'sqlserver' || engine === 'sqlite') {
        return "'" + val.replace(/'/g, "''") + "'";
    }
    return "'" + val + "'";
}

function generateDDL() {
    let sql = `CREATE TABLE ${quoteIdent(tableName)} (\n`;
    let cols = [];
    for (let i = 0; i < headers.length; i++) {
        let dbType = columnTypes[i] || "VARCHAR(255)";
        if (dbType === "VARCHAR") dbType = (engine === 'mysql' || engine === 'postgresql') ? "TEXT" : "VARCHAR(MAX)";
        if (dbType === "VARCHAR(MAX)" && engine === 'sqlite') dbType = "TEXT";
        if (dbType === "BOOLEAN" && engine === 'sqlserver') dbType = "BIT";
        cols.push(`    ${quoteIdent(headers[i])} ${dbType}`);
    }
    sql += cols.join(",\n") + "\n);\n\n";
    return sql;
}

function formatRowSQL(row, types, applyWidening) {
    let vals = [];
    for (let j = 0; j < headers.length; j++) {
        let val = row[j] !== undefined ? row[j] : "";

        if (applyWidening) {
            let expected = types[j];
            if (expected !== "VARCHAR") {
                let actual = inferType(val);
                if (actual !== "NULL" && resolveTypeHierarchy(expected, actual) !== expected) {
                    types[j] = "VARCHAR";
                }
            }
        }

        if (types[j] === "BOOLEAN") {
            if (val.trim() === "") vals.push("NULL");
            else {
                let isTrue = /^(true|1|t|y|yes)$/i.test(val.trim());
                if (engine === 'postgresql') vals.push(isTrue ? "TRUE" : "FALSE");
                else vals.push(isTrue ? "1" : "0");
            }
        } else if (types[j] === "INTEGER" || types[j] === "BIGINT" || types[j] === "NUMERIC") {
            if (val.trim() === "") vals.push("NULL");
            else vals.push(val.trim());
        } else {
            vals.push(escapeValue(val, types[j]));
        }
    }
    return vals.join(', ');
}

function generatePreviewBlock(rowsBuffer) {
    let pSql = includeDDL ? generateDDL() : "";
    if (rowsBuffer.length > 0) {
        pSql += `INSERT INTO ${quoteIdent(tableName)} (${headers.map(quoteIdent).join(', ')}) VALUES \n`;
        let pVals = [];
        let rowLimit = Math.min(50, rowsBuffer.length);
        for (let i = 0; i < rowLimit; i++) {
            pVals.push(`    (${formatRowSQL(rowsBuffer[i], columnTypes, false)})`);
        }
        pSql += pVals.join(",\n") + ";\n";
    }
    return pSql;
}

function flushBatch() {
    if (currentBatch.length === 0) return;
    let sql = `INSERT INTO ${quoteIdent(tableName)} (${headers.map(quoteIdent).join(', ')}) VALUES \n`;
    let rows = [];
    for (let i = 0; i < currentBatch.length; i++) {
        rows.push(`    (${formatRowSQL(currentBatch[i], columnTypes, true)})`);
    }
    sql += rows.join(",\n") + ";\n\n";

    postMessage({ type: 'chunk', sql: sql });
    currentBatch = [];
    currentBatchCount = 0;
}

function finalizeInference() {
    for (let k = 0; k < columnTypes.length; k++) {
        if (columnTypes[k] === "NULL") columnTypes[k] = "VARCHAR";
    }

    if (!previewSent) {
        postMessage({ type: 'preview', sql: generatePreviewBlock(inferenceBuffer) });
        previewSent = true;
    }

    if (includeDDL) {
        postMessage({ type: 'chunk', sql: generateDDL() });
    }
    ddlWritten = true;
}

self.onmessage = function(e) {
    const data = e.data;
    if (data.type === 'start') {
        engine = data.engine;
        tableName = data.tableName;
        batchSize = data.batchSize;
        includeDDL = data.includeDDL;
        emptyAsNull = data.emptyAsNull;

        if (engine === 'sqlserver' && batchSize > 1000) batchSize = 1000;

        Papa.parse(data.file, {
            delimiter: data.file.name.toLowerCase().endsWith('.tsv') ? '\t' : '',
            chunkSize: 1024 * 1024 * 4, // 4MB
            skipEmptyLines: true,
            chunk: function(results, parser) {
                let dataRows = results.data;
                if (!dataRows || dataRows.length === 0) return;

                let startIndex = 0;
                if (rowsProcessed === 0) {
                    let seen = new Set();
                    headers = dataRows[0].map((h, i) => {
                        let base = sanitizeHeader(h, i);
                        let finalH = base;
                        let counter = 2;
                        while (seen.has(finalH.toLowerCase())) {
                            finalH = base + "_" + counter;
                            counter++;
                        }
                        seen.add(finalH.toLowerCase());
                        return finalH;
                    });
                    columnTypes = new Array(headers.length).fill("NULL");
                    startIndex = 1; // skip header
                }

                for (let i = startIndex; i < dataRows.length; i++) {
                    let row = dataRows[i];
                    if (row.length < headers.length) continue;

                    rowsProcessed++;

                    if (!ddlWritten && inferenceBuffer.length < inferenceLimit) {
                        inferenceBuffer.push(row);
                        for (let j = 0; j < headers.length; j++) {
                            let t = inferType(row[j]);
                            columnTypes[j] = resolveTypeHierarchy(columnTypes[j], t);
                        }

                        if (inferenceBuffer.length === inferenceLimit) {
                            finalizeInference();
                            for (let r of inferenceBuffer) {
                                currentBatch.push(r);
                                currentBatchCount++;
                                if (currentBatchCount >= batchSize) flushBatch();
                            }
                            inferenceBuffer = [];
                        }
                    } else {
                        currentBatch.push(row);
                        currentBatchCount++;
                        if (currentBatchCount >= batchSize) flushBatch();
                    }
                }

                let bytes = 0;
                if (data.file.size) bytes = results.meta.cursor || 0;
                postMessage({ type: 'progress', rows: rowsProcessed, bytes: bytes, totalBytes: data.file.size });

                dataRows = null;
                results = null;
            },
            complete: function() {
                if (!ddlWritten && inferenceBuffer.length > 0) {
                    finalizeInference();
                    for (let r of inferenceBuffer) {
                        currentBatch.push(r);
                        currentBatchCount++;
                        if (currentBatchCount >= batchSize) flushBatch();
                    }
                    inferenceBuffer = [];
                }

                flushBatch();
                postMessage({ type: 'done', rows: rowsProcessed });
            },
            error: function(err) {
                postMessage({ type: 'error', error: err });
            }
        });
    }
};
