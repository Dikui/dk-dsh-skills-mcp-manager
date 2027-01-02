/**
 * Adding MCP rows to DeepSeek Harness, not just editing existing ones.
 *
 * `configEditor.edit()` can only rewrite a row that already exists; a brand-new
 * MCP server has no entry to address. The composition's patch layer is the
 * supported insertion point (`- insert:` is a documented top-level patch
 * entry), so new servers are appended there and existing ones are rewritten
 * through configEditor.
 *
 * These helpers only touch `- insert:` child entries and matching top-level
 * overrides that this plugin owns (matched by the `mcp-<serverName>` id plus
 * the mcp-client package name), so a user's own patch entries — provider
 * configs, agency agents, sibling insert children, foreign plugins sharing an
 * id — are never rewritten. Every write executes as one locked
 * read-modify-write transaction holding both the host `package.json.lock` PID
 * file (`@deepseek-ai/dsh-atomic-write` protocol) and `cordis.patch.yml.lock`,
 * verifies disk bytes before rename, preserves file permissions, and aborts if
 * backup fails.
 */

import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
  chmodSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import {
  MCP_CLIENT_PACKAGE,
  DEFAULT_TOOL_LOADING,
  DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  DSH_PASSTHROUGH_KEYS,
  decodeDshOptions,
  encodeDshEntry,
  isValidToolLoading,
  isValidCatalogDescriptionMaxLength,
  validateDshOptionsPatch,
} from './dsh.js';

const INSERT_ID_PREFIX = 'mcp-';

function detectEol(text) {
  return typeof text === 'string' && text.includes('\r\n') ? '\r\n' : '\n';
}

function toLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function restoreEol(textLf, eol) {
  return eol === '\r\n' ? textLf.replace(/\n/g, '\r\n') : textLf;
}

function hasAuthorizationHeader(headers) {
  return Boolean(headers && typeof headers === 'object' && Object.keys(headers).some((key) => key.toLowerCase() === 'authorization'));
}

/**
 * Where the active profile keeps its patch layer.
 *
 * The caller passes the directory the Host itself reported
 * (`profileContext.dir`); `DSH_PROFILE_DIR` is only the fallback for hosts that
 * export it. There is deliberately no `~/.dsh/profiles/desktop` guess: it would
 * configure a profile that may not be the one running.
 */
export function profilePatchPath(profileDir) {
  /* A blank variable is not an answer: `??` would turn `DSH_PROFILE_DIR=''` into
     the current directory and silently aim the write at a stray `cordis.patch.yml`. */
  const fromCaller = typeof profileDir === 'string' ? profileDir.trim() : '';
  const fromEnv = typeof process.env.DSH_PROFILE_DIR === 'string' ? process.env.DSH_PROFILE_DIR.trim() : '';
  const base = fromCaller || fromEnv;
  if (!base) return undefined;
  return join(base, 'cordis.patch.yml');
}

/**
 * Split a patch file into its preamble (comments before the first entry) and
 * its top-level `- ` items, keeping each item's source text verbatim.
 */
export function splitPatchItems(text) {
  const lines = toLf(text).split('\n');
  const preamble = [];
  const items = [];
  let current = null;
  for (const line of lines) {
    if (/^- /.test(line)) {
      if (current) items.push(current);
      current = [];
    }
    if (current) current.push(line);
    else preamble.push(line);
  }
  if (current) items.push(current);
  return {
    preamble: preamble.join('\n'),
    items: items.map((itemLines) => ({ lines: itemLines, text: itemLines.join('\n') })),
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitValueAndComment(rawAfterColon) {
  const src = String(rawAfterColon ?? '');
  const trimmedStart = src.replace(/^\s+/, '');
  if (!trimmedStart) {
    return { valueText: '', commentText: '', unclosedQuote: false, malformed: false };
  }
  const first = trimmedStart[0];
  if (first === '#') {
    const leadingWs = src.slice(0, src.length - trimmedStart.length);
    return { valueText: '', commentText: `${leadingWs}${trimmedStart}`, unclosedQuote: false, malformed: false };
  }
  if (first === "'" || first === '"') {
    const quote = first;
    let i = 1;
    let closed = false;
    while (i < trimmedStart.length) {
      const ch = trimmedStart[i];
      if (quote === "'" && ch === "'") {
        if (trimmedStart[i + 1] === "'") { i += 2; continue; }
        i += 1;
        closed = true;
        break;
      }
      if (quote === '"') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') { i += 1; closed = true; break; }
      }
      i += 1;
    }
    if (!closed) return { valueText: trimmedStart, commentText: '', unclosedQuote: true, malformed: false };
    const valueText = trimmedStart.slice(0, i);
    const tail = trimmedStart.slice(i);
    if (!tail.trim()) return { valueText, commentText: tail, unclosedQuote: false, malformed: false };
    const commentMatch = tail.match(/^(\s+#.*)$/);
    if (commentMatch) return { valueText, commentText: commentMatch[1], unclosedQuote: false, malformed: false };
    return { valueText: trimmedStart, commentText: '', unclosedQuote: false, malformed: true };
  }
  for (let i = 0; i < trimmedStart.length; i += 1) {
    if (trimmedStart[i] === '#' && i > 0 && /\s/.test(trimmedStart[i - 1])) {
      let wsStart = i;
      while (wsStart > 0 && /\s/.test(trimmedStart[wsStart - 1])) wsStart -= 1;
      return {
        valueText: trimmedStart.slice(0, wsStart),
        commentText: trimmedStart.slice(wsStart),
        unclosedQuote: false,
        malformed: false,
      };
    }
  }
  return { valueText: trimmedStart.trimEnd(), commentText: '', unclosedQuote: false, malformed: false };
}

function parseYamlKeyValueLine(line) {
  const indentMatch = line.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1].length : 0;
  const rest = line.slice(indent);
  if (!rest || rest.startsWith('#') || /^-(?:\s|$)/.test(rest)) return null;
  let key = null;
  let rawKeyText = null;
  if (rest[0] === "'") {
    const m = rest.match(/^('(?:''|[^'])*')/);
    if (!m) {
      return { indent, key: null, rawKeyText: null, valueText: '', commentText: '', unclosedQuote: true, malformed: true, unparseable: true };
    }
    rawKeyText = m[1];
    key = m[1].slice(1, -1).replace(/''/g, "'");
  } else if (rest[0] === '"') {
    const m = rest.match(/^("(?:\\.|[^"\\])*")/);
    if (!m) {
      return { indent, key: null, rawKeyText: null, valueText: '', commentText: '', unclosedQuote: true, malformed: true, unparseable: true };
    }
    rawKeyText = m[1];
    try {
      key = JSON.parse(m[1]);
    } catch {
      return { indent, key: null, rawKeyText, valueText: '', commentText: '', unclosedQuote: false, malformed: true, unparseable: true };
    }
  } else {
    const m = rest.match(/^([A-Za-z0-9_.-]+|<<)/);
    if (!m) return null;
    rawKeyText = m[1];
    key = m[1];
  }
  const afterKey = rest.slice(rawKeyText.length);
  const colonMatch = afterKey.match(/^(\s*):([\s\S]*)$/);
  if (!colonMatch) return null;
  const afterColon = colonMatch[2];
  if (afterColon.length > 0 && !/^\s/.test(afterColon)) return null;
  const split = splitValueAndComment(afterColon);
  return { indent, key, rawKeyText, ...split, unparseable: false };
}

function isUnsupportedYamlScalar(valueText) {
  if (!valueText) return true;
  if (valueText[0] === "'" || valueText[0] === '"') return false;
  return /^[{\[\]|>!&*]|[{}]/.test(valueText);
}

function parseScalarValue(rawText) {
  const split = splitValueAndComment(rawText);
  if (split.unclosedQuote || split.malformed || !split.valueText || isUnsupportedYamlScalar(split.valueText)) {
    return { ok: false, commentText: split.commentText };
  }
  return { ok: true, value: unquote(split.valueText), commentText: split.commentText, valueText: split.valueText };
}

const FLOW_ID_RE = /(?:["']id["']|\bid)\s*:\s*("([^"\\]|\\.)*"|'([^']|'')*'|[^\s,}\]#]+)/;
const FLOW_NAME_RE = /(?:["']name["']|\bname)\s*:\s*("([^"\\]|\\.)*"|'([^']|'')*'|[^\s,}\]#]+)/;

function referencesServerId(itemText, wantedId) {
  return new RegExp(`(?:["']id["']|\\bid)\\s*:\\s*["']?${escapeRegExp(wantedId)}["']?(?=[\\s,}\\]#]|$)`).test(itemText);
}

/**
 * Parse a normalized LF patch file, recognizing empty `[]` patch files and
 * rejecting top-level flow or map shapes we cannot safely rewrite.
 */
function parsePatchDocument(beforeLf) {
  const lines = beforeLf.split('\n');
  let sawEmptySeq = false;
  let hasNonCommentOther = false;
  const commentLines = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^\s*#/.test(line)) {
      commentLines.push(line);
      continue;
    }
    if (/^\s*\[\]\s*(?:#.*)?$/.test(line) && !sawEmptySeq) {
      sawEmptySeq = true;
      continue;
    }
    hasNonCommentOther = true;
    break;
  }
  if (!hasNonCommentOther) {
    return { ok: true, preamble: commentLines.join('\n'), items: [] };
  }
  if (sawEmptySeq) {
    return { ok: false, code: 'error.dsh.unparseablePatch', error: 'profile patch uses unsupported YAML structure' };
  }

  const { preamble, items } = splitPatchItems(beforeLf);
  const preambleLines = preamble.length ? preamble.split('\n') : [];
  for (const line of preambleLines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    return { ok: false, code: 'error.dsh.unparseablePatch', error: 'profile patch uses unsupported YAML structure' };
  }
  if (items.length === 0) {
    return { ok: false, code: 'error.dsh.unparseablePatch', error: 'profile patch uses unsupported YAML structure' };
  }
  for (const item of items) {
    for (let i = 1; i < item.lines.length; i += 1) {
      const line = item.lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (line.match(/^\s*/)[0].length === 0) {
        return { ok: false, code: 'error.dsh.unparseablePatch', error: 'profile patch uses unsupported YAML structure' };
      }
    }
  }
  return { ok: true, preamble, items };
}

function inspectInsertChild(childLines, childIndent) {
  const firstLine = childLines[0] ?? '';
  const firstRest = firstLine.slice(childIndent + 1);
  const trimmedFirst = firstRest.trim();
  const fullText = childLines.join('\n');

  if (trimmedFirst.startsWith('{') || trimmedFirst.startsWith('[')) {
    const idMatch = fullText.match(FLOW_ID_RE);
    const nameMatch = fullText.match(FLOW_NAME_RE);
    return {
      lines: childLines,
      text: fullText,
      indent: childIndent,
      entryPropIndent: -1,
      id: idMatch ? String(unquote(idMatch[1])) : undefined,
      name: nameMatch ? String(unquote(nameMatch[1])) : undefined,
      configIdx: -1,
      unparseable: true,
    };
  }

  let entryPropIndent = -1;
  let id;
  let name;
  let configIdx = -1;
  let unparseable = false;
  const seenKeys = new Set();

  const inspectPair = (lineIndex, textForPair) => {
    const parsed = parseYamlKeyValueLine(textForPair);
    if (!parsed || parsed.unparseable || parsed.unclosedQuote || parsed.malformed || parsed.key === '<<') {
      unparseable = true;
      return;
    }
    if (seenKeys.has(parsed.key)) {
      unparseable = true;
      return;
    }
    seenKeys.add(parsed.key);
    if (parsed.key === 'id') {
      const scalar = parseScalarValue(parsed.valueText);
      if (!scalar.ok) unparseable = true;
      else id = String(scalar.value);
    } else if (parsed.key === 'name') {
      const scalar = parseScalarValue(parsed.valueText);
      if (!scalar.ok) unparseable = true;
      else name = String(scalar.value);
    } else if (parsed.key === 'config') {
      configIdx = lineIndex;
      if (parsed.valueText !== '') unparseable = true;
    }
  };

  if (trimmedFirst && !trimmedFirst.startsWith('#')) {
    const wsAfterDash = firstRest.match(/^(\s*)/)[1].length;
    entryPropIndent = childIndent + 1 + wsAfterDash;
    inspectPair(0, firstRest.slice(wsAfterDash));
  }

  for (let i = 1; i < childLines.length; i += 1) {
    const line = childLines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (entryPropIndent < 0) {
      if (indent <= childIndent) { unparseable = true; continue; }
      entryPropIndent = indent;
    }
    if (indent > entryPropIndent) continue;
    if (indent < entryPropIndent) {
      unparseable = true;
      continue;
    }
    inspectPair(i, line);
  }

  return {
    lines: childLines,
    text: fullText,
    indent: childIndent,
    entryPropIndent,
    id,
    name,
    configIdx,
    unparseable,
  };
}

/** Split a top-level `- insert:` patch item into its individual child entries. */
function splitInsertItem(itemText) {
  const lines = toLf(itemText).split('\n');
  const firstLine = lines[0] ?? '';
  if (!/^- /.test(firstLine)) return { isInsert: false };
  const headerParsed = parseYamlKeyValueLine(firstLine.slice(2));
  if (!headerParsed || headerParsed.key !== 'insert') return { isInsert: false };

  if (headerParsed.unparseable || headerParsed.unclosedQuote || headerParsed.malformed || headerParsed.valueText !== '') {
    return { isInsert: true, unparseable: true, headerLine: firstLine, leadingLines: [], trailingLines: [], childIndent: -1, children: [] };
  }

  let trailingEnd = lines.length;
  while (trailingEnd > 1 && !lines[trailingEnd - 1].trim()) trailingEnd -= 1;
  const trailingLines = lines.slice(trailingEnd);
  const bodyLines = lines.slice(1, trailingEnd);

  let firstChildIdx = -1;
  let childIndent = -1;
  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= 0 || !/^-(?:\s|$)/.test(line.slice(indent))) {
      return { isInsert: true, unparseable: true, headerLine: firstLine, leadingLines: [], trailingLines, childIndent: -1, children: [] };
    }
    firstChildIdx = i;
    childIndent = indent;
    break;
  }

  if (firstChildIdx < 0) {
    return { isInsert: true, unparseable: false, headerLine: firstLine, leadingLines: bodyLines, trailingLines, childIndent: 4, children: [] };
  }

  const leadingLines = bodyLines.slice(0, firstChildIdx);
  const childChunks = [];
  let current = null;
  for (let i = firstChildIdx; i < bodyLines.length; i += 1) {
    const line = bodyLines[i];
    if (line.trim() && !/^\s*#/.test(line)) {
      const indent = line.match(/^\s*/)[0].length;
      if (indent < childIndent) {
        return { isInsert: true, unparseable: true, headerLine: firstLine, leadingLines: [], trailingLines, childIndent: -1, children: [] };
      }
      if (indent === childIndent) {
        if (!/^-(?:\s|$)/.test(line.slice(indent))) {
          return { isInsert: true, unparseable: true, headerLine: firstLine, leadingLines: [], trailingLines, childIndent: -1, children: [] };
        }
        if (current) childChunks.push(current);
        current = [line];
        continue;
      }
    }
    if (current) current.push(line);
  }
  if (current) childChunks.push(current);

  const children = childChunks.map((chunk) => inspectInsertChild(chunk, childIndent));
  return { isInsert: true, unparseable: false, headerLine: firstLine, leadingLines, trailingLines, childIndent, children };
}

function rebuildInsertItemText(ins, nextChildLinesList) {
  const parts = [ins.headerLine, ...ins.leadingLines];
  for (const childLines of nextChildLinesList) parts.push(...childLines);
  parts.push(...ins.trailingLines);
  return parts.join('\n');
}

function childMatchesServer(child, serverName) {
  const wanted = `${INSERT_ID_PREFIX}${serverName}`;
  if (child.id !== wanted) return false;
  if (child.name !== undefined && child.name !== MCP_CLIENT_PACKAGE) return false;
  return child.unparseable ? true : child.name === MCP_CLIENT_PACKAGE;
}

/**
 * Inspect only top-level properties of a non-`insert` patch item, never
 * descending into nested blocks such as `config:`.
 */
function inspectTopLevelItem(itemText) {
  const lines = toLf(itemText).split('\n');
  const fullText = lines.join('\n');
  const firstLine = lines[0] ?? '';
  if (!/^- /.test(firstLine)) {
    return { isInsert: false, lines, text: fullText, id: undefined, name: undefined, hasDisabled: false, disabled: undefined, disabledIdx: -1, hasConfig: false, configIdx: -1, entryPropIndent: -1, otherKeys: [], unparseable: true };
  }
  const firstRest = firstLine.slice(2);
  const trimmedFirst = firstRest.trim();
  if (trimmedFirst.startsWith('{') || trimmedFirst.startsWith('[')) {
    const idMatch = fullText.match(FLOW_ID_RE);
    const nameMatch = fullText.match(FLOW_NAME_RE);
    return {
      isInsert: false,
      lines,
      text: fullText,
      id: idMatch ? String(unquote(idMatch[1])) : undefined,
      name: nameMatch ? String(unquote(nameMatch[1])) : undefined,
      hasDisabled: false,
      disabled: undefined,
      disabledIdx: -1,
      hasConfig: false,
      configIdx: -1,
      entryPropIndent: -1,
      otherKeys: [],
      unparseable: true,
    };
  }
  if (trimmedFirst && !trimmedFirst.startsWith('#')) {
    const header = parseYamlKeyValueLine(firstRest);
    if (header && header.key === 'insert') return { isInsert: true };
  }

  let entryPropIndent = -1;
  let id;
  let name;
  let hasDisabled = false;
  let disabled;
  let disabledIdx = -1;
  let hasConfig = false;
  let configIdx = -1;
  const otherKeys = [];
  let unparseable = false;
  const seenKeys = new Set();

  const inspectPair = (lineIndex, textForPair) => {
    const parsed = parseYamlKeyValueLine(textForPair);
    if (!parsed || parsed.unparseable || parsed.unclosedQuote || parsed.malformed || parsed.key === '<<') {
      unparseable = true;
      return;
    }
    if (seenKeys.has(parsed.key)) {
      unparseable = true;
      return;
    }
    seenKeys.add(parsed.key);
    if (parsed.key === 'id') {
      const scalar = parseScalarValue(parsed.valueText);
      if (!scalar.ok) unparseable = true;
      else id = String(scalar.value);
    } else if (parsed.key === 'name') {
      const scalar = parseScalarValue(parsed.valueText);
      if (!scalar.ok) unparseable = true;
      else name = String(scalar.value);
    } else if (parsed.key === 'disabled') {
      const scalar = parseScalarValue(parsed.valueText);
      if (scalar.ok && (scalar.value === true || scalar.value === false || scalar.value === 'null' || scalar.value === null)) {
        hasDisabled = true;
        disabled = scalar.value;
        disabledIdx = lineIndex;
      } else {
        unparseable = true;
      }
    } else if (parsed.key === 'config') {
      hasConfig = true;
      configIdx = lineIndex;
      if (parsed.valueText !== '') unparseable = true;
    } else {
      otherKeys.push(parsed.key);
    }
  };

  if (trimmedFirst && !trimmedFirst.startsWith('#')) {
    const wsAfterDash = firstRest.match(/^(\s*)/)[1].length;
    entryPropIndent = 2 + wsAfterDash;
    inspectPair(0, firstRest.slice(wsAfterDash));
  }

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (entryPropIndent < 0) {
      if (indent <= 0) { unparseable = true; continue; }
      entryPropIndent = indent;
    }
    if (indent > entryPropIndent) continue;
    if (indent < entryPropIndent) {
      unparseable = true;
      continue;
    }
    inspectPair(i, line);
  }

  return {
    isInsert: false,
    lines,
    text: fullText,
    id,
    name,
    hasDisabled,
    disabled,
    disabledIdx,
    hasConfig,
    configIdx,
    entryPropIndent,
    otherKeys,
    unparseable,
  };
}

function topTargetsServer(top, serverName) {
  return Boolean(
    top && !top.isInsert
    && top.id === `${INSERT_ID_PREFIX}${serverName}`
    && (top.name === undefined || top.name === MCP_CLIENT_PACKAGE),
  );
}

/**
 * Acquire both the shared host lock (`package.json.lock`, matching
 * `@deepseek-ai/dsh-atomic-write`'s `wx` PID lockfile protocol) and the local
 * patch lock (`cordis.patch.yml.lock`) around one synchronous RMW transaction.
 */
function withPatchLocks(path, fn) {
  mkdirSync(dirname(path), { recursive: true });
  const hostLockPath = join(dirname(path), 'package.json.lock');
  const lockPath = `${path}.lock`;
  let acquiredHostLock = false;
  let acquiredPatchLock = false;
  try {
    try {
      writeFileSync(hostLockPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      acquiredHostLock = true;
    } catch (error) {
      if (error && (error.code === 'EEXIST' || error.code === 'EISDIR')) {
        return { ok: false, code: 'error.dsh.conflict', error: 'profile patch is locked by a concurrent write; retry' };
      }
      return { ok: false, code: 'error.dsh.write', error: String(error && error.message ? error.message : error) };
    }
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      acquiredPatchLock = true;
    } catch (error) {
      if (error && (error.code === 'EEXIST' || error.code === 'EISDIR')) {
        return { ok: false, code: 'error.dsh.conflict', error: 'profile patch is locked by a concurrent write; retry' };
      }
      return { ok: false, code: 'error.dsh.write', error: String(error && error.message ? error.message : error) };
    }
    return fn();
  } finally {
    if (acquiredPatchLock) {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
    if (acquiredHostLock) {
      try { unlinkSync(hostLockPath); } catch { /* ignore */ }
    }
  }
}

/**
 * Commit a patch file while locks are already held: preserve file mode, abort
 * on backup failure, write temp file with explicit chmod, verify disk bytes
 * immediately before rename, and atomically rename.
 */
function commitPatchFile({ path, before, existed, after, store }) {
  const mode = existed ? (statSync(path).mode & 0o777) : 0o600;
  if (existed && store && typeof store.backup === 'function') {
    let backupResult;
    try {
      backupResult = store.backup(path, before);
    } catch (error) {
      return { ok: false, code: 'error.dsh.backupFailed', error: String(error && error.message ? error.message : error) };
    }
    if (backupResult && typeof backupResult === 'object' && backupResult.ok === false) {
      return { ok: false, code: 'error.dsh.backupFailed', error: backupResult.error ?? 'failed to back up profile patch' };
    }
  }
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, after, { encoding: 'utf8', mode });
    chmodSync(temp, mode);
    const preRenameExisted = existsSync(path);
    const preRenameNow = preRenameExisted ? readFileSync(path, 'utf8') : '';
    if (preRenameExisted !== existed || preRenameNow !== before) {
      try { unlinkSync(temp); } catch { /* ignore temp cleanup failure */ }
      return { ok: false, code: 'error.dsh.conflict', error: 'profile patch changed concurrently during write; reload and retry' };
    }
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore temp cleanup failure */ }
    return { ok: false, code: 'error.dsh.write', error: String(error && error.message ? error.message : error) };
  }
  return { ok: true };
}

function stripConfigFromTopLevelItem(top) {
  if (!top.hasDisabled) return null;
  const lines = top.lines;
  const configIndent = lines[top.configIdx].match(/^\s*/)[0].length;
  let blockEnd = lines.length;
  for (let i = top.configIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (line.match(/^\s*/)[0].length <= configIndent) {
      blockEnd = i;
      break;
    }
  }
  const kept = [...lines.slice(0, top.configIdx), ...lines.slice(blockEnd)];
  return kept.join('\n').trimEnd();
}

function updateTopLevelDisabled(top, disabled) {
  const lines = [...top.lines];
  const pad = ' '.repeat(top.entryPropIndent > 0 ? top.entryPropIndent : 2);
  if (disabled) {
    if (top.hasDisabled) {
      if (top.disabledIdx === 0) lines[0] = '- disabled: true';
      else lines[top.disabledIdx] = `${pad}disabled: true`;
    } else {
      lines.splice(1, 0, `${pad}disabled: true`);
    }
    return lines.join('\n').trimEnd();
  }
  if (!top.hasDisabled) return lines.join('\n').trimEnd();
  if (top.disabledIdx === 0) {
    const nextIdx = lines.findIndex((line, i) => i > 0 && line.trim() && !/^\s*#/.test(line));
    if (nextIdx > 0) {
      const promoted = lines[nextIdx].slice(top.entryPropIndent > 0 ? top.entryPropIndent : 2);
      lines[0] = `- ${promoted}`;
      lines.splice(nextIdx, 1);
    } else {
      lines.splice(0, 1);
    }
  } else {
    lines.splice(top.disabledIdx, 1);
  }
  return lines.join('\n').trimEnd();
}

/**
 * Switch one of our patch-layer servers on or off before its row has mounted,
 * preserving any top-level `config:` override block.
 */
export function setDshPatchDisabled({ serverName, disabled, store, profileDir }) {
  const path = profilePatchPath(profileDir);
  if (!path || !existsSync(path)) return { ok: false, code: 'error.dsh.missing', error: 'no profile patch file' };
  return withPatchLocks(path, () => {
    if (!existsSync(path)) return { ok: false, code: 'error.dsh.missing', error: 'no profile patch file' };
    const before = readFileSync(path, 'utf8');
    const eol = detectEol(before);
    const beforeLf = toLf(before);
    const doc = parsePatchDocument(beforeLf);
    if (!doc.ok) return doc;
    const wanted = `${INSERT_ID_PREFIX}${serverName}`;
    let hasRow = false;
    for (const item of doc.items) {
      const ins = splitInsertItem(item.text);
      if (!ins.isInsert) continue;
      if (ins.unparseable) {
        if (referencesServerId(item.text, wanted)) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert item for ${serverName} uses unsupported YAML syntax` };
        }
        continue;
      }
      if (ins.children.some((child) => childMatchesServer(child, serverName))) {
        hasRow = true;
        break;
      }
    }
    if (!hasRow) return { ok: false, code: 'error.dsh.missing', error: `no patch row for ${serverName}` };

    const next = [];
    let updatedExistingOverride = false;
    for (const item of doc.items) {
      const top = inspectTopLevelItem(item.text);
      if (topTargetsServer(top, serverName)) {
        if (top.unparseable || top.otherKeys.length > 0) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `override item for ${serverName} uses unsupported YAML syntax` };
        }
        if (top.hasConfig) {
          next.push(updateTopLevelDisabled(top, disabled));
          updatedExistingOverride = true;
          continue;
        }
        if (top.hasDisabled && !top.hasConfig && top.otherKeys.length === 0) {
          continue;
        }
      }
      next.push(item.text.trimEnd());
    }
    if (disabled && !updatedExistingOverride) {
      next.push(`- id: ${wanted}\n  disabled: true`);
    }
    const head = doc.preamble.trimEnd();
    const afterJoined = (head ? [head, ...next] : next).join('\n');
    const afterLf = afterJoined ? `${afterJoined}\n` : '';
    const after = restoreEol(afterLf, eol);
    if (after === before) return { ok: true, changed: false, path, serverName };
    const saved = commitPatchFile({ path, before, existed: true, after, store });
    if (!saved.ok) return saved;
    return { ok: true, changed: true, path, serverName, restartRequired: true };
  });
}

/** Render one child entry suitable for placing under `- insert:` at `childIndent`. */
function renderInsertChild(server, childIndent = 4) {
  const config = encodeDshEntry(server);
  const ci = ' '.repeat(childIndent);
  const pi = ' '.repeat(childIndent + 2);
  const lines = [
    `${ci}- id: ${INSERT_ID_PREFIX}${config.serverName}`,
    `${pi}name: '${MCP_CLIENT_PACKAGE}'`,
    `${pi}config:`,
  ];
  const walk = (object, depth) => {
    for (const [key, value] of Object.entries(object)) {
      const pad = ' '.repeat(depth);
      if (Array.isArray(value)) {
        lines.push(`${pad}${key}:`);
        for (const entry of value) lines.push(`${pad}  - ${JSON.stringify(entry)}`);
      } else if (value && typeof value === 'object') {
        lines.push(`${pad}${key}:`);
        walk(value, depth + 2);
      } else {
        lines.push(`${pad}${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}`);
      }
    }
  };
  walk(config, childIndent + 4);
  return { lines, text: lines.join('\n'), serverName: config.serverName };
}

/** Render one `- insert:` patch item for a server. */
export function renderInsertItem(server) {
  const child = renderInsertChild(server, 4);
  return { text: `- insert:\n${child.text}`, serverName: child.serverName };
}

function overlayTopConfig(baseServer, overrideParsed) {
  const rawOverride = overrideParsed.raw ?? {};
  const isFull = rawOverride.transport !== undefined || rawOverride.command !== undefined || rawOverride.url !== undefined;
  const mergedRaw = isFull
    ? { serverName: baseServer.name, ...rawOverride }
    : { ...(baseServer.raw ?? {}), ...rawOverride };
  const dshOptions = decodeDshOptions(mergedRaw);
  const extra = {};
  for (const key of DSH_PASSTHROUGH_KEYS) {
    if (mergedRaw[key] !== undefined) extra[key] = mergedRaw[key];
  }
  if (mergedRaw.transport === 'streamable-http' && mergedRaw.oauth !== undefined) {
    extra.oauth = mergedRaw.oauth;
  }
  return {
    ...baseServer,
    transport: mergedRaw.transport === 'streamable-http' ? 'http-stream' : 'stdio',
    command: mergedRaw.command,
    args: Array.isArray(mergedRaw.args) ? mergedRaw.args : mergedRaw.args ? [mergedRaw.args] : [],
    env: typeof mergedRaw.env === 'object' && !Array.isArray(mergedRaw.env) ? mergedRaw.env : {},
    cwd: mergedRaw.cwd,
    headers: typeof mergedRaw.headers === 'object' && !Array.isArray(mergedRaw.headers) ? mergedRaw.headers : {},
    url: mergedRaw.url,
    timeoutMs: typeof mergedRaw.toolCallTimeoutMs === 'number' ? mergedRaw.toolCallTimeoutMs : undefined,
    toolLoading: dshOptions.toolLoading,
    catalogDescriptionMaxLength: dshOptions.catalogDescriptionMaxLength,
    dshOptions,
    extra,
    raw: mergedRaw,
  };
}

/**
 * Add one server to the patch layer, or replace only its matching child entry
 * inside a shared `- insert:` item (stripping any top-level `config:` override
 * for the same server) inside one locked read-modify-write transaction.
 */
export function writeDshPatchServer({ server, explicitDsh, preserveExistingOptions = false, store, profileDir }) {
  const path = profilePatchPath(profileDir);
  if (!path) return { ok: false, code: 'error.dsh.noProfile', error: 'cannot locate the active DSH profile' };
  const targetServerName = renderInsertItem(server).serverName;
  const wantedId = `${INSERT_ID_PREFIX}${targetServerName}`;

  return withPatchLocks(path, () => {
    const existed = existsSync(path);
    const before = existed ? readFileSync(path, 'utf8') : '';
    const eol = detectEol(before);
    const beforeLf = toLf(before);
    const doc = parsePatchDocument(beforeLf);
    if (!doc.ok) return doc;

    const parsedItems = doc.items.map((item) => ({
      item,
      ins: splitInsertItem(item.text),
      top: inspectTopLevelItem(item.text),
    }));

    const matchedChildren = [];
    const matchedTopOverrides = [];
    for (const { item, ins, top } of parsedItems) {
      if (ins.isInsert) {
        if (ins.unparseable) {
          if (referencesServerId(item.text, wantedId)) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert item for ${targetServerName} uses unsupported YAML syntax` };
          }
          continue;
        }
        for (const child of ins.children) {
          if (!childMatchesServer(child, targetServerName)) continue;
          if (child.unparseable) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert entry for ${targetServerName} uses unsupported YAML syntax` };
          }
          const parsedChild = parseInsertEntry(child.text, { strict: true, requireServerName: true });
          if (!parsedChild) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert entry for ${targetServerName} failed strict YAML validation` };
          }
          matchedChildren.push(parsedChild);
        }
      } else if (topTargetsServer(top, targetServerName)) {
        if (top.unparseable || top.otherKeys.length > 0) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `override item for ${targetServerName} uses unsupported YAML syntax` };
        }
        if (top.hasConfig) {
          const parsedOverride = parseInsertEntry(item.text, { strict: true, requireServerName: false, configIdx: top.configIdx });
          if (!parsedOverride) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `override config block for ${targetServerName} failed strict YAML validation` };
          }
          matchedTopOverrides.push(parsedOverride);
        }
      }
    }

    let effectiveServer = server;
    if (preserveExistingOptions && matchedChildren.length > 0) {
      let existingServer = matchedChildren[matchedChildren.length - 1];
      for (const overrideParsed of matchedTopOverrides) {
        existingServer = overlayTopConfig(existingServer, overrideParsed);
      }
      const mergedExtra = { ...(server.extra ?? {}) };
      for (const key of DSH_PASSTHROUGH_KEYS) {
        if (mergedExtra[key] === undefined && existingServer.extra?.[key] !== undefined) {
          mergedExtra[key] = existingServer.extra[key];
        }
      }
      const existingRemote = existingServer.transport === 'http-stream' || existingServer.transport === 'http-sse';
      const nextRemote = server.transport === 'http-stream' || server.transport === 'http-sse';
      if (
        existingRemote && nextRemote
        && existingServer.url === server.url
        && mergedExtra.oauth === undefined
        && existingServer.extra?.oauth !== undefined
        && !hasAuthorizationHeader(server.headers)
      ) {
        mergedExtra.oauth = existingServer.extra.oauth;
      }
      effectiveServer = {
        ...server,
        toolLoading: explicitDsh?.toolLoading ?? existingServer.toolLoading,
        catalogDescriptionMaxLength: explicitDsh?.catalogDescriptionMaxLength ?? existingServer.catalogDescriptionMaxLength,
        extra: mergedExtra,
      };
    }

    const { text: itemText, serverName } = renderInsertItem(effectiveServer);
    let matchedAny = false;
    const nextItems = [];
    for (const { item, ins, top } of parsedItems) {
      if (ins.isInsert) {
        if (ins.unparseable || !ins.children.some((child) => childMatchesServer(child, serverName))) {
          nextItems.push(item.text.trimEnd());
          continue;
        }
        const replacement = renderInsertChild(effectiveServer, ins.childIndent);
        const nextChildLinesList = [];
        for (const child of ins.children) {
          if (childMatchesServer(child, serverName)) {
            if (!matchedAny) {
              nextChildLinesList.push(replacement.lines);
              matchedAny = true;
            }
            continue;
          }
          nextChildLinesList.push(child.lines);
        }
        if (nextChildLinesList.length > 0) {
          nextItems.push(rebuildInsertItemText(ins, nextChildLinesList).trimEnd());
        }
        continue;
      }
      if (topTargetsServer(top, serverName) && top.hasConfig) {
        const stripped = stripConfigFromTopLevelItem(top);
        if (stripped) nextItems.push(stripped);
        continue;
      }
      nextItems.push(item.text.trimEnd());
    }

    if (!matchedAny) nextItems.push(itemText);

    const head = doc.preamble.trimEnd();
    const chunks = head ? [head, ...nextItems] : nextItems;
    const afterLf = `${chunks.join('\n')}\n`;
    const after = restoreEol(afterLf, eol);
    if (existed && after === before) return { ok: true, changed: false, path, serverName };

    const saved = commitPatchFile({ path, before, existed, after, store });
    if (!saved.ok) return saved;
    return { ok: true, changed: true, path, serverName, created: !existed };
  });
}

/** Remove only the matching child entry for one serverName (plus matching top-level overrides). */
export function removeDshPatchServer({ serverName, store, profileDir }) {
  const path = profilePatchPath(profileDir);
  if (!path || !existsSync(path)) return { ok: true, changed: false, path };
  return withPatchLocks(path, () => {
    if (!existsSync(path)) return { ok: true, changed: false, path };
    const before = readFileSync(path, 'utf8');
    const eol = detectEol(before);
    const beforeLf = toLf(before);
    const doc = parsePatchDocument(beforeLf);
    if (!doc.ok) return doc;
    const wantedId = `${INSERT_ID_PREFIX}${serverName}`;

    const parsedItems = doc.items.map((item) => ({
      item,
      ins: splitInsertItem(item.text),
      top: inspectTopLevelItem(item.text),
    }));
    for (const { item, ins, top } of parsedItems) {
      if (ins.isInsert) {
        if (ins.unparseable && referencesServerId(item.text, wantedId)) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert item for ${serverName} uses unsupported YAML syntax` };
        }
        if (!ins.unparseable && ins.children.some((child) => childMatchesServer(child, serverName) && child.unparseable)) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert entry for ${serverName} uses unsupported YAML syntax` };
        }
      } else if (topTargetsServer(top, serverName) && (top.unparseable || top.otherKeys.length > 0)) {
        return { ok: false, code: 'error.dsh.unparseablePatch', error: `override item for ${serverName} uses unsupported YAML syntax` };
      }
    }

    let removedAny = false;
    const kept = [];
    for (const { item, ins, top } of parsedItems) {
      if (topTargetsServer(top, serverName)) {
        removedAny = true;
        continue;
      }
      if (!ins.isInsert || ins.unparseable) {
        kept.push(item.text.trimEnd());
        continue;
      }
      const remaining = ins.children.filter((child) => {
        if (childMatchesServer(child, serverName)) {
          removedAny = true;
          return false;
        }
        return true;
      });
      if (remaining.length === ins.children.length) {
        kept.push(item.text.trimEnd());
      } else if (remaining.length > 0) {
        kept.push(rebuildInsertItemText(ins, remaining.map((child) => child.lines)).trimEnd());
      }
    }
    if (!removedAny) return { ok: true, changed: false, path };

    const head = doc.preamble.trimEnd();
    const chunks = head ? [head, ...kept] : kept;
    const afterLf = chunks.length ? `${chunks.join('\n')}\n` : '';
    const after = restoreEol(afterLf, eol);
    const saved = commitPatchFile({ path, before, existed: true, after, store });
    if (!saved.ok) return saved;
    return { ok: true, changed: true, path };
  });
}

function editConfigBlockOptions(lines, configIdx, desired, validatedOptions, serverName, { isTopOverride = false } = {}) {
  const configIndent = lines[configIdx].match(/^\s*/)[0].length;
  let blockEnd = lines.length;
  let propIndent = -1;
  for (let i = configIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= configIndent) {
      blockEnd = i;
      break;
    }
    if (propIndent < 0) propIndent = indent;
  }
  if (propIndent < 0) propIndent = configIndent + 2;

  const strictCheck = parseInsertEntry(lines.join('\n'), { strict: true, requireServerName: !isTopOverride, configIdx });
  if (!strictCheck) {
    return { ok: false, code: 'error.dsh.unparseablePatch', error: `config block for ${serverName} contains unsupported or duplicate YAML keys` };
  }

  let existingToolLoading;
  let existingCatalogLen;
  const lineEntries = [];
  for (let i = configIdx + 1; i < blockEnd; i += 1) {
    const line = lines[i];
    let parsed = null;
    if (line.trim() && !/^\s*#/.test(line)) {
      const indent = line.match(/^\s*/)[0].length;
      if (indent === propIndent) {
        parsed = parseYamlKeyValueLine(line);
        if (parsed && (parsed.key === 'toolLoading' || parsed.key === 'catalogDescriptionMaxLength')) {
          if (isUnsupportedYamlScalar(parsed.valueText)) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `${parsed.key} for ${serverName} uses unsupported YAML syntax` };
          }
          for (let j = i + 1; j < blockEnd; j += 1) {
            const nextLine = lines[j];
            if (!nextLine.trim() || /^\s*#/.test(nextLine)) continue;
            if (nextLine.match(/^\s*/)[0].length > propIndent) {
              return { ok: false, code: 'error.dsh.unparseablePatch', error: `${parsed.key} for ${serverName} uses unsupported multi-line YAML syntax` };
            }
            break;
          }
          const decodedValue = unquote(parsed.valueText);
          if (parsed.key === 'toolLoading') {
            if (!isValidToolLoading(decodedValue)) {
              if (validatedOptions.toolLoading === undefined) {
                return { ok: false, code: 'error.dsh.unparseablePatch', error: `existing toolLoading value for ${serverName} is invalid` };
              }
            } else {
              existingToolLoading = decodedValue;
            }
          } else if (!isValidCatalogDescriptionMaxLength(decodedValue)) {
            if (validatedOptions.catalogDescriptionMaxLength === undefined) {
              return { ok: false, code: 'error.dsh.unparseablePatch', error: `existing catalogDescriptionMaxLength value for ${serverName} is invalid` };
            }
          } else {
            existingCatalogLen = decodedValue;
          }
        }
      }
    }
    lineEntries.push({ line, parsed });
  }

  const pad = ' '.repeat(propIndent);
  const updatedBlock = [];
  let wroteToolLoading = false;
  let wroteCatalogLen = false;
  for (const { line, parsed } of lineEntries) {
    if (parsed && parsed.key === 'toolLoading') {
      if (desired.toolLoading === 'on-demand' && !wroteToolLoading) {
        const keepVerbatim = validatedOptions.toolLoading === undefined && existingToolLoading === 'on-demand';
        updatedBlock.push(keepVerbatim ? line : `${pad}toolLoading: "on-demand"${parsed.commentText}`);
        wroteToolLoading = true;
      }
      continue;
    }
    if (parsed && parsed.key === 'catalogDescriptionMaxLength') {
      if (desired.catalogDescriptionMaxLength !== DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH && !wroteCatalogLen) {
        const keepVerbatim = validatedOptions.catalogDescriptionMaxLength === undefined && existingCatalogLen === desired.catalogDescriptionMaxLength;
        updatedBlock.push(keepVerbatim ? line : `${pad}catalogDescriptionMaxLength: ${desired.catalogDescriptionMaxLength}${parsed.commentText}`);
        wroteCatalogLen = true;
      }
      continue;
    }
    updatedBlock.push(line);
  }

  let insertAt = updatedBlock.length;
  while (insertAt > 0) {
    const tailLine = updatedBlock[insertAt - 1];
    if (!tailLine.trim()) { insertAt -= 1; continue; }
    if (/^\s*#/.test(tailLine) && tailLine.match(/^\s*/)[0].length <= configIndent) { insertAt -= 1; continue; }
    break;
  }
  const additions = [];
  if (desired.toolLoading === 'on-demand' && !wroteToolLoading) additions.push(`${pad}toolLoading: "on-demand"`);
  if (desired.catalogDescriptionMaxLength !== DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH && !wroteCatalogLen) {
    additions.push(`${pad}catalogDescriptionMaxLength: ${desired.catalogDescriptionMaxLength}`);
  }
  updatedBlock.splice(insertAt, 0, ...additions);

  const hasContent = updatedBlock.some((line) => line.trim() && !/^\s*#/.test(line));
  if (isTopOverride && !hasContent) {
    return { ok: true, empty: true, lines: [...lines.slice(0, configIdx), ...lines.slice(blockEnd)] };
  }
  const nextLines = [...lines.slice(0, configIdx + 1), ...updatedBlock, ...lines.slice(blockEnd)];
  const verified = parseInsertEntry(nextLines.join('\n'), { strict: true, requireServerName: !isTopOverride, configIdx });
  if (!verified || verified.toolLoading !== desired.toolLoading || verified.catalogDescriptionMaxLength !== desired.catalogDescriptionMaxLength) {
    return { ok: false, code: 'error.dsh.unparseablePatch', error: `updated config block for ${serverName} failed validation` };
  }
  return { ok: true, empty: false, lines: nextLines };
}

/**
 * Surgically update only `toolLoading` and `catalogDescriptionMaxLength` on the
 * matching `- insert:` child entry AND any matching top-level `config:`
 * overrides inside one locked read-modify-write transaction.
 */
export function updateDshPatchOptions({ serverName, toolLoading, catalogDescriptionMaxLength, store, profileDir }) {
  const validated = validateDshOptionsPatch({ toolLoading, catalogDescriptionMaxLength });
  if (!validated.ok) return validated;
  const path = profilePatchPath(profileDir);
  if (!path || !existsSync(path)) return { ok: false, code: 'error.dsh.missing', error: 'no profile patch file' };

  return withPatchLocks(path, () => {
    if (!existsSync(path)) return { ok: false, code: 'error.dsh.missing', error: 'no profile patch file' };
    const before = readFileSync(path, 'utf8');
    const eol = detectEol(before);
    const beforeLf = toLf(before);
    const doc = parsePatchDocument(beforeLf);
    if (!doc.ok) return doc;
    const wantedId = `${INSERT_ID_PREFIX}${serverName}`;

    const parsedItems = doc.items.map((item) => ({
      item,
      ins: splitInsertItem(item.text),
      top: inspectTopLevelItem(item.text),
    }));
    const insertMatches = [];
    const topMatches = [];
    for (let itemIndex = 0; itemIndex < parsedItems.length; itemIndex += 1) {
      const { item, ins, top } = parsedItems[itemIndex];
      if (ins.isInsert) {
        if (ins.unparseable) {
          if (referencesServerId(item.text, wantedId)) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert item for ${serverName} uses unsupported YAML syntax` };
          }
          continue;
        }
        for (let childIndex = 0; childIndex < ins.children.length; childIndex += 1) {
          const child = ins.children[childIndex];
          if (!childMatchesServer(child, serverName)) continue;
          if (child.unparseable) {
            return { ok: false, code: 'error.dsh.unparseablePatch', error: `insert entry for ${serverName} uses unsupported YAML syntax` };
          }
          insertMatches.push({ itemIndex, childIndex, ins, child });
        }
      } else if (topTargetsServer(top, serverName)) {
        if (top.unparseable || top.otherKeys.length > 0) {
          return { ok: false, code: 'error.dsh.unparseablePatch', error: `override item for ${serverName} uses unsupported YAML syntax` };
        }
        if (top.hasConfig) topMatches.push({ itemIndex, top });
      }
    }
    if (insertMatches.length === 0) return { ok: false, code: 'error.dsh.missing', error: `no patch row for ${serverName}` };
    if (insertMatches.length > 1) {
      return { ok: false, code: 'error.dsh.unparseablePatch', error: `duplicate insert entries found for ${serverName}` };
    }

    const target = insertMatches[0];
    if (target.child.configIdx < 0) return { ok: false, code: 'error.dsh.missing', error: `no config block for ${serverName}` };

    const insertParsed = parseInsertEntry(target.child.text, { strict: true, requireServerName: true, configIdx: target.child.configIdx });
    if (!insertParsed) {
      return { ok: false, code: 'error.dsh.unparseablePatch', error: `config block for ${serverName} contains unsupported or duplicate YAML keys` };
    }

    let effectiveLayer = insertParsed;
    for (const match of topMatches) {
      const overrideParsed = parseInsertEntry(match.top.text, { strict: true, requireServerName: false, configIdx: match.top.configIdx });
      if (!overrideParsed) {
        return { ok: false, code: 'error.dsh.unparseablePatch', error: `override config block for ${serverName} contains unsupported or duplicate YAML keys` };
      }
      effectiveLayer = overlayTopConfig(effectiveLayer, overrideParsed);
    }

    const desired = {
      toolLoading: validated.options.toolLoading ?? effectiveLayer.toolLoading ?? DEFAULT_TOOL_LOADING,
      catalogDescriptionMaxLength: validated.options.catalogDescriptionMaxLength ?? effectiveLayer.catalogDescriptionMaxLength ?? DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
    };

    const editedInsert = editConfigBlockOptions(target.child.lines, target.child.configIdx, desired, validated.options, serverName, { isTopOverride: false });
    if (!editedInsert.ok) return editedInsert;

    const topReplacements = new Map();
    for (const match of topMatches) {
      const editedTop = editConfigBlockOptions(match.top.lines, match.top.configIdx, desired, validated.options, serverName, { isTopOverride: true });
      if (!editedTop.ok) return editedTop;
      if (editedTop.empty) {
        topReplacements.set(match.itemIndex, match.top.hasDisabled ? editedTop.lines.join('\n').trimEnd() : null);
      } else {
        topReplacements.set(match.itemIndex, editedTop.lines.join('\n').trimEnd());
      }
    }

    const nextItems = [];
    for (let idx = 0; idx < parsedItems.length; idx += 1) {
      if (idx === target.itemIndex) {
        const nextChildLinesList = target.ins.children.map((child, ci) => (ci === target.childIndex ? editedInsert.lines : child.lines));
        nextItems.push(rebuildInsertItemText(target.ins, nextChildLinesList).trimEnd());
        continue;
      }
      if (topReplacements.has(idx)) {
        const replacement = topReplacements.get(idx);
        if (replacement !== null) nextItems.push(replacement);
        continue;
      }
      nextItems.push(parsedItems[idx].item.text.trimEnd());
    }

    const head = doc.preamble.trimEnd();
    const afterJoined = (head ? [head, ...nextItems] : nextItems).join('\n');
    const afterLf = afterJoined ? `${afterJoined}\n` : '';
    const after = restoreEol(afterLf, eol);
    if (after === before) {
      return {
        ok: true,
        changed: false,
        path,
        serverName,
        toolLoading: desired.toolLoading,
        catalogDescriptionMaxLength: desired.catalogDescriptionMaxLength,
        via: 'patch',
        restartRequired: false,
      };
    }
    const saved = commitPatchFile({ path, before, existed: true, after, store });
    if (!saved.ok) return saved;
    return {
      ok: true,
      changed: true,
      path,
      serverName,
      toolLoading: desired.toolLoading,
      catalogDescriptionMaxLength: desired.catalogDescriptionMaxLength,
      via: 'patch',
      restartRequired: false,
    };
  });
}

/** Does the patch layer already carry a child entry for this serverName? */
export function patchHasServer(serverName, profileDir) {
  const path = profilePatchPath(profileDir);
  if (!path || !existsSync(path)) return false;
  const beforeLf = toLf(readFileSync(path, 'utf8'));
  const { items } = splitPatchItems(beforeLf);
  for (const item of items) {
    const ins = splitInsertItem(item.text);
    if (!ins.isInsert || ins.unparseable) continue;
    if (ins.children.some((child) => childMatchesServer(child, serverName))) return true;
  }
  return false;
}

/**
 * Read the MCP servers this plugin put in the patch layer (including multiple
 * child entries coalesced under a single `- insert:` item and any top-level
 * `disabled:` / `config:` overrides targeting them).
 */
export function readDshPatchServers(profileDir) {
  const path = profilePatchPath(profileDir);
  if (!path || !existsSync(path)) return [];
  const beforeLf = toLf(readFileSync(path, 'utf8'));
  const { items } = splitPatchItems(beforeLf);
  const byName = new Map();
  const order = [];
  const topItems = [];

  for (const item of items) {
    const ins = splitInsertItem(item.text);
    if (ins.isInsert) {
      if (ins.unparseable) continue;
      for (const child of ins.children) {
        if (child.unparseable || child.name !== MCP_CLIENT_PACKAGE || !child.id?.startsWith(INSERT_ID_PREFIX)) continue;
        const server = parseInsertEntry(child.text, { strict: false, requireServerName: true, configIdx: child.configIdx });
        if (!server) continue;
        const record = { ...server, enabled: true, pending: true, patchPath: path, patchId: child.id };
        if (!byName.has(server.name)) order.push(server.name);
        byName.set(server.name, record);
      }
      continue;
    }
    topItems.push({ item, top: inspectTopLevelItem(item.text) });
  }

  for (const { item, top } of topItems) {
    if (top.unparseable || !top.id?.startsWith(INSERT_ID_PREFIX)) continue;
    const serverName = top.id.slice(INSERT_ID_PREFIX.length);
    if (!byName.has(serverName) || !topTargetsServer(top, serverName)) continue;
    let record = byName.get(serverName);
    if (top.hasDisabled) record.enabled = !(top.disabled === true);
    if (top.hasConfig) {
      const overrideParsed = parseInsertEntry(item.text, { strict: true, requireServerName: false, configIdx: top.configIdx });
      if (overrideParsed) record = overlayTopConfig(record, overrideParsed);
    }
    byName.set(serverName, record);
  }

  return order.map((name) => byName.get(name));
}

/**
 * Pull the `config:` block out of one `- insert:` child entry or top-level
 * override item, with strict duplicate/syntax validation across both top-level
 * config keys and nested maps (`env`, `headers`, `reconnect`, `oauth`).
 */
function parseInsertEntry(entryText, { strict = false, requireServerName = true, configIdx = -1 } = {}) {
  const lines = toLf(entryText).split('\n');
  let start = configIdx;
  if (start < 0) {
    start = lines.findIndex((line) => {
      const parsed = parseYamlKeyValueLine(line);
      return parsed && parsed.indent > 0 && parsed.key === 'config';
    });
  }
  if (start < 0) return null;
  const configLine = parseYamlKeyValueLine(lines[start]);
  if (!configLine || configLine.unparseable || configLine.unclosedQuote || configLine.malformed || configLine.valueText !== '') {
    return null;
  }
  const configIndent = configLine.indent;
  const config = {};
  let currentKey = null;
  let propIndent = -1;
  const seenKeys = new Set();
  const mapStack = [];

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= configIndent) break;
    if (propIndent < 0) propIndent = indent;
    if (indent > configIndent && indent < propIndent) {
      if (strict) return null;
      continue;
    }
    const listItem = line.match(/^\s*-\s+(.*)$/);
    if (listItem) {
      if (currentKey && indent > propIndent) {
        const target = config[currentKey];
        if (!Array.isArray(target)) {
          if (strict && target && typeof target === 'object' && Object.keys(target).length > 0) return null;
          config[currentKey] = [];
        }
        const split = splitValueAndComment(listItem[1]);
        if (strict && (split.unclosedQuote || split.malformed)) return null;
        config[currentKey].push(unquote(split.valueText));
      } else if (strict) {
        return null;
      }
      continue;
    }
    const pair = parseYamlKeyValueLine(line);
    if (!pair || pair.unparseable || pair.unclosedQuote || pair.malformed || pair.key === '<<') {
      if (strict) return null;
      continue;
    }
    const { key, valueText } = pair;
    if (indent === propIndent) {
      if (strict && seenKeys.has(key)) return null;
      seenKeys.add(key);
      mapStack.length = 0;
      if (valueText === '') {
        currentKey = key;
        config[key] = {};
        mapStack.push({ key, indent, obj: config[key], seen: new Set() });
      } else {
        currentKey = null;
        if (strict && isUnsupportedYamlScalar(valueText) && valueText !== '[]') return null;
        config[key] = valueText === '[]' ? [] : unquote(valueText);
      }
      continue;
    }
    while (mapStack.length > 0 && mapStack[mapStack.length - 1].indent >= indent) {
      mapStack.pop();
    }
    const parent = mapStack[mapStack.length - 1];
    if (!parent || Array.isArray(parent.obj)) {
      if (strict) return null;
      continue;
    }
    if (strict && parent.seen.has(key)) return null;
    parent.seen.add(key);
    if (valueText === '') {
      parent.obj[key] = {};
      mapStack.push({ key, indent, obj: parent.obj[key], seen: new Set() });
    } else {
      if (strict && isUnsupportedYamlScalar(valueText) && valueText !== '[]') return null;
      parent.obj[key] = valueText === '[]' ? [] : unquote(valueText);
    }
  }

  if (requireServerName && !config.serverName) return null;
  const dshOptions = decodeDshOptions(config);
  const extra = {};
  for (const key of DSH_PASSTHROUGH_KEYS) {
    if (config[key] !== undefined) extra[key] = config[key];
  }
  if (config.transport === 'streamable-http' && config.oauth !== undefined) {
    extra.oauth = config.oauth;
  }
  return {
    name: config.serverName,
    transport: config.transport === 'streamable-http' ? 'http-stream' : 'stdio',
    command: config.command,
    args: Array.isArray(config.args) ? config.args : config.args ? [config.args] : [],
    env: typeof config.env === 'object' && !Array.isArray(config.env) ? config.env : {},
    cwd: config.cwd,
    headers: typeof config.headers === 'object' && !Array.isArray(config.headers) ? config.headers : {},
    url: config.url,
    timeoutMs: typeof config.toolCallTimeoutMs === 'number' ? config.toolCallTimeoutMs : undefined,
    enabled: true,
    pending: true,
    toolLoading: dshOptions.toolLoading,
    catalogDescriptionMaxLength: dshOptions.catalogDescriptionMaxLength,
    dshOptions,
    extra,
    raw: config,
  };
}

function unquote(value) {
  const text = String(value).trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^'.*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}
