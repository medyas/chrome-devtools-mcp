/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';

import type {TestScenario} from '../eval_gemini.ts';

export const scenario: TestScenario = {
  serverArgs: ['--experimentalVision=true'],
  prompt: `Open <TEST_URL>. Take a snapshot of the page to locate the button labeled "CLICK ME" and read its uid from the snapshot. Then call the inspect_element tool on that uid with css set to 'matched' to retrieve its matched CSS rules. Finally, report the element's id, class, and one of its matched CSS rules.`,
  maxTurns: 4,
  htmlRoute: {
    path: '/inspect_element_test.html',
    htmlContent: `
      <!doctype html>
      <html>
        <head>
          <style>
            body { margin: 0; background: #ffffff; }
            .cta-button {
              background: #1a73e8;
              color: white;
              border: none;
              padding: 12px 24px;
              font-size: 16px;
              cursor: pointer;
            }
          </style>
        </head>
        <body>
          <button id="primary" class="cta-button">CLICK ME</button>
        </body>
      </html>
    `,
  },
  expectations: calls => {
    const visualCalls = calls.filter(
      c => c.name === 'take_snapshot' || c.name === 'take_screenshot',
    );
    assert.ok(
      visualCalls.length >= 1,
      'Expected at least one take_snapshot or take_screenshot call before inspecting the element',
    );

    const inspectCalls = calls.filter(c => c.name === 'inspect_element');
    assert.ok(
      inspectCalls.length >= 1,
      'Expected at least one inspect_element call',
    );

    for (const call of inspectCalls) {
      const uid = call.args.uid;
      assert.strictEqual(
        typeof uid,
        'string',
        'inspect_element must receive a string uid',
      );
      assert.ok(
        typeof uid === 'string' && uid.length > 0,
        'inspect_element uid must be a non-empty string',
      );
    }

    const matchedCalls = inspectCalls.filter(c => c.args.css === 'matched');
    assert.ok(
      matchedCalls.length >= 1,
      "Expected at least one inspect_element call with css: 'matched'",
    );
  },
};
