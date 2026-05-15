/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {TextSnapshot} from '../../src/TextSnapshot.js';
import {inspectElement} from '../../src/tools/inspect.js';
import {html, withMcpContext} from '../utils.js';

describe('inspect_element', () => {
  it('returns a basic descriptor for a uid', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(
        html`<button
          id="x"
          class="btn primary"
          >Hi</button
        >`,
      );
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await inspectElement.handler(
        {
          params: {
            uid: '1_1',
            mode: 'auto',
            css: 'none',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      const output = response.responseLines.join('\n');
      assert.ok(output.includes('tag'), `missing 'tag': ${output}`);
      assert.ok(output.includes('button'), `missing 'button': ${output}`);
      assert.ok(output.includes('id'), `missing 'id': ${output}`);
      assert.ok(output.includes('`x`'), `missing '\`x\`': ${output}`);
      assert.ok(
        output.includes('btn primary'),
        `missing 'btn primary': ${output}`,
      );
      assert.ok(output.includes('Hi'), `missing 'Hi': ${output}`);
      assert.ok(output.includes('#x'), `missing '#x': ${output}`);
    });
  });

  it('selector-only mode returns single selector line', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(
        html`<button
          id="x"
          class="btn primary"
          >Hi</button
        >`,
      );
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await inspectElement.handler(
        {
          params: {
            uid: '1_1',
            mode: 'selector-only',
            css: 'none',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      assert.strictEqual(response.responseLines.length, 1);
      const line = response.responseLines[0];
      assert.ok(line.includes('#x'), `missing '#x': ${line}`);
      assert.ok(!line.includes('##'), `unexpected '##': ${line}`);
      assert.ok(!line.startsWith('-'), `unexpected leading '-': ${line}`);
    });
  });

  it('raw mode wraps outerHTML in a fenced block', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(
        html`<button
          id="x"
          class="btn primary"
          >Hi</button
        >`,
      );
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await inspectElement.handler(
        {
          params: {
            uid: '1_1',
            mode: 'raw',
            css: 'none',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      const output = response.responseLines.join('\n');
      assert.ok(output.includes('```html'), `missing '\`\`\`html': ${output}`);
      assert.ok(output.includes('<button'), `missing '<button': ${output}`);
      assert.ok(output.includes('Hi'), `missing 'Hi': ${output}`);
    });
  });

  it('raw mode with > 50KB element falls back to temp file', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(html`<div>${'x'.repeat(60_000)}</div>`);
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await inspectElement.handler(
        {
          params: {
            uid: '1_1',
            mode: 'raw',
            css: 'none',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      const output = response.responseLines.join('\n');
      assert.match(output, /full content saved to /);
    });
  });

  it('computed-visual CSS', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(
        html`<button style="color: rgb(255, 0, 0); font-weight: 700;"
          >x</button
        >`,
      );
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await inspectElement.handler(
        {
          params: {
            uid: '1_1',
            mode: 'auto',
            css: 'computed-visual',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      const output = response.responseLines.join('\n');
      assert.ok(
        output.includes('### CSS (computed-visual)'),
        `missing '### CSS (computed-visual)': ${output}`,
      );
      assert.ok(output.includes('color'), `missing 'color': ${output}`);
      assert.ok(
        output.includes('font-weight'),
        `missing 'font-weight': ${output}`,
      );
    });
  });

  it('matched CSS rules', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(
        html`<style>
            .foo {
              color: blue;
            }
          </style>
          <button class="foo">x</button>`,
      );
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      const buttonNode = [...mcpPage.textSnapshot.idToNode.values()].find(
        n => n.role === 'button',
      );
      assert.ok(buttonNode);
      await inspectElement.handler(
        {
          params: {
            uid: buttonNode.id,
            mode: 'auto',
            css: 'matched',
          },
          page: mcpPage,
        },
        response,
        context,
      );
      const output = response.responseLines.join('\n');
      assert.ok(
        output.includes('### CSS (matched)'),
        `missing '### CSS (matched)': ${output}`,
      );
      assert.ok(output.includes('.foo'), `missing '.foo': ${output}`);
    });
  });

  it('throws when uid is not in the snapshot', async () => {
    await withMcpContext(async (response, context) => {
      const page = context.getSelectedPptrPage();
      await page.setContent(html`<button>x</button>`);
      const mcpPage = context.getSelectedMcpPage();
      mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
      await assert.rejects(
        inspectElement.handler(
          {
            params: {
              uid: '9_99',
              mode: 'auto',
              css: 'none',
            },
            page: mcpPage,
          },
          response,
          context,
        ),
        /not found/,
      );
    });
  });

  it('filePath saves full descriptor JSON', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inspect-test-'));
    const filePath = path.join(tmpDir, 'descriptor.json');
    try {
      await withMcpContext(async (response, context) => {
        const page = context.getSelectedPptrPage();
        await page.setContent(
          html`<button
            id="x"
            class="btn primary"
            >Hi</button
          >`,
        );
        const mcpPage = context.getSelectedMcpPage();
        mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
        await inspectElement.handler(
          {
            params: {
              uid: '1_1',
              mode: 'auto',
              css: 'none',
              filePath,
            },
            page: mcpPage,
          },
          response,
          context,
        );
        await fs.access(filePath);
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        assert.ok(
          parsed.descriptor && typeof parsed.descriptor === 'object',
          `expected descriptor object: ${raw}`,
        );
      });
    } finally {
      await fs.rm(tmpDir, {recursive: true, force: true});
    }
  });
});
