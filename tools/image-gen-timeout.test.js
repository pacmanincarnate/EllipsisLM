// Source-contract tests for the image-generation timeouts.
//
// Local engines may spend minutes loading a model before they produce any
// output, so ComfyUI and KoboldCPP/Krea use a long, configurable budget.
// Cloud providers have no model to load and should answer in seconds, so
// OpenRouter/NanoGPT use a separate, much shorter cloud timeout.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');
const mainJs = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'main.js'), 'utf8');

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

function extractMethods(bindingName, methodNames) {
    for (const block of inlineScripts(html)) {
        if (!block.js.includes(`const ${bindingName} = {`)) continue;
        const ast = acorn.parse(block.js, {
            ecmaVersion: 'latest',
            sourceType: block.sourceType,
            allowReturnOutsideFunction: true
        });
        const objectNode = findObjectExpression(ast, bindingName);
        if (!objectNode) continue;

        const sources = {};
        for (const prop of objectNode.properties) {
            if (!prop.key) continue;
            const name = prop.key.name || prop.key.value;
            if (methodNames.includes(name)) {
                sources[name] = block.js.slice(prop.start, prop.end);
            }
        }
        const missing = methodNames.filter(name => !sources[name]);
        if (missing.length) throw new Error(`${bindingName} is missing methods: ${missing.join(', ')}`);
        return sources;
    }
    throw new Error(`${bindingName} definition not found in index.html`);
}

const image = extractMethods('ImageGenerationService', [
    '_getImageGenTimeoutSeconds',
    '_getImageGenTimeoutMs',
    '_getCloudImageGenTimeoutSeconds',
    '_getCloudImageGenTimeoutMs',
    '_generateComfyUI',
    '_generateKoboldCPP',
    '_generateOpenRouter',
    '_generateNanoGPT',
    '_fetchWithRetry'
]);

// ── Local and cloud settings ──

test('local timeout setting defaults to 15 minutes', () => {
    assert.match(html, /imageGenTimeoutSeconds:\s*900/);
    assert.match(html, /'imageGenTimeoutSeconds'/);
    assert.match(image._getImageGenTimeoutSeconds, /imageGenTimeoutSeconds/);
    assert.match(image._getImageGenTimeoutSeconds, /Math\.min\(3600, Math\.max\(60/);
    assert.match(image._getImageGenTimeoutMs, /this\._getImageGenTimeoutSeconds\(\) \* 1000/);
});

test('cloud timeout is separate and defaults to 2 minutes', () => {
    assert.match(html, /cloudImageGenTimeoutSeconds:\s*120/);
    assert.match(html, /'cloudImageGenTimeoutSeconds'/);
    assert.match(image._getCloudImageGenTimeoutSeconds, /cloudImageGenTimeoutSeconds/);
    assert.match(image._getCloudImageGenTimeoutSeconds, /Math\.min\(600, Math\.max\(30/);
    assert.match(image._getCloudImageGenTimeoutMs, /this\._getCloudImageGenTimeoutSeconds\(\) \* 1000/);
});

test('both timeouts are exposed in the shared Image Generation settings', () => {
    assert.match(html, /id="image-gen-timeout"[^>]*data-setting-key="imageGenTimeoutSeconds"/);
    assert.match(html, /Local Image Generation Timeout \(seconds\)/);
    assert.match(html, /id="image-gen-cloud-timeout"[^>]*data-setting-key="cloudImageGenTimeoutSeconds"/);
    assert.match(html, /Cloud Image Generation Timeout \(seconds\)/);
    assert.match(html, /setListener\('image-gen-timeout', 'imageGenTimeoutSeconds'\)/);
    assert.match(html, /setListener\('image-gen-cloud-timeout', 'cloudImageGenTimeoutSeconds'\)/);
    assert.doesNotMatch(html, /image-gen-comfy-timeout/);
});

// ── ComfyUI ──

test('ComfyUI uses the local inactivity budget', () => {
    assert.match(image._generateComfyUI, /this\._getImageGenTimeoutSeconds\(\)/);
    assert.match(image._generateComfyUI, /let lastActivity = Date\.now\(\)/);
    assert.match(image._generateComfyUI, /const noteActivity = \(\) =>/);
    assert.match(image._generateComfyUI, /Date\.now\(\) - lastActivity < timeoutSeconds \* 1000/);
    assert.doesNotMatch(image._generateComfyUI, /180000/);
    assert.doesNotMatch(image._generateComfyUI, /_getCloudImageGenTimeout/);
});

test('ComfyUI queue activity keeps slow model loads alive', () => {
    assert.match(image._generateComfyUI, /\/queue/);
    assert.match(image._generateComfyUI, /queue_running/);
    assert.match(image._generateComfyUI, /queue_pending/);
    assert.match(image._generateComfyUI, /if \(stillQueued\) noteActivity\(\)/);
    assert.match(image._generateComfyUI, /timed out after \$\{timeoutSeconds\}s without progress/);
});

// ── KoboldCPP / Krea ──

test('KoboldCPP HTTP requests use the local timeout', () => {
    assert.match(image._generateKoboldCPP, /this\._getImageGenTimeoutMs\(\)/);
    assert.match(image._generateKoboldCPP, /signal:\s*AbortSignal\.timeout\(timeoutMs\)/);
    assert.match(image._generateKoboldCPP, /timeoutMs:\s*timeoutMs/);
    assert.match(image._generateKoboldCPP, /Increase the image generation timeout in Settings/);
    assert.doesNotMatch(image._generateKoboldCPP, /_getCloudImageGenTimeout/);
});

test('the Krea bridge receives and honours the local timeout', () => {
    assert.match(mainJs, /payload\.timeoutMs/);
    assert.match(mainJs, /while \(Date\.now\(\) - startTime < timeoutMs\)/);
    assert.match(mainJs, /timeout: timeoutMs/);
    assert.match(mainJs, /Increase the image generation timeout in Settings/);
    assert.doesNotMatch(mainJs, /timeout: 180000/);
    assert.doesNotMatch(mainJs, /const timeoutMs = 90000/);
});

// ── Cloud adapters ──

test('cloud adapters use the shorter cloud timeout, not the local one', () => {
    assert.match(image._fetchWithRetry, /timeoutMs = this\._getCloudImageGenTimeoutMs\(\)/);
    assert.match(image._fetchWithRetry, /AbortSignal\.timeout\(timeoutMs\)/);
    assert.match(image._fetchWithRetry, /Cloud image generation request timed out/);
    assert.doesNotMatch(image._fetchWithRetry, /_getImageGenTimeoutMs/);
    assert.match(image._generateOpenRouter, /_fetchWithRetry/);
    assert.match(image._generateOpenRouter, /this\._getCloudImageGenTimeoutMs\(\)/);
    assert.doesNotMatch(image._generateOpenRouter, /_getImageGenTimeoutMs/);
    assert.match(image._generateNanoGPT, /_fetchWithRetry/);
    assert.match(image._generateNanoGPT, /this\._getCloudImageGenTimeoutMs\(\)/);
    assert.doesNotMatch(image._generateNanoGPT, /_getImageGenTimeoutMs/);
});
