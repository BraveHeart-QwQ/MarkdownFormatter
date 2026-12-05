//===----------------------------------------------------------------------===//
//
// @desc    : 组装 unified pipeline 的入口文件
//
//===----------------------------------------------------------------------===//

import { remark } from "remark";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { Root } from "mdast";
import { visit } from "unist-util-visit";
import type { FormatterConfig } from "./config.js";
import { buildHandlers, buildJoinFunctions } from "./handlers/index.js";
import { remarkFormatter } from "./plugins/index.js";

// ── Step 2: 预处理 ─────────────────────────────────────────────────────────────

/**
 * 在解析前对 Markdown 原始文本进行预处理（文本层面）。
 *
 * - 统一换行符（CRLF / CR → LF），取下固定结尾
 * - 清理代码围栏外的行尾空白，规范列表标记并保护未闭合的公式围栏
 */
export function preprocess(input: string, config: FormatterConfig): string {
    let text = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    text = stripCustomEnding(text, config);
    if (config.other.trimTrailingWhitespace) {
        text = trimTrailingWhitespaceOutsideCodeFences(text);
    }
    text = normalizeListMarkerSpacing(text);
    text = protectUnclosedMathFences(text);
    return text;
}

function stripLeadingBlockquoteMarkers(line: string): string {
    let rest = line;
    while (true) {
        const marker = /^\s{0,3}> ?/.exec(rest);
        if (!marker) break;
        rest = rest.slice(marker[0].length);
    }
    return rest;
}

function getFenceMarker(line: string): { char: string; len: number; closing: boolean } | null {
    const normalized = stripLeadingBlockquoteMarkers(line);
    const match = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(normalized);
    if (!match) return null;
    return { char: match[1][0], len: match[1].length, closing: normalized.trim() === match[1] };
}

function trimTrailingWhitespaceOutsideCodeFences(text: string): string {
    const lines = text.split("\n");
    let fenceChar = "";
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fenceMarker = getFenceMarker(line);

        if (fenceMarker) {
            const { char, len } = fenceMarker;
            if (!fenceChar) {
                fenceChar = char;
                fenceLen = len;
            } else if (fenceMarker.closing && char === fenceChar && len >= fenceLen) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }

        if (fenceChar) continue;
        lines[i] = line.replace(/[^\S\n]+$/g, "");
    }

    return lines.join("\n");
}

/**
 * 规范化列表标记符后的空格：`-   text` → `- text`、`1.   text` → `1. text`。
 *
 * 宽标记（多余空格）会使 parser 将内容起始列推到更深的位置，
 * 导致后续缩进续行和子内容（如表格）被排除在列表项之外。
 * 在解析前统一为单空格，确保 parser 生成正确的 AST。
 */
function normalizeListMarkerSpacing(text: string): string {
    const lines = text.split('\n');
    let fenceChar = '';
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // 跟踪 fenced code block（避免修改代码块内容）
        const fenceMarker = getFenceMarker(line);
        if (fenceMarker) {
            const { char, len } = fenceMarker;
            if (!fenceChar) {
                fenceChar = char;
                fenceLen = len;
            } else if (fenceMarker.closing && char === fenceChar && len >= fenceLen) {
                fenceChar = '';
                fenceLen = 0;
            }
            continue;
        }
        if (fenceChar) continue;

        // 无序列表：`-   text` → `- text`
        lines[i] = line.replace(/^(\s*[-*+]) {2,}(?=\S)/, '$1 ');
        // 有序列表：`1.   text` → `1. text`
        lines[i] = lines[i].replace(/^(\s*\d+[.)]) {2,}(?=\S)/, '$1 ');
    }

    return lines.join('\n');
}


/**
 * Escape lone `$$` lines that have no matching closing fence (neither a
 * standalone `$$` line nor a line ending with `$$`) so remark-math doesn't
 * consume the rest of the document as math content.
 */
function protectUnclosedMathFences(text: string): string {
    const lines = text.split('\n');
    let inCodeFence = false;
    let codeFenceChar = '';
    let codeFenceLen = 0;
    let inMathBlock = false;
    let mathBlockEnd = -1;

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();

        if (!inMathBlock) {
            const fenceMarker = getFenceMarker(lines[i]);
            if (fenceMarker) {
                const { char, len } = fenceMarker;
                if (!inCodeFence) {
                    inCodeFence = true;
                    codeFenceChar = char;
                    codeFenceLen = len;
                } else if (fenceMarker.closing && char === codeFenceChar && len >= codeFenceLen) {
                    inCodeFence = false;
                    codeFenceChar = '';
                    codeFenceLen = 0;
                }
                continue;
            }
            if (inCodeFence) continue;
        }

        if (inMathBlock) {
            if (i === mathBlockEnd) inMathBlock = false;
            continue;
        }

        if (trimmed === '$$') {
            let closingIdx = -1;
            for (let j = i + 1; j < lines.length; j++) {
                const jTrimmed = lines[j].trim();
                if (jTrimmed === '$$') { closingIdx = j; break; }
                if (/\$\$+$/.test(jTrimmed)) { closingIdx = j; break; }
            }
            if (closingIdx !== -1) {
                inMathBlock = true;
                mathBlockEnd = closingIdx;
            } else {
                lines[i] = lines[i].replace('$$', '\\$\\$');
            }
        } else if (/^\$\$[^$]/.test(trimmed) && !/\$\$+$/.test(trimmed)) {
            // $$<meta> opener (not-empty meta, not a single-line $$...$$)
            let closingIdx = -1;
            let closingIsInline = false;
            for (let j = i + 1; j < lines.length; j++) {
                const jTrimmed = lines[j].trim();
                if (jTrimmed === '$$') { closingIdx = j; closingIsInline = false; break; }
                if (/\$\$+$/.test(jTrimmed)) { closingIdx = j; closingIsInline = true; break; }
            }
            if (closingIdx !== -1) {
                if (closingIsInline && closingIdx + 1 < lines.length) {
                    // Split inline closing "equation$$" -> "equation\n$$" so remark-math
                    // can recognize the closing fence and doesn't consume trailing content.
                    // Preserve leading whitespace so the inserted fence stays within the
                    // same indentation context (e.g. inside a list item).
                    const dollarMatch = /\$\$+$/.exec(lines[closingIdx])!;
                    const leadingWS = /^\s*/.exec(lines[closingIdx])![0];
                    lines[closingIdx] = lines[closingIdx].slice(0, -dollarMatch[0].length).trimEnd();
                    lines.splice(closingIdx + 1, 0, leadingWS + dollarMatch[0]);
                    inMathBlock = true;
                    mathBlockEnd = closingIdx + 1;
                } else {
                    inMathBlock = true;
                    mathBlockEnd = closingIdx;
                }
            } else {
                lines[i] = lines[i].replace("$$", "\\$\\$");
            }
        }
    }
    return lines.join('\n');
}

/**
 * 修复列表中未被解析为独立块的围栏代码和 details 后续块
 */
function repairListBlocks(tree: Root, source: string): string {
    const lines = source.split("\n");
    const indent = /^ */;
    const orderedMarker = /^ *(\d{1,9}[.)])[ \t]+/;
    const indentation = (line: string) => indent.exec(line)![0].length;
    const shifts = new Map<number, number>();
    const detailsBreaks = new Set<number>();
    const shift = (start: number, end: number) => {
        for (let i = start; i <= end; i++) {
            if (lines[i].trim()) shifts.set(i, (shifts.get(i) ?? 0) + 1);
        }
    };

    visit(tree, "paragraph", (paragraph, index, parent) => {
        if (!paragraph.position || !parent || index === undefined) return;
        const first = paragraph.position.start.line - 1;
        const previous = parent.children[index - 1];
        const afterOrderedList = parent.type === "root" && previous?.type === "list" && previous.ordered;
        const item = afterOrderedList ? previous.children.at(-1)
            : parent.type === "listItem" ? parent : undefined;
        const itemStart = item?.position?.start.line;
        if (itemStart === undefined) return;
        const marker = orderedMarker.exec(lines[itemStart - 1])?.[0];
        if (!marker) return;
        const shortIndent = marker.length - 1;

        for (const child of paragraph.children) {
            if (child.type !== "inlineCode" || !child.position) continue;
            const start = child.position.start.line - 1;
            const end = child.position.end.line - 1;
            if (end <= start || start <= first) continue;
            const open = /^ +(`{3,})[^`]*$/.exec(lines[start]);
            if (!open || lines[end].trim() !== open[1] || indentation(lines[end]) !== indentation(lines[start])) continue;
            if (afterOrderedList && indentation(lines[first]) === shortIndent
                && indentation(lines[start]) > shortIndent
                && lines.slice(first, start).every(line => !line.trim() || indentation(line) >= shortIndent)) {
                // 续段、代码和紧随其后的子块使用同一层级的缩进
                let last = first;
                while (last + 1 < lines.length
                    && (!lines[last + 1].trim() || indentation(lines[last + 1]) >= shortIndent)) last++;
                if (end <= last) {
                    shift(first, last);
                    break;
                }
            }
            if (parent.type === "listItem" && indentation(lines[start]) === shortIndent
                && lines.slice(start + 1, end).every(line => !line.trim() || indentation(line) >= shortIndent)) {
                shift(start, end);
            }
        }
    });

    visit(tree, "html", (html, _index, parent) => {
        if (parent?.type !== "listItem" || !html.position) return;
        // HTML 块会读到下一个空行，先把紧接在 </details> 后的块分开
        for (let i = html.position.start.line - 1; i < html.position.end.line - 1; i++) {
            if (/^ *<\/details> *$/i.test(lines[i])
                && /^ *(?:`{3,}|~{3,}|\$\$|>|#{1,6}[ \t]|<details\b)/i.test(lines[i + 1])) {
                detailsBreaks.add(i);
            }
        }
    });
    for (const [line, count] of shifts) lines[line] = " ".repeat(count) + lines[line];
    for (const line of detailsBreaks) lines[line] += "\n";
    return shifts.size === 0 && detailsBreaks.size === 0 ? source : lines.join("\n");
}

/**
 * 记录代码块原有的围栏形式，供输出阶段保留
 */
function remarkTrackCodeFenced() {
    return function (tree: Root, file: { value: string | Uint8Array }) {
        const src = String(file.value);
        visit(tree, "code", node => {
            const offset = node.position?.start.offset;
            if (offset === undefined) return;
            (node.data ??= {}).originallyFenced = /^(```|~~~)/.test(src.slice(offset, offset + 3));
        });
    };
}

/**
 * Records the original delimiter (`$` or `$$`) on each inlineMath node, and
 * the raw meta string on each math block node (before remark escape-processes it),
 * so handlers can reproduce the faithfully.
 */
function remarkPreserveMathMarkers() {
    return function (tree: unknown, file: { value: string | Uint8Array }) {
        const src = String(file.value);
        const lines = src.split("\n");
        const lineOffsets: number[] = [];
        let offset = 0;
        for (const line of lines) {
            lineOffsets.push(offset);
            offset += line.length + 1;
        }

        visit(tree as Parameters<typeof visit>[0], "inlineMath", (node: unknown) => {
            const n = node as { position?: { start: { line: number; column: number } }; data?: Record<string, unknown> };
            if (!n.position) return;
            const nodeOffset = lineOffsets[n.position.start.line - 1] + n.position.start.column - 1;
            const marker = src[nodeOffset + 1] === "$" ? "$$" : "$";
            n.data = { ...(n.data ?? {}), marker };
        });

        // Preserve raw meta from the opening fence line of block math nodes.
        // remark processes escape sequences in meta (e.g. \{ -> {), so we re-read
        // the raw source to avoid losing backslashes inside LaTeX meta strings.
        visit(tree as Parameters<typeof visit>[0], "math", (node: unknown) => {
            const n = node as { position?: { start: { line: number; column: number } }; data?: Record<string, unknown> };
            if (!n.position) return;
            const lineIdx = n.position.start.line - 1;
            if (lineIdx < 0 || lineIdx >= lines.length) return;
            const match = lines[lineIdx].match(/^\s*\$\$(.*)$/);
            if (match) {
                n.data = { ...(n.data ?? {}), rawMeta: match[1] };
            }
        });

        // Preserve whether each blockquote marker used `>` or `> ` in source,
        // so stringify can keep edge-case spacing unchanged.
        visit(tree as Parameters<typeof visit>[0], "blockquote", (node: unknown) => {
            const n = node as { position?: { start: { line: number; column: number } }; data?: Record<string, unknown> };
            if (!n.position) return;
            const lineIdx = n.position.start.line - 1;
            if (lineIdx < 0 || lineIdx >= lines.length) return;
            const line = lines[lineIdx];
            const markerIdx = n.position.start.column - 1;
            if (markerIdx < 0 || markerIdx >= line.length) return;
            if (line[markerIdx] !== ">") return;

            const spaceAfterMarker = line[markerIdx + 1] === " ";
            n.data = { ...(n.data ?? {}), blockquoteSpaceAfterMarker: spaceAfterMarker };
        });

    };
}

// ── Step 6: 后处理 ─────────────────────────────────────────────────────────────

/**
 * 在 stringify 后对输出文本进行后处理（文本层面）。
 *
 * - 清理末尾空白并追加配置的固定结尾
 */
export function postprocess(output: string, config: FormatterConfig): string {
    let result = output;
    if (config.other.trimTrailingWhitespace) {
        result = trimTrailingWhitespaceOutsideCodeFences(result);
    }
    result = result.trimEnd();

    if (config.other.enableCustomEnding && config.other.customEnding != null) {
        const spacingLines = "\n".repeat(config.other.spacingLineBeforeCustomEnding);
        result += spacingLines + config.other.customEnding.replace(/\r\n?/g, "\n") + "\n";
    }

    return result;
}

/** 在解析前取下固定结尾，避免结尾内容被当作普通 Markdown 格式化 */
function stripCustomEnding(source: string, config: FormatterConfig): string {
    if (!config.other.enableCustomEnding || config.other.customEnding == null) return source;
    const ending = config.other.customEnding.replace(/\r\n?/g, "\n").trimEnd();
    const trimmed = source.trimEnd();
    return ending && trimmed.endsWith(ending) ? trimmed.slice(0, -ending.length).trimEnd() : source;
}

// ── Steps 3–5: unified pipeline ───────────────────────────────────────────────

/**
 * 构建 unified 处理器：
 *   remark ( parse ) → remarkGfm → remarkFormatter ( AST 变换 ) → stringify
 *
 * stringify 阶段通过 settings.handlers 注入自定义 handler，利用节点上的
 * ExtraData 实现精细化格式化输出。
 */
function buildProcessor(config: FormatterConfig) {
    const settings: Record<string, unknown> = {
        handlers: buildHandlers(config),
        join: buildJoinFunctions(config),
    };

    // parseIndentAsCodeBlock:
    //   true  → fences:true（输出 fenced code block，也是 remark 默认行为）
    //   false → fences:false（保留缩进格式输出）
    settings.fences = config.blockIndent.parseIndentAsCodeBlock;
    settings.rule = "-";

    if (config.list.enabled) {
        settings.bullet = config.list.unorderedMarker;
        settings.incrementListMarker = config.list.orderedStyle === "sequential";
    }

    return remark()
        .use(remarkGfm, { singleTilde: false }) // 允许 ~~strikethrough~~ 中的 ~ 被转义（不强制要求成对出现）
        .use(remarkMath)
        .use(remarkPreserveMathMarkers)
        .use(remarkTrackCodeFenced)
        .use(remarkFormatter, config)
        .data("settings", settings);
}

// ── 公开入口 ───────────────────────────────────────────────────────────────────

/**
 * 对一段 Markdown 文本执行完整的格式化流程：
 *
 * 1. 预处理（文本层面正则、换行符统一）
 * 2. Remark 解析 → MDAST
 * 3. AST 插件处理（格式化 + 写入 ExtraData）
 * 4. stringify（自定义 handlers 读取 ExtraData 精细输出）
 * 5. 后处理（文本层面收尾）
 */
export async function format(input: string, config: FormatterConfig): Promise<string> {
    const preprocessed = preprocess(input, config);
    const processor = buildProcessor(config);
    let tree = processor.parse(preprocessed) as Root;
    const source = config.list.enabled ? repairListBlocks(tree, preprocessed) : preprocessed;
    if (source !== preprocessed) tree = processor.parse(source) as Root;
    const formatted = await processor.run(tree, source) as Root;
    return postprocess(processor.stringify(formatted, source), config);
}
