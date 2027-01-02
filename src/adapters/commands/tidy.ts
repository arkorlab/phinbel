import { text } from 'node:stream/consumers';

import {
  parse,
  serialize,
  defaultTreeAdapter as tree,
  type DefaultTreeAdapterTypes as Html,
} from 'parse5';
import * as html from 'prettier/plugins/html';
import { format } from 'prettier/standalone';

import { LocalChild } from './child.js';

function options(args: (string | number)[]) {
  const opts = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = String(args[i]).slice(2);
    const value = String(args[i + 1]).toLowerCase();
    switch (key) {
      case 'indent':
      case 'show-body-only':
        if (value === 'auto') break;
      // fall through
      case 'quiet':
      case 'show-warnings':
      case 'force-output':
      case 'hide-comments':
      case 'output-html':
        if (!['yes', 'no'].includes(value)) throw new Error('Expected yes/no for ' + key);
        break;
      case 'tidy-mark':
      case 'output-xml':
      case 'output-xhtml':
        if (value === 'no') break;
        throw new Error('Unsupported HTML output option: ' + key);
      case 'doctype':
        if (!['omit', 'html5', 'auto'].includes(value)) throw new Error('Unsupported doctype');
        break;
      case 'indent-spaces':
      case 'wrap':
      case 'show-errors':
        if (!/^\d{1,5}$/.test(value)) throw new Error('Invalid number for ' + key);
        break;
      default:
        throw new Error('Unsupported HTML tidy option: ' + key);
    }
    opts.set(key, value);
  }
  return opts;
}

function hideComments(parent: Html.ParentNode) {
  for (const child of [...parent.childNodes]) {
    if (tree.isCommentNode(child)) tree.detachNode(child);
    else if (tree.isElementNode(child)) {
      hideComments(child);
      if ('content' in child) hideComments(child.content);
    }
  }
}

// HTML5 recovery and formatting of UTF-8 documents. No external binaries,
// file options, XML output, or Tidy-specific validation and diagnostics.
export function spawn(bin: string, args: (string | number)[]) {
  return new LocalChild().start(async (child) => {
    const source = await text(child.stdin);
    if (bin !== 'tidy') throw new Error('External HTML Tidy binaries are unavailable');
    const opts = options(args);
    const errors: string[] = [];
    const document = parse(source, {
      onParseError: (e) => errors.push(e.startLine + ':' + e.startCol + ' ' + e.code),
    });
    const onlyBody = opts.get('show-body-only');
    let output: string;
    if (onlyBody === 'yes' || (onlyBody === 'auto' && !/<body(?:\s|>)/i.test(source))) {
      const root = document.childNodes.find(tree.isElementNode);
      const body = root?.childNodes.find(
        (node) => tree.isElementNode(node) && node.tagName === 'body',
      );
      if (!body || !tree.isElementNode(body)) throw new Error('Expected an HTML body');
      if (opts.get('hide-comments') === 'yes') hideComments(body);
      output = serialize(body);
    } else {
      if (opts.get('hide-comments') === 'yes') hideComments(document);
      const doctype = document.childNodes.find(tree.isDocumentTypeNode);
      if (doctype) tree.detachNode(doctype);
      output = (opts.get('doctype') === 'omit' ? '' : '<!DOCTYPE html>\n') + serialize(document);
    }
    const indent = opts.get('indent');
    if (indent === 'yes' || indent === 'auto') {
      output = await format(output, {
        parser: 'html',
        plugins: [html],
        embeddedLanguageFormatting: 'off',
        tabWidth: Math.min(32, Number(opts.get('indent-spaces') ?? 2)),
        printWidth: Number(opts.get('wrap') ?? 80) || Number.MAX_SAFE_INTEGER,
      });
    }
    if (!errors.length || opts.get('force-output') !== 'no') child.stdout.write(output);
    if (errors.length && opts.get('show-warnings') === 'yes') child.stderr.write(errors.join('\n'));
    return errors.length ? 1 : 0;
  });
}
