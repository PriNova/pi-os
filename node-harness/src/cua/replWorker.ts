import { stripTypeScriptTypes } from "node:module";
import { inspect as utilInspect } from "node:util";
import vm from "node:vm";
import type {
  CuaAccessibilityOptions,
  CuaActionResult,
  CuaAppInfo,
  CuaCapabilities,
  CuaClickOptions,
  CuaDesktopState,
  CuaDragOptions,
  CuaModifier,
  CuaMouseButton,
  CuaProgramImage,
  CuaScrollOptions,
  CuaSystemInputOptions,
  CuaWindowInfo,
  ParentToWorkerMessage,
  WorkerInspectedImage,
  WorkerToParentMessage,
} from "./types.js";

export const MAX_IMAGES_PER_CALL = 8;
export const MAX_TEXT_BYTES = 65_536;

// ---------------------------------------------------------------------------
// Lexer & top-level declaration persistence transform
// ---------------------------------------------------------------------------

type TokenType = "ident" | "number" | "string" | "template" | "regex" | "punct";

interface Token {
  type: TokenType;
  value: string;
  start: number;
  end: number;
  lineBreakBefore: boolean;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "in", "instanceof", "typeof", "void",
  "delete", "new", "await", "yield", "of", "else", "do",
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=",
  "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=",
  "&&=", "||=", "??=", "&&", "||", "??", "==", "!=", "===", "!==",
  "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "**", "&", "|", "^",
  "<<", ">>", ">>>", "!", "~", "=>", "...",
]);

const MULTI_CHAR_PUNCTS = [
  ">>>=", "===", "!==", ">>>", "...", "**=", "<<=", ">>=", "&&=", "||=", "??=",
  "=>", "?.", "??", "&&", "||", "**", "<<", ">>", "==", "!=", "<=", ">=",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
];

const CONTINUATION_AFTER_NEWLINE_PUNCTS = new Set([
  ".", "?.", "&&", "||", "??", "==", "!=", "===", "!==", "<", "<=", ">", ">=",
  "*", "/", "%", "**", "&", "|", "^", "<<", ">>", ">>>", "?", ":", ",", "=",
  "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=",
  "&&=", "||=", "??=",
]);

const CONTINUATION_BEFORE_NEWLINE_PUNCTS = new Set([
  "=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=",
  "&&=", "||=", "??=", "+", "-", "*", "/", "%", "**", "&&", "||", "??",
  "?", ":", ".", "?.", "=>", ",", "&", "|", "^", "<<", ">>", ">>>",
  "==", "!=", "===", "!==", "<", "<=", ">", ">=", "!", "~",
]);

const CONTINUATION_BEFORE_NEWLINE_KEYWORDS = new Set([
  "await", "typeof", "void", "delete", "new", "in", "instanceof", "of", "return", "throw",
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function canStartRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.type === "punct") return REGEX_PRECEDING_PUNCTS.has(prev.value);
  if (prev.type === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.type === "template" && prev.value.endsWith("${")) return true;
  return false;
}

function tokenizeJs(code: string): Token[] {
  const tokens: Token[] = [];
  const len = code.length;
  let pos = 0;
  let lineBreakBefore = false;

  // Track brace depth inside template literal `${ ... }` expressions.
  const templateBraceStack: number[] = [];

  const readTemplateChunk = (startPos: number, isStart: boolean): void => {
    let i = startPos;
    while (i < len) {
      const ch = code[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        tokens.push({
          type: "template",
          value: code.slice(isStart ? startPos - 1 : startPos, i),
          start: isStart ? startPos - 1 : startPos,
          end: i,
          lineBreakBefore,
        });
        lineBreakBefore = false;
        pos = i;
        return;
      }
      if (ch === "$" && code[i + 1] === "{") {
        i += 2;
        tokens.push({
          type: "template",
          value: code.slice(isStart ? startPos - 1 : startPos, i),
          start: isStart ? startPos - 1 : startPos,
          end: i,
          lineBreakBefore,
        });
        lineBreakBefore = false;
        templateBraceStack.push(0);
        pos = i;
        return;
      }
      i += 1;
    }
    tokens.push({
      type: "template",
      value: code.slice(isStart ? startPos - 1 : startPos, i),
      start: isStart ? startPos - 1 : startPos,
      end: i,
      lineBreakBefore,
    });
    lineBreakBefore = false;
    pos = i;
  };

  while (pos < len) {
    const ch = code[pos]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\r" || ch === "\n") {
      if (ch === "\n" || ch === "\r") lineBreakBefore = true;
      pos += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && code[pos + 1] === "/") {
      pos += 2;
      while (pos < len && code[pos] !== "\n" && code[pos] !== "\r") pos += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && code[pos + 1] === "*") {
      pos += 2;
      while (pos < len && !(code[pos] === "*" && code[pos + 1] === "/")) {
        if (code[pos] === "\n" || code[pos] === "\r") lineBreakBefore = true;
        pos += 1;
      }
      pos = Math.min(len, pos + 2);
      continue;
    }

    // Resume template literal when closing `${ ... }`
    if (ch === "}" && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
      templateBraceStack.pop();
      readTemplateChunk(pos + 1, false);
      continue;
    }

    // Strings
    if (ch === "'" || ch === "\"") {
      const start = pos;
      const quote = ch;
      pos += 1;
      while (pos < len) {
        const c = code[pos]!;
        if (c === "\\") {
          pos += 2;
          continue;
        }
        pos += 1;
        if (c === quote) break;
      }
      tokens.push({ type: "string", value: code.slice(start, pos), start, end: pos, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      pos += 1;
      readTemplateChunk(pos, true);
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const start = pos;
      pos += 1;
      let inClass = false;
      while (pos < len) {
        const c = code[pos]!;
        if (c === "\\") {
          pos += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          pos += 1;
          while (pos < len && isIdentPart(code[pos]!)) pos += 1;
          break;
        } else if (c === "\n" || c === "\r") {
          break;
        }
        pos += 1;
      }
      tokens.push({ type: "regex", value: code.slice(start, pos), start, end: pos, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && pos + 1 < len && isDigit(code[pos + 1]!))) {
      const start = pos;
      pos += 1;
      while (pos < len) {
        const c = code[pos]!;
        if (isIdentPart(c) || c === ".") {
          pos += 1;
          continue;
        }
        if ((c === "+" || c === "-") && (code[pos - 1] === "e" || code[pos - 1] === "E")) {
          pos += 1;
          continue;
        }
        break;
      }
      tokens.push({ type: "number", value: code.slice(start, pos), start, end: pos, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      const start = pos;
      pos += 1;
      while (pos < len && isIdentPart(code[pos]!)) pos += 1;
      tokens.push({ type: "ident", value: code.slice(start, pos), start, end: pos, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Track braces inside active template interpolation
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] = templateBraceStack[templateBraceStack.length - 1]! + 1;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] = templateBraceStack[templateBraceStack.length - 1]! - 1;
      }
    }

    // Punctuators
    let matched = ch;
    for (const op of MULTI_CHAR_PUNCTS) {
      if (code.startsWith(op, pos)) {
        matched = op;
        break;
      }
    }
    const start = pos;
    pos += matched.length;
    tokens.push({ type: "punct", value: matched, start, end: pos, lineBreakBefore });
    lineBreakBefore = false;
  }

  return tokens;
}

function skipBalanced(tokens: Token[], openIndex: number): number {
  const open = tokens[openIndex]?.value;
  const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : null;
  if (!close) return openIndex + 1;

  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const v = tokens[i]!.value;
    if (tokens[i]!.type === "punct") {
      if (v === open) depth += 1;
      else if (v === close) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
  }
  return tokens.length;
}

function isAsiBoundary(prev: Token | undefined, next: Token | undefined): boolean {
  if (!next || !next.lineBreakBefore || !prev) return false;
  if (prev.type === "punct" && CONTINUATION_BEFORE_NEWLINE_PUNCTS.has(prev.value)) return false;
  if (prev.type === "ident" && CONTINUATION_BEFORE_NEWLINE_KEYWORDS.has(prev.value)) return false;
  if (next.type === "punct" && CONTINUATION_AFTER_NEWLINE_PUNCTS.has(next.value)) return false;
  if (next.type === "ident" && (next.value === "in" || next.value === "instanceof")) return false;
  return true;
}

function extractBindingNames(patternTokens: Token[]): string[] {
  const names: string[] = [];

  const visit = (toks: Token[]): void => {
    if (toks.length === 0) return;

    // Strip leading `...` rest
    if (toks[0]!.type === "punct" && toks[0]!.value === "...") {
      visit(toks.slice(1));
      return;
    }

    // Strip default value `= expr` at depth 0
    let depth = 0;
    let eqIdx = -1;
    for (let i = 0; i < toks.length; i += 1) {
      const t = toks[i]!;
      if (t.type === "punct") {
        if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
        else if (t.value === ")" || t.value === "]" || t.value === "}") depth -= 1;
        else if (depth === 0 && t.value === "=") {
          eqIdx = i;
          break;
        }
      }
    }
    const lhs = eqIdx >= 0 ? toks.slice(0, eqIdx) : toks;
    if (lhs.length === 0) return;

    const first = lhs[0]!;
    if (first.type === "ident" && lhs.length === 1) {
      names.push(first.value);
      return;
    }

    if (first.type === "punct" && first.value === "[") {
      const inner = lhs.slice(1, lhs.length - 1);
      for (const part of splitTopLevel(inner, ",")) {
        visit(part);
      }
      return;
    }

    if (first.type === "punct" && first.value === "{") {
      const inner = lhs.slice(1, lhs.length - 1);
      for (const prop of splitTopLevel(inner, ",")) {
        if (prop.length === 0) continue;
        if (prop[0]!.type === "punct" && prop[0]!.value === "...") {
          visit(prop.slice(1));
          continue;
        }
        // Look for `:` at depth 0 before any `=`
        let pDepth = 0;
        let colonIdx = -1;
        for (let i = 0; i < prop.length; i += 1) {
          const t = prop[i]!;
          if (t.type === "punct") {
            if (t.value === "(" || t.value === "[" || t.value === "{") pDepth += 1;
            else if (t.value === ")" || t.value === "]" || t.value === "}") pDepth -= 1;
            else if (pDepth === 0 && t.value === ":") {
              colonIdx = i;
              break;
            } else if (pDepth === 0 && t.value === "=") {
              break;
            }
          }
        }
        if (colonIdx >= 0) {
          visit(prop.slice(colonIdx + 1));
        } else {
          // Shorthand `{ a }` or `{ a = defaultVal }`
          visit(prop);
        }
      }
    }
  };

  visit(patternTokens);
  return names;
}

function splitTopLevel(toks: Token[], sep: string): Token[][] {
  const parts: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const t of toks) {
    if (t.type === "punct") {
      if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
      else if (t.value === ")" || t.value === "]" || t.value === "}") depth -= 1;
      else if (depth === 0 && t.value === sep) {
        parts.push(current);
        current = [];
        continue;
      }
    }
    current.push(t);
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Transforms top-level `const`/`let`/`var`, `function`/`async function`, and
 * `class` declarations into assignments on `globalThis` so bindings persist
 * across REPL calls inside a `vm.Context` while preserving top-level `await`.
 */
export function transformTopLevelDeclarations(jsCode: string): string {
  const tokens = tokenizeJs(jsCode);
  const out: string[] = [];
  let i = 0;

  const scanExpressionEnd = (startIdx: number, stopOnComma: boolean): number => {
    let idx = startIdx;
    let depth = 0;
    while (idx < tokens.length) {
      const t = tokens[idx]!;
      if (depth === 0) {
        if (t.type === "punct" && t.value === ";") return idx;
        if (stopOnComma && t.type === "punct" && t.value === ",") return idx;
        if (idx > startIdx && isAsiBoundary(tokens[idx - 1], t)) return idx;
      }
      if (t.type === "punct") {
        if (t.value === "(" || t.value === "[" || t.value === "{") depth += 1;
        else if (t.value === ")" || t.value === "]" || t.value === "}") {
          if (depth === 0) return idx;
          depth -= 1;
        }
      }
      idx += 1;
    }
    return idx;
  };

  const skipStatement = (startIdx: number): number => {
    if (startIdx >= tokens.length) return startIdx;
    const t = tokens[startIdx]!;

    if (t.type === "punct" && t.value === ";") return startIdx + 1;
    if (t.type === "punct" && t.value === "{") return skipBalanced(tokens, startIdx);

    if (t.type === "ident") {
      if (t.value === "if") {
        let idx = startIdx + 1;
        if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
        idx = skipStatement(idx);
        if (tokens[idx]?.type === "ident" && tokens[idx]?.value === "else") {
          idx = skipStatement(idx + 1);
        }
        return idx;
      }
      if (t.value === "for") {
        let idx = startIdx + 1;
        if (tokens[idx]?.type === "ident" && tokens[idx]?.value === "await") idx += 1;
        if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
        return skipStatement(idx);
      }
      if (t.value === "while" || t.value === "with" || t.value === "switch") {
        let idx = startIdx + 1;
        if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
        return skipStatement(idx);
      }
      if (t.value === "do") {
        let idx = skipStatement(startIdx + 1);
        if (tokens[idx]?.type === "ident" && tokens[idx]?.value === "while") {
          idx += 1;
          if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
        }
        if (tokens[idx]?.type === "punct" && tokens[idx]?.value === ";") idx += 1;
        return idx;
      }
      if (t.value === "try") {
        let idx = startIdx + 1;
        if (tokens[idx]?.value === "{") idx = skipBalanced(tokens, idx);
        if (tokens[idx]?.type === "ident" && tokens[idx]?.value === "catch") {
          idx += 1;
          if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
          if (tokens[idx]?.value === "{") idx = skipBalanced(tokens, idx);
        }
        if (tokens[idx]?.type === "ident" && tokens[idx]?.value === "finally") {
          idx += 1;
          if (tokens[idx]?.value === "{") idx = skipBalanced(tokens, idx);
        }
        return idx;
      }
    }

    let end = scanExpressionEnd(startIdx, false);
    if (tokens[end]?.type === "punct" && tokens[end]?.value === ";") end += 1;
    return end;
  };

  while (i < tokens.length) {
    const tok = tokens[i]!;

    // 1. Variable declaration: const / let / var
    const isVarDecl =
      tok.type === "ident" &&
      (tok.value === "const" ||
        tok.value === "var" ||
        (tok.value === "let" &&
          tokens[i + 1] !== undefined &&
          (tokens[i + 1]!.type === "ident" ||
            (tokens[i + 1]!.type === "punct" &&
              (tokens[i + 1]!.value === "{" || tokens[i + 1]!.value === "[")))));

    if (isVarDecl) {
      const keyword = tok.value;
      i += 1;
      const declSnippets: string[] = [];

      while (i < tokens.length) {
        const target = tokens[i]!;
        if (target.type === "ident") {
          const name = target.value;
          i += 1;
          if (tokens[i]?.type === "punct" && tokens[i]?.value === "=") {
            i += 1;
            const initStartIdx = i;
            const initEndIdx = scanExpressionEnd(initStartIdx, true);
            const initText =
              initStartIdx < initEndIdx
                ? jsCode.slice(tokens[initStartIdx]!.start, tokens[initEndIdx - 1]!.end)
                : "undefined";
            if (keyword === "var") {
              // Preserve `var` hoisting semantics for TypeScript enums like `(E || {})`
              declSnippets.push(
                `if (!(${JSON.stringify(name)} in globalThis)) globalThis.${name} = undefined; globalThis.${name} = ${initText};`,
              );
            } else {
              declSnippets.push(`globalThis.${name} = ${initText};`);
            }
            i = initEndIdx;
          } else {
            declSnippets.push(`globalThis.${name} = undefined;`);
          }
        } else if (target.type === "punct" && (target.value === "{" || target.value === "[")) {
          const patternEndIdx = skipBalanced(tokens, i);
          const patternTokens = tokens.slice(i, patternEndIdx);
          const patternText = jsCode.slice(tokens[i]!.start, tokens[patternEndIdx - 1]!.end);
          const names = extractBindingNames(patternTokens);
          i = patternEndIdx;
          if (tokens[i]?.type === "punct" && tokens[i]?.value === "=") {
            i += 1;
            const initStartIdx = i;
            const initEndIdx = scanExpressionEnd(initStartIdx, true);
            const initText =
              initStartIdx < initEndIdx
                ? jsCode.slice(tokens[initStartIdx]!.start, tokens[initEndIdx - 1]!.end)
                : "undefined";
            const assigns = names.map((n) => `globalThis.${n} = ${n};`).join(" ");
            declSnippets.push(`;{ const ${patternText} = ${initText}; ${assigns} }`);
            i = initEndIdx;
          } else {
            break;
          }
        } else {
          break;
        }

        if (tokens[i]?.type === "punct" && tokens[i]?.value === ",") {
          i += 1;
          continue;
        }
        if (tokens[i]?.type === "punct" && tokens[i]?.value === ";") {
          i += 1;
        }
        break;
      }

      out.push(declSnippets.join("\n"));
      continue;
    }

    // 2. Function / async function declaration
    const isAsyncFn =
      tok.type === "ident" &&
      tok.value === "async" &&
      tokens[i + 1]?.type === "ident" &&
      tokens[i + 1]?.value === "function" &&
      !tokens[i + 1]!.lineBreakBefore;
    const isFn = tok.type === "ident" && tok.value === "function";

    if (isAsyncFn || isFn) {
      const stmtStart = tok.start;
      let idx = isAsyncFn ? i + 2 : i + 1;
      if (tokens[idx]?.type === "punct" && tokens[idx]?.value === "*") idx += 1;
      const nameTok = tokens[idx];
      if (nameTok?.type === "ident") {
        idx += 1;
        if (tokens[idx]?.value === "(") idx = skipBalanced(tokens, idx);
        if (tokens[idx]?.value === "{") idx = skipBalanced(tokens, idx);
        const stmtText = jsCode.slice(stmtStart, tokens[idx - 1]!.end);
        out.push(`globalThis.${nameTok.value} = ${stmtText};`);
        if (tokens[idx]?.type === "punct" && tokens[idx]?.value === ";") idx += 1;
        i = idx;
        continue;
      }
    }

    // 3. Class declaration
    if (tok.type === "ident" && tok.value === "class" && tokens[i + 1]?.type === "ident") {
      const stmtStart = tok.start;
      const nameTok = tokens[i + 1]!;
      let idx = i + 2;
      let depth = 0;
      while (idx < tokens.length) {
        const cur = tokens[idx]!;
        if (cur.type === "punct") {
          if (cur.value === "(" || cur.value === "[") depth += 1;
          else if (cur.value === ")" || cur.value === "]") depth -= 1;
          else if (cur.value === "{" && depth === 0) {
            idx = skipBalanced(tokens, idx);
            break;
          }
        }
        idx += 1;
      }
      const stmtText = jsCode.slice(stmtStart, tokens[idx - 1]!.end);
      out.push(`globalThis.${nameTok.value} = ${stmtText};`);
      if (tokens[idx]?.type === "punct" && tokens[idx]?.value === ";") idx += 1;
      i = idx;
      continue;
    }

    // 4. Other top-level statement — copy verbatim
    const endIdx = skipStatement(i);
    if (endIdx <= i) {
      out.push(jsCode.slice(tok.start, tok.end));
      i += 1;
    } else {
      out.push(jsCode.slice(tok.start, tokens[endIdx - 1]!.end));
      i = endIdx;
    }
  }

  return out.join("\n");
}

export function prepareReplCode(source: string): string {
  const stripped = stripTypeScriptTypes(source, { mode: "transform" });
  const transformed = transformTopLevelDeclarations(stripped);
  return `(async () => {\n${transformed}\n})()`;
}

// ---------------------------------------------------------------------------
// Output collector & inspect()
// ---------------------------------------------------------------------------

interface EvalCollector {
  textOutputs: string[];
  textBytes: number;
  truncatedText: boolean;
  images: WorkerInspectedImage[];
  droppedImages: number;
}

function createCollector(): EvalCollector {
  return {
    textOutputs: [],
    textBytes: 0,
    truncatedText: false,
    images: [],
    droppedImages: 0,
  };
}

function isCuaProgramImage(value: unknown): value is CuaProgramImage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.__cuaImage === true &&
    (typeof candidate.imageRef === "string" || typeof candidate.data === "string")
  );
}

function sanitizeNestedImages(
  value: unknown,
  vmObjectProto?: object | null,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isCuaProgramImage(value)) {
    const label = value.windowId ? ` windowId=${value.windowId}` : "";
    const detail =
      typeof value.data === "string"
        ? ` (${value.data.length} b64 chars)`
        : typeof value.imageRef === "string"
          ? ` ref=${value.imageRef}`
          : "";
    return `[CuaProgramImage ${value.width}x${value.height}${label}${detail} — pass to inspect(img) to view]`;
  }
  if (seen.has(value)) return "[Circular]";
  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => sanitizeNestedImages(item, vmObjectProto, seen));
  }
  const proto = Object.getPrototypeOf(value);
  if (
    proto === Object.prototype ||
    proto === null ||
    (vmObjectProto != null && proto === vmObjectProto)
  ) {
    seen.add(value);
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = sanitizeNestedImages(v, vmObjectProto, seen);
    }
    return copy;
  }
  return value;
}

function formatValue(value: unknown, vmObjectProto?: object | null): string {
  if (typeof value === "string") return value;
  return utilInspect(sanitizeNestedImages(value, vmObjectProto), {
    depth: 6,
    maxArrayLength: 100,
    maxStringLength: 10_000,
    breakLength: 120,
    compact: false,
  });
}

function appendText(collector: EvalCollector, text: string): void {
  if (collector.textBytes >= MAX_TEXT_BYTES) {
    collector.truncatedText = true;
    return;
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (collector.textBytes + bytes <= MAX_TEXT_BYTES) {
    collector.textOutputs.push(text);
    collector.textBytes += bytes;
    return;
  }
  const remaining = MAX_TEXT_BYTES - collector.textBytes;
  if (remaining > 0) {
    const buf = Buffer.from(text, "utf8").subarray(0, remaining);
    collector.textOutputs.push(buf.toString("utf8"));
  }
  collector.textBytes = MAX_TEXT_BYTES;
  collector.truncatedText = true;
}

function appendImage(collector: EvalCollector, img: CuaProgramImage): void {
  if (collector.images.length >= MAX_IMAGES_PER_CALL) {
    collector.droppedImages += 1;
    return;
  }
  collector.images.push({
    mimeType: "image/png",
    ...(img.imageRef
      ? { imageRef: img.imageRef }
      : typeof img.data === "string"
        ? { data: img.data }
        : {}),
    width: typeof img.width === "number" ? img.width : 0,
    height: typeof img.height === "number" ? img.height : 0,
    ...(img.windowId ? { label: `window:${img.windowId}` } : {}),
  });
}

// ---------------------------------------------------------------------------
// CUA RPC proxy API exposed to sandbox as global `cua`
// ---------------------------------------------------------------------------

type RpcFn = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

function createCuaWindowProxy(
  rpc: RpcFn,
  appHandle: string,
  windowId: string,
  pid: number,
) {
  return Object.freeze({
    appHandle,
    windowId,
    pid,
    activate(): Promise<CuaActionResult> {
      return rpc("window.activate", { appHandle, windowId });
    },
    getAccessibilityTree(options?: CuaAccessibilityOptions): Promise<string> {
      return rpc("window.getAccessibilityTree", {
        ...(options ?? {}),
        appHandle,
        windowId,
      });
    },
    getScreenshot(): Promise<CuaProgramImage> {
      return rpc("window.getScreenshot", { appHandle, windowId });
    },
    invoke(elementId: string, options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.invoke", { ...(options ?? {}), appHandle, windowId, elementId });
    },
    setValue(elementId: string, value: string, options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.setValue", { ...(options ?? {}), appHandle, windowId, elementId, value });
    },
    invokeMenu(path: string[], options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.invokeMenu", {
        ...(options ?? {}),
        appHandle,
        windowId,
        path,
      });
    },
    click(
      targetOrX: string | { elementId: string } | { x: number; y: number; captureId?: string } | number,
      optionsOrY?: CuaClickOptions | number,
      maybeOptions?: CuaClickOptions,
    ): Promise<CuaActionResult> {
      let target: { elementId: string } | { x: number; y: number; captureId?: string };
      let options: CuaClickOptions | undefined;
      if (typeof targetOrX === "number" && typeof optionsOrY === "number") {
        target = { x: targetOrX, y: optionsOrY };
        options = maybeOptions;
      } else if (typeof targetOrX === "string") {
        target = { elementId: targetOrX };
        options = typeof optionsOrY === "object" ? optionsOrY : undefined;
      } else {
        target = targetOrX as { elementId: string } | { x: number; y: number; captureId?: string };
        options = typeof optionsOrY === "object" ? optionsOrY : undefined;
      }
      return rpc("window.click", {
        ...(options ?? {}),
        appHandle,
        windowId,
        target,
      });
    },
    mouseMove(
      targetOrX: { x: number; y: number } | [number, number] | number,
      maybeYOrOpts?: number | CuaSystemInputOptions,
      maybeOpts?: CuaSystemInputOptions,
    ): Promise<CuaActionResult> {
      const target =
        typeof targetOrX === "number" && typeof maybeYOrOpts === "number"
          ? { x: targetOrX, y: maybeYOrOpts }
          : targetOrX;
      const options =
        typeof targetOrX === "number" && typeof maybeYOrOpts === "number"
          ? maybeOpts
          : typeof maybeYOrOpts === "object"
            ? maybeYOrOpts
            : undefined;
      return rpc("window.mouseMove", { ...(options ?? {}), appHandle, windowId, target });
    },
    drag(
      from: { x: number; y: number } | [number, number],
      to: { x: number; y: number } | [number, number],
      options?: CuaDragOptions,
    ): Promise<CuaActionResult> {
      return rpc("window.drag", {
        ...(options ?? {}),
        appHandle,
        windowId,
        from,
        to,
      });
    },
    scroll(options: CuaScrollOptions): Promise<CuaActionResult> {
      return rpc("window.scroll", {
        ...(options ?? {}),
        appHandle,
        windowId,
      });
    },
    pressKey(
      key: string,
      options?: { modifiers?: CuaModifier[]; useSystemInput?: boolean },
    ): Promise<CuaActionResult> {
      return rpc("window.pressKey", {
        ...(options ?? {}),
        appHandle,
        windowId,
        key,
      });
    },
    hotkey(keys: string[], options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.hotkey", {
        ...(options ?? {}),
        appHandle,
        windowId,
        keys,
      });
    },
    typeText(text: string, options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.typeText", {
        ...(options ?? {}),
        appHandle,
        windowId,
        text,
      });
    },
    paste(text: string, options?: CuaSystemInputOptions): Promise<CuaActionResult> {
      return rpc("window.paste", {
        ...(options ?? {}),
        appHandle,
        windowId,
        text,
      });
    },
  });
}

function createCuaAppProxy(rpc: RpcFn, appHandle: string, info: CuaAppInfo) {
  return Object.freeze({
    appHandle,
    info,
    launch(): Promise<CuaActionResult> {
      return rpc("app.launch", { appHandle });
    },
    activate(): Promise<CuaActionResult> {
      return rpc("app.activate", { appHandle });
    },
    getWindows(): Promise<CuaWindowInfo[]> {
      return rpc("app.getWindows", { appHandle });
    },
    async getWindow(windowId?: string) {
      const res = await rpc<{ windowId: string; pid: number; appHandle: string }>(
        "app.getWindow",
        windowId !== undefined ? { appHandle, windowId } : { appHandle },
      );
      return createCuaWindowProxy(rpc, res.appHandle ?? appHandle, res.windowId, res.pid);
    },
  });
}

function createCuaApi(rpc: RpcFn) {
  return Object.freeze({
    getCapabilities(): Promise<CuaCapabilities> {
      return rpc("getCapabilities", {});
    },
    listApps(): Promise<CuaAppInfo[]> {
      return rpc("listApps", {});
    },
    findApps(query?: string | null): Promise<CuaAppInfo[]> {
      return rpc("findApps", { query: query ?? null });
    },
    getState(): Promise<unknown> {
      return rpc("getState", {});
    },
    listWindows(filter?: { pid?: number; onScreenOnly?: boolean }): Promise<CuaWindowInfo[]> {
      return rpc("listWindows", filter ? { ...filter } : {});
    },
    getScreenSize(): Promise<{ width: number; height: number }> {
      return rpc("getScreenSize", {});
    },
    getDesktopState(options?: { includeScreenshot?: boolean }): Promise<CuaDesktopState> {
      return rpc("getDesktopState", options ? { ...options } : {});
    },
    clickDesktop(
      xOrOpts:
        | number
        | { x: number; y: number; mouseButton?: CuaMouseButton; clickCount?: number; modifiers?: CuaModifier[] },
      y?: number,
      options?: { mouseButton?: CuaMouseButton; clickCount?: number; modifiers?: CuaModifier[] },
    ): Promise<CuaActionResult> {
      if (typeof xOrOpts === "object" && xOrOpts !== null) {
        return rpc("clickDesktop", { ...xOrOpts });
      }
      return rpc("clickDesktop", {
        ...(options ?? {}),
        x: xOrOpts,
        y,
      });
    },
    pressKeyDesktop(
      key: string,
      options?: { modifiers?: CuaModifier[] } | CuaModifier[],
    ): Promise<CuaActionResult> {
      const modifiers = Array.isArray(options) ? options : options?.modifiers;
      return rpc("pressKeyDesktop", {
        key,
        ...(modifiers ? { modifiers } : {}),
      });
    },
    hotkeyDesktop(keys: string[] | string, ...rest: string[]): Promise<CuaActionResult> {
      const resolved = Array.isArray(keys) ? keys : [keys, ...rest];
      return rpc("hotkeyDesktop", { keys: resolved });
    },
    async getApp(selector: string) {
      const res = await rpc<{ appHandle: string; app: CuaAppInfo }>("getApp", { selector });
      return createCuaAppProxy(rpc, res.appHandle, res.app);
    },
  });
}

// ---------------------------------------------------------------------------
// Worker IPC bootstrap
// ---------------------------------------------------------------------------

function sendToParent(msg: WorkerToParentMessage): void {
  if (process.connected && typeof process.send === "function") {
    try {
      process.send(msg, () => {});
    } catch {
      /* channel closed */
    }
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ? err.stack : `${err.name}: ${err.message}`;
  }
  return String(err);
}

function startWorker(): void {
  let rpcCounter = 0;
  const pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  let currentCollector: EvalCollector | null = null;
  let vmObjectProto: object | null = null;

  const rpc: RpcFn = <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    const id = String(++rpcCounter);
    return new Promise<T>((resolve, reject) => {
      pendingRpc.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      sendToParent({ type: "rpc", id, method, params });
    });
  };

  const inspectFn = (...values: unknown[]): void => {
    const collector = currentCollector;
    if (!collector) return;
    const textParts: string[] = [];
    for (const value of values) {
      if (isCuaProgramImage(value)) {
        if (textParts.length > 0) {
          appendText(collector, textParts.join(" "));
          textParts.length = 0;
        }
        appendImage(collector, value);
      } else {
        textParts.push(formatValue(value, vmObjectProto));
      }
    }
    if (textParts.length > 0) {
      appendText(collector, textParts.join(" "));
    }
  };

  const makeConsoleFn =
    (prefix = "") =>
    (...args: unknown[]): void => {
      const collector = currentCollector;
      if (!collector) return;
      const line = args.map((a) => formatValue(a, vmObjectProto)).join(" ");
      appendText(collector, prefix ? `${prefix}${line}` : line);
    };

  const sandboxConsole = Object.freeze({
    log: makeConsoleFn(""),
    info: makeConsoleFn(""),
    debug: makeConsoleFn(""),
    warn: makeConsoleFn("[warn] "),
    error: makeConsoleFn("[error] "),
  });

  const sandbox: Record<string, unknown> = {
    cua: createCuaApi(rpc),
    inspect: inspectFn,
    console: sandboxConsole,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    Buffer,
    TextEncoder,
    TextDecoder,
    AbortController,
    structuredClone,
  };

  const context = vm.createContext(sandbox);
  vmObjectProto = vm.runInContext("Object.prototype", context) as object;

  process.on("unhandledRejection", (reason) => {
    if (currentCollector) {
      appendText(currentCollector, `[unhandledRejection] ${formatError(reason)}`);
    }
  });

  let evalCount = 0;

  process.on("message", async (raw: unknown) => {
    const msg = raw as ParentToWorkerMessage;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "rpc_result") {
      const pending = pendingRpc.get(msg.id);
      if (!pending) return;
      pendingRpc.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.value);
      } else {
        const message =
          msg.code && !msg.message.startsWith(`${msg.code}:`)
            ? `${msg.code}: ${msg.message}`
            : msg.message;
        const err = new Error(message) as Error & { code?: string };
        if (msg.code) err.code = msg.code;
        pending.reject(err);
      }
      return;
    }

    if (msg.type === "eval") {
      const collector = createCollector();
      currentCollector = collector;
      evalCount += 1;
      try {
        const wrapped = prepareReplCode(msg.code);
        const script = new vm.Script(wrapped, {
          filename: `cua-repl-${evalCount}.ts`,
        });
        const resultPromise = script.runInContext(context);
        await resultPromise;
        currentCollector = null;
        sendToParent({
          type: "eval_done",
          id: msg.id,
          ok: true,
          textOutputs: collector.textOutputs,
          images: collector.images,
          truncatedText: collector.truncatedText,
          droppedImages: collector.droppedImages,
        });
      } catch (err) {
        currentCollector = null;
        sendToParent({
          type: "eval_done",
          id: msg.id,
          ok: false,
          error: formatError(err),
          textOutputs: collector.textOutputs,
          images: collector.images,
          truncatedText: collector.truncatedText,
          droppedImages: collector.droppedImages,
        });
      }
    }
  });

  process.on("disconnect", () => {
    process.exit(0);
  });

  sendToParent({ type: "ready" });
}

if (typeof process.send === "function") {
  startWorker();
}
