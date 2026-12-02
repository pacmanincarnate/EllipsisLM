// Source-contract tests for the ComfyUI generation timeout.
//
// A fixed three-minute cap failed first-time local runs because ComfyUI can
// spend several minutes loading checkpoints before it reports progress. The
// timeout is now an inactivity budget, configurable in Settings, and extended
// while the prompt remains queued/running.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');

function inlineScripts(source) {
    const blocks = [];
    const openRe = /<script(\s[^>]*)?>/g;
    let m;
    while ((m = openRe.exec(source)) !== null) {
        const attrs = m[1] || '';
        if (/\bsrc\s*=/i.test(attrs)) continue;
        const contentStart = openRe.lastIndex;
        const closeIdx = source.indexOf('</script>', contentStart);
        if (closeIdx === -1) continue;
        blocks.push({
            js: source.slice(contentStart, closeIdx),
            sourceType: /\btype\s*=\s*["']module["']/i.test(attrs) ? 'module' : 'script'
        });
        openRe.lastIndex = closeIdx + '</script>'.length;
    }
    return blocks;
}

function findObjectExpression(ast, bindingName) {
    const stack = [ast];
    while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node.type !== 'string') continue;
        if (
            node.type === 'VariableDeclarator' &&
            node.id && node.id.name === bindingName &&
            node.init && node.init.type === 'ObjectExpression'
        ) {
            return node.init;
        }
        for (const key of Object.keys(node)) {
            if (key === 'start' || key === 'end' || key === 'loc') continue;
            const value = node[key];
            if (Array.isArray(value)) {
                value.forEach(child => {
                    if (child && typeof child.type === 'string') stack.push(child);
                });
            } else if (value && typeof value.type === 'string') {
                stack.push(value);
            }
        }
    }
    return null;
}

function extractMethodSource(bindingName, methodName) {
    for (const block of inlineScripts(html)) {
        if (!block.js.includes(`const ${bindingName} = {`)) continue;
        const ast = acorn.parse(block.js, {
            ecmaVersion: 'latest',
            sourceType: block.sourceType,
            allowReturnOutsideFunction: true
        });
        const objectNode = findObjectExpression(ast, bindingName);
        if (!objectNode) continue;
        for (const prop of objectNode.properties) {
            if (!prop.key) continue;
            const name = prop.key.name || prop.key.value;
            if (name === methodName) return block.js.slice(prop.start, prop.end);
        }
    }
    throw new Error(`${bindingName}.${methodName} not found in index.html`);
}

const comfy = extractMethodSource('ImageGenerationService', '_generateComfyUI');

test('the ComfyUI timeout is configurable and defaults to 15 minutes', () => {
    assert.match(html, /comfyImageGenTimeout:\s*900/);
    assert.match(html, /comfyImageGenTimeout/);
    assert.match(comfy, /globalSettings\.comfyImageGenTimeout/);
    assert.match(comfy, /Math\.min\(3600, Math\.max\(60/);
});

test('the timeout is an inactivity budget extended by ComfyUI activity', () => {
    assert.match(comfy, /let lastActivity = Date\.now\(\)/);
    assert.match(comfy, /const noteActivity = \(\) =>/);
    assert.match(comfy, /ws\.onmessage = \(event\) => \{\s*noteActivity\(\)/);
    assert.match(comfy, /Date\.now\(\) - lastActivity < timeoutSeconds \* 1000/);
});

test('queued or running prompts keep the timeout alive while models load', () => {
    assert.match(comfy, /\/queue/);
    assert.match(comfy, /queue_running/);
    assert.match(comfy, /queue_pending/);
    assert.match(comfy, /if \(stillQueued\) noteActivity\(\)/);
});

test('the old fixed three-minute cap is gone and the error is actionable', () => {
    assert.doesNotMatch(comfy, /180000/);
    assert.match(comfy, /timed out after \$\{timeoutSeconds\}s without progress/);
    assert.match(comfy, /increase the ComfyUI generation timeout in Settings/);
});

test('the timeout is exposed in the ComfyUI settings UI', () => {
    assert.match(html, /id="image-gen-comfy-timeout"[^>]*data-setting-key="comfyImageGenTimeout"/);
    assert.match(html, /Generation Timeout \(seconds\)/);
    assert.match(html, /'comfyImageGenTimeout'/);
    assert.match(html, /setListener\('image-gen-comfy-timeout', 'comfyImageGenTimeout'\)/);
});
