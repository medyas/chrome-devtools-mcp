/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {logger} from '../logger.js';
import {zod} from '../third_party/index.js';
import type {CDPSession, Protocol} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import type {Context, ContextPage, Response} from './ToolDefinition.js';
import {definePageTool} from './ToolDefinition.js';

interface ChildSummary {
  tag: string;
  id: string;
  classList: string[];
  text: string;
  role: string | undefined;
  href: string | undefined;
}

interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ElementDescriptor {
  found: true;
  tag: string;
  id: string;
  classList: string[];
  attributes: Record<string, string>;
  text: string;
  boundingBox: BoundingBox;
  role: string | undefined;
  selector: string;
  outerHTML: string;
  children: ChildSummary[];
  childrenOmitted: number;
  inOpenShadow: boolean;
  frameOrigin: string;
  computedStyle?: Record<string, string>;
}

interface MatchedRuleProperty {
  name: string;
  value: string;
  important: boolean;
}

interface MatchedRule {
  selector: string;
  origin: string;
  properties: MatchedRuleProperty[];
}

type CssMode = 'none' | 'matched' | 'computed-visual' | 'computed-full';
type OutputMode = 'auto' | 'schema' | 'raw' | 'selector-only';

const COMPUTED_VISUAL_PROPERTIES: readonly string[] = [
  'display',
  'position',
  'width',
  'height',
  'top',
  'right',
  'bottom',
  'left',
  'color',
  'background-color',
  'background-image',
  'font-size',
  'font-weight',
  'line-height',
  'text-align',
  'opacity',
  'visibility',
  'z-index',
  'border',
  'border-radius',
  'padding',
  'margin',
  'flex',
  'flex-direction',
  'justify-content',
  'align-items',
  'gap',
  'grid-template-columns',
  'grid-template-rows',
  'overflow',
  'transform',
  'cursor',
  'pointer-events',
];

const RAW_OUTPUT_HTML_LIMIT = 50_000;
const MATCHED_RULES_CAP = 30;

interface InPageOptions {
  cssMode: CssMode;
  computedVisualProperties: readonly string[];
}

/**
 * In-page descriptor builder. Self-contained: must not reference any closure
 * variables since it is shipped to the page via Page.evaluate(). Receives the
 * already-resolved Element as the first argument (puppeteer deserializes the
 * ElementHandle), so no hit-testing is needed.
 */
function buildElementDescriptorInPage(
  hit: Element,
  options: InPageOptions,
): ElementDescriptor {
  const REACT_VUE_ATTR_DENY =
    /^(data-react-|data-v-|__reactFiber|__reactProps|__reactInternalInstance)/i;
  const ATTR_VALUE_LIMIT = 500;
  const TEXT_LIMIT = 200;
  const CHILD_TEXT_LIMIT = 40;
  const MAX_CHILDREN = 12;

  function roundTenth(value: number): number {
    return Math.round(value * 10) / 10;
  }

  function safeAttr(value: string | null): string {
    if (value === null) {
      return '';
    }
    if (value.length > ATTR_VALUE_LIMIT) {
      return value.slice(0, ATTR_VALUE_LIMIT) + '…';
    }
    return value;
  }

  function collectAttributes(el: Element): Record<string, string> {
    const out: Record<string, string> = {};
    for (const attr of Array.from(el.attributes)) {
      if (REACT_VUE_ATTR_DENY.test(attr.name)) {
        continue;
      }
      if (attr.name === 'style' && attr.value.length > ATTR_VALUE_LIMIT) {
        continue;
      }
      out[attr.name] = safeAttr(attr.value);
    }
    return out;
  }

  function summarizeChildren(el: Element): {
    children: ChildSummary[];
    childrenOmitted: number;
  } {
    const all = Array.from(el.children);
    const slice = all.slice(0, MAX_CHILDREN);
    const children: ChildSummary[] = [];
    for (const child of slice) {
      const text = (child.textContent ?? '').trim().slice(0, CHILD_TEXT_LIMIT);
      const classList: string[] = [];
      for (const c of Array.from(child.classList)) {
        classList.push(c);
      }
      const role = child.getAttribute('role') ?? undefined;
      const href =
        child instanceof HTMLAnchorElement
          ? child.href || undefined
          : undefined;
      children.push({
        tag: child.nodeName.toLowerCase(),
        id: child.id ?? '',
        classList,
        text,
        role,
        href,
      });
    }
    return {
      children,
      childrenOmitted:
        all.length > MAX_CHILDREN ? all.length - MAX_CHILDREN : 0,
    };
  }

  function isValidIdentClass(cls: string): boolean {
    return /^[a-zA-Z_][\w-]*$/.test(cls);
  }

  function cssEscape(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return value.replace(/[^\w-]/g, ch => '\\' + ch);
  }

  function siblingsOfSameTag(el: Element): Element[] {
    const parent = el.parentElement;
    if (!parent) {
      return [el];
    }
    const out: Element[] = [];
    for (const sibling of Array.from(parent.children)) {
      if (sibling.nodeName === el.nodeName) {
        out.push(sibling);
      }
    }
    return out;
  }

  function buildSelectorPart(el: Element): string {
    let selector = el.nodeName.toLowerCase();
    if (el.id) {
      return selector + '#' + cssEscape(el.id);
    }
    const sameTag = siblingsOfSameTag(el);
    if (sameTag.length > 1) {
      const idx = sameTag.indexOf(el) + 1;
      selector += ':nth-of-type(' + idx + ')';
    } else if (el.classList.length > 0) {
      const classes: string[] = [];
      for (const c of Array.from(el.classList)) {
        if (isValidIdentClass(c) && classes.length < 2) {
          classes.push('.' + cssEscape(c));
        }
      }
      if (classes.length > 0) {
        selector += classes.join('');
      }
    }
    return selector;
  }

  function cssPath(el: Element): string {
    const path: string[] = [];
    let current: Element | null = el;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      if (current.id) {
        const idSelector =
          current.nodeName.toLowerCase() + '#' + cssEscape(current.id);
        path.unshift(idSelector);
        const ownerDoc = current.ownerDocument;
        if (
          ownerDoc &&
          ownerDoc.querySelectorAll('#' + cssEscape(current.id)).length === 1
        ) {
          break;
        }
        current = current.parentElement;
        continue;
      }
      path.unshift(buildSelectorPart(current));
      current = current.parentElement;
    }
    const candidate = path.join(' > ');
    const ownerDoc = el.ownerDocument;
    if (ownerDoc) {
      try {
        if (ownerDoc.querySelectorAll(candidate).length === 1) {
          return candidate;
        }
      } catch {
        // Selector failed to parse; fall through to nth-of-type chain.
      }
    }
    const fallback: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      let part = cur.nodeName.toLowerCase();
      const sameTag = siblingsOfSameTag(cur);
      if (sameTag.length > 1) {
        part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      fallback.unshift(part);
      cur = cur.parentElement;
    }
    return fallback.join(' > ');
  }

  function collectComputedStyle(
    el: Element,
    mode: CssMode,
    visualProps: readonly string[],
  ): Record<string, string> | undefined {
    if (mode !== 'computed-visual' && mode !== 'computed-full') {
      return undefined;
    }
    const computed = window.getComputedStyle(el);
    const out: Record<string, string> = {};
    if (mode === 'computed-visual') {
      for (const prop of visualProps) {
        const value = computed.getPropertyValue(prop);
        if (value) {
          out[prop] = value;
        }
      }
      return out;
    }
    for (let i = 0; i < computed.length; i++) {
      const prop = computed.item(i);
      if (!prop) {
        continue;
      }
      out[prop] = computed.getPropertyValue(prop);
    }
    return out;
  }

  const rootNode = hit.getRootNode();
  const inOpenShadow =
    rootNode !== hit.ownerDocument && rootNode instanceof ShadowRoot;

  let frameOrigin = '';
  try {
    const ownerDoc = hit.ownerDocument;
    frameOrigin = ownerDoc?.defaultView?.location.origin ?? '';
  } catch {
    frameOrigin = '';
  }

  const rect = hit.getBoundingClientRect();
  const text = (hit.textContent ?? '').trim().slice(0, TEXT_LIMIT);
  const classList: string[] = [];
  for (const c of Array.from(hit.classList)) {
    classList.push(c);
  }
  const role = hit.getAttribute('role') ?? undefined;
  const summary = summarizeChildren(hit);
  const descriptor: ElementDescriptor = {
    found: true,
    tag: hit.nodeName.toLowerCase(),
    id: hit.id ?? '',
    classList,
    attributes: collectAttributes(hit),
    text,
    boundingBox: {
      x: roundTenth(rect.x),
      y: roundTenth(rect.y),
      width: roundTenth(rect.width),
      height: roundTenth(rect.height),
    },
    role,
    selector: cssPath(hit),
    outerHTML: hit.outerHTML,
    children: summary.children,
    childrenOmitted: summary.childrenOmitted,
    inOpenShadow,
    frameOrigin,
    computedStyle: collectComputedStyle(
      hit,
      options.cssMode,
      options.computedVisualProperties,
    ),
  };
  return descriptor;
}

function buildMatchedRulesSummary(
  matched: Protocol.CSS.GetMatchedStylesForNodeResponse,
): MatchedRule[] {
  const rules: MatchedRule[] = [];
  const inline = matched.inlineStyle;
  if (inline) {
    const properties: MatchedRuleProperty[] = [];
    for (const prop of inline.cssProperties) {
      if (prop.disabled || prop.implicit) {
        continue;
      }
      if (!prop.value) {
        continue;
      }
      properties.push({
        name: prop.name,
        value: prop.value,
        important: prop.important === true,
      });
    }
    if (properties.length > 0) {
      rules.push({
        selector: '[style attribute]',
        origin: 'inline',
        properties,
      });
    }
  }
  const matchedRules = matched.matchedCSSRules ?? [];
  // Most-specific rules tend to appear last; iterate in reverse to bias toward
  // the rules likely affecting the rendered element.
  for (const ruleMatch of matchedRules.slice().reverse()) {
    if (rules.length >= MATCHED_RULES_CAP) {
      break;
    }
    const rule = ruleMatch.rule;
    if (rule.origin !== 'regular') {
      continue;
    }
    const properties: MatchedRuleProperty[] = [];
    for (const prop of rule.style.cssProperties) {
      if (prop.disabled || prop.implicit) {
        continue;
      }
      if (!prop.value) {
        continue;
      }
      properties.push({
        name: prop.name,
        value: prop.value,
        important: prop.important === true,
      });
    }
    if (properties.length === 0) {
      continue;
    }
    rules.push({
      selector: rule.selectorList.text,
      origin: rule.origin,
      properties,
    });
  }
  if (rules.length === 0) {
    // No author-origin rules. Surface UA rules as a fallback signal.
    for (const ruleMatch of matchedRules) {
      if (rules.length >= MATCHED_RULES_CAP) {
        break;
      }
      const rule = ruleMatch.rule;
      if (rule.origin !== 'user-agent') {
        continue;
      }
      const properties: MatchedRuleProperty[] = [];
      for (const prop of rule.style.cssProperties) {
        if (prop.disabled || prop.implicit) {
          continue;
        }
        if (!prop.value) {
          continue;
        }
        properties.push({
          name: prop.name,
          value: prop.value,
          important: prop.important === true,
        });
      }
      if (properties.length === 0) {
        continue;
      }
      rules.push({
        selector: rule.selectorList.text,
        origin: rule.origin,
        properties,
      });
    }
  }
  return rules;
}

function formatBoundingBox(box: BoundingBox): string {
  return `x=${box.x} y=${box.y} w=${box.width} h=${box.height}`;
}

function formatAttributesLine(attrs: Record<string, string>): string {
  const entries = Object.entries(attrs);
  if (entries.length === 0) {
    return '';
  }
  const formatted: string[] = [];
  for (const [key, value] of entries) {
    formatted.push(`${key}=${value}`);
  }
  return formatted.join(', ');
}

function appendSchemaSummary(
  response: Response,
  descriptor: ElementDescriptor,
  uid: string,
): void {
  response.appendResponseLine(`## Element ${uid}`);
  response.appendResponseLine('');
  response.appendResponseLine(`- **tag**: \`${descriptor.tag}\``);
  if (descriptor.id) {
    response.appendResponseLine(`- **id**: \`${descriptor.id}\``);
  }
  if (descriptor.classList.length > 0) {
    response.appendResponseLine(
      `- **class**: ${descriptor.classList.join(' ')}`,
    );
  }
  response.appendResponseLine(`- **selector**: \`${descriptor.selector}\``);
  if (descriptor.role) {
    response.appendResponseLine(`- **role**: ${descriptor.role}`);
  }
  if (descriptor.text) {
    response.appendResponseLine(`- **text**: "${descriptor.text}"`);
  }
  response.appendResponseLine(
    `- **bbox**: ${formatBoundingBox(descriptor.boundingBox)}`,
  );
  const attrs = formatAttributesLine(descriptor.attributes);
  if (attrs) {
    response.appendResponseLine(`- **attrs**: ${attrs}`);
  }
  const flags = [
    `inOpenShadow=${descriptor.inOpenShadow}`,
    `frameOrigin=${descriptor.frameOrigin || '(unknown)'}`,
  ];
  response.appendResponseLine(`- **flags**: ${flags.join(', ')}`);

  const totalChildren = descriptor.children.length + descriptor.childrenOmitted;
  if (totalChildren > 0) {
    response.appendResponseLine('');
    response.appendResponseLine(
      `### Children (${descriptor.children.length} of ${totalChildren})`,
    );
    for (const child of descriptor.children) {
      const classPart =
        child.classList.length > 0 ? '.' + child.classList.join('.') : '';
      const idPart = child.id ? `#${child.id}` : '';
      const text = child.text ? ` "${child.text}"` : '';
      response.appendResponseLine(
        `- \`${child.tag}${idPart}${classPart}\`${text}`,
      );
    }
    if (descriptor.childrenOmitted > 0) {
      response.appendResponseLine(
        `- … (${descriptor.childrenOmitted} more children omitted)`,
      );
    }
  }
}

function appendComputedCss(
  response: Response,
  descriptor: ElementDescriptor,
  cssMode: CssMode,
  outputMode: OutputMode,
  filePath: string | undefined,
): void {
  if (
    !descriptor.computedStyle ||
    (cssMode !== 'computed-visual' && cssMode !== 'computed-full')
  ) {
    return;
  }
  response.appendResponseLine('');
  response.appendResponseLine(`### CSS (${cssMode})`);
  if (cssMode === 'computed-visual') {
    const lines: string[] = [];
    for (const prop of COMPUTED_VISUAL_PROPERTIES) {
      const value = descriptor.computedStyle[prop];
      if (value !== undefined && value !== '') {
        lines.push(`${prop}: ${value}`);
      }
    }
    response.appendResponseLine(lines.join(' | '));
    return;
  }
  const entries = Object.entries(descriptor.computedStyle);
  if (outputMode === 'raw') {
    for (const [name, value] of entries) {
      response.appendResponseLine(`${name}: ${value}`);
    }
    return;
  }
  if (filePath) {
    response.appendResponseLine(
      `Full computed style (${entries.length} properties) saved to ${filePath}.`,
    );
    return;
  }
  // The handler enforces filePath when cssMode==='computed-full'; this branch
  // is unreachable, but emit a defensive summary in case the invariant breaks.
  response.appendResponseLine(
    `Full computed style (${entries.length} properties) — pass filePath to persist.`,
  );
}

function appendMatchedRules(
  response: Response,
  rules: MatchedRule[] | undefined,
): void {
  if (!rules || rules.length === 0) {
    return;
  }
  response.appendResponseLine('');
  response.appendResponseLine('### CSS (matched)');
  for (const rule of rules) {
    const props: string[] = [];
    for (const prop of rule.properties) {
      props.push(
        `${prop.name}: ${prop.value}${prop.important ? ' !important' : ''}`,
      );
    }
    response.appendResponseLine(
      `- \`${rule.selector}\` (${rule.origin}) → ${props.join('; ')}`,
    );
  }
}

async function maybeWriteRawHtml(
  response: Response,
  context: Context,
  outerHTML: string,
  uid: string,
): Promise<void> {
  if (outerHTML.length > RAW_OUTPUT_HTML_LIMIT) {
    const buffer = new TextEncoder().encode(outerHTML);
    const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const {filepath} = await context.saveTemporaryFile(
      buffer,
      `element_${safeUid}.html`,
    );
    response.appendResponseLine('');
    response.appendResponseLine('```html');
    response.appendResponseLine(outerHTML.slice(0, RAW_OUTPUT_HTML_LIMIT));
    response.appendResponseLine('```');
    response.appendResponseLine(
      `(outerHTML truncated; full content saved to ${filepath})`,
    );
    return;
  }
  response.appendResponseLine('');
  response.appendResponseLine('```html');
  response.appendResponseLine(outerHTML);
  response.appendResponseLine('```');
}

async function maybeSaveFullDescriptor(
  response: Response,
  context: Context,
  descriptor: ElementDescriptor,
  matchedRules: MatchedRule[] | undefined,
  filePath: string | undefined,
): Promise<void> {
  if (!filePath) {
    return;
  }
  context.validatePath(filePath);
  const payload = {
    descriptor,
    matchedRules: matchedRules ?? [],
  };
  const buffer = new TextEncoder().encode(JSON.stringify(payload, null, 2));
  const {filename} = await context.saveFile(buffer, filePath, '.json');
  response.appendResponseLine('');
  response.appendResponseLine(`Saved full element descriptor to ${filename}.`);
}

async function fetchMatchedRulesViaCdp(
  page: ContextPage,
  backendNodeId: number,
): Promise<MatchedRule[]> {
  const cdp: CDPSession = await page.pptrPage.createCDPSession();
  try {
    await Promise.all([cdp.send('DOM.enable'), cdp.send('CSS.enable')]);
    await cdp.send('DOM.getDocument', {depth: -1, pierce: true});

    let nodeId: Protocol.DOM.NodeId | undefined;
    try {
      const pushed = await cdp.send('DOM.pushNodesByBackendIdsToFrontend', {
        backendNodeIds: [backendNodeId],
      });
      nodeId = pushed.nodeIds[0];
    } catch (error) {
      logger('DOM.pushNodesByBackendIdsToFrontend failed', error);
      return [];
    }
    if (!nodeId) {
      return [];
    }

    let matchedRes: Protocol.CSS.GetMatchedStylesForNodeResponse | undefined;
    try {
      matchedRes = await cdp.send('CSS.getMatchedStylesForNode', {nodeId});
    } catch (error) {
      logger('CSS.getMatchedStylesForNode failed', error);
      matchedRes = undefined;
    }

    return matchedRes ? buildMatchedRulesSummary(matchedRes) : [];
  } finally {
    try {
      await cdp.detach();
    } catch (error) {
      logger('Failed to detach CDP session for inspect_element', error);
    }
  }
}

export const inspectElement = definePageTool({
  name: 'inspect_element',
  description: `Returns a structured descriptor (tag, id, class, attributes, bbox, role, children, computed CSS selector, and optionally outerHTML / matched CSS rules / computed style) for the element identified by uid. Companion to get_element_at and take_snapshot: feed it a uid from either, get a DevTools-style readout. Output modes: 'auto'/'schema' (compact markdown), 'raw' (includes fenced outerHTML, truncated at 50KB with temp-file fallback), 'selector-only' (single line CSS selector). CSS modes: 'matched' (author rules from cascade via CDP), 'computed-visual' (curated subset of ~30 visually relevant properties), 'computed-full' (every computed property — requires filePath to persist). Pass filePath to persist the full descriptor as JSON.`,
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
    conditions: ['experimentalVision'],
  },
  schema: {
    uid: zod
      .string()
      .describe(
        'The uid of an element on the page from the page content snapshot or returned by get_element_at.',
      ),
    mode: zod
      .enum(['auto', 'schema', 'raw', 'selector-only'])
      .default('auto')
      .describe(
        'Output detail level. auto/schema = compact markdown descriptor. raw = include the full outerHTML in a fenced block (truncated at 50KB, with the full body saved to a temp file). selector-only = a single CSS selector line.',
      ),
    css: zod
      .enum(['none', 'matched', 'computed-visual', 'computed-full'])
      .default('none')
      .describe(
        'CSS data to include. matched = author rules from cascade (uses CDP). computed-visual = ~30 visually relevant computed properties. computed-full = every computed property (saved to file when large).',
      ),
    filePath: zod
      .string()
      .optional()
      .describe(
        'If set, writes the full descriptor (raw outerHTML + full computed CSS + matched rules) to this path as JSON and returns a summary in the response.',
      ),
  },
  blockedByDialog: true,
  handler: async (request, response, context) => {
    const uid = request.params.uid;
    const mode: OutputMode = request.params.mode;
    const cssMode: CssMode = request.params.css;
    const filePath = request.params.filePath;

    if (cssMode === 'computed-full' && !filePath) {
      throw new Error(
        "css='computed-full' requires filePath to be set. The full computed style set (~340 properties) " +
          'is too large to embed inline. Either pass a filePath to save the descriptor, or use ' +
          "css='computed-visual' for the curated subset.",
      );
    }

    if (filePath) {
      context.validatePath(filePath);
    }

    const handle = await request.page.getElementByUid(uid);
    let descriptor: ElementDescriptor;
    let matchedRules: MatchedRule[] = [];

    try {
      const inPageOptions: InPageOptions = {
        cssMode,
        computedVisualProperties: COMPUTED_VISUAL_PROPERTIES,
      };
      descriptor = await request.page.pptrPage.evaluate(
        buildElementDescriptorInPage,
        handle,
        inPageOptions,
      );

      if (cssMode === 'matched') {
        const backendNodeId = await handle.backendNodeId();
        if (backendNodeId) {
          matchedRules = await fetchMatchedRulesViaCdp(
            request.page,
            backendNodeId,
          );
        }
      }
    } finally {
      void handle.dispose();
    }

    if (mode === 'selector-only') {
      response.appendResponseLine(descriptor.selector);
      await maybeSaveFullDescriptor(
        response,
        context,
        descriptor,
        matchedRules.length > 0 ? matchedRules : undefined,
        filePath,
      );
      return;
    }

    appendSchemaSummary(response, descriptor, uid);
    appendComputedCss(response, descriptor, cssMode, mode, filePath);
    if (cssMode === 'matched') {
      appendMatchedRules(
        response,
        matchedRules.length > 0 ? matchedRules : undefined,
      );
    }

    if (mode === 'raw') {
      await maybeWriteRawHtml(response, context, descriptor.outerHTML, uid);
    }

    await maybeSaveFullDescriptor(
      response,
      context,
      descriptor,
      matchedRules.length > 0 ? matchedRules : undefined,
      filePath,
    );
  },
});
