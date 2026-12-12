import { beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  isAgentInstructionFile,
  isOversizedFormat,
  OVERSIZE_GROWTH_RATIO,
  OVERSIZE_MIN_GROWTH_BYTES,
  tablePaddingGrowthUpperBound,
} from "./stop-markdown-lint.ts";

const HOOK_PATH = join(import.meta.dir, "stop-markdown-lint.ts");
const PRETTIER_AVAILABLE = Bun.which("prettier") !== null;
const MARKDOWNLINT_AVAILABLE = Bun.which("markdownlint-cli2") !== null;

/** An unaligned table, the way a script or a person writes one before any formatter runs. */
function table(rows: string[][]): string {
  const [header, ...body] = rows;
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...body.map((cells) => `| ${cells.join(" | ")} |`),
  ].join("\n");
}

function tableWithOneLongCell(rowCount: number, longCellLength: number): string {
  const rows = [["id", "name", "status", "notes"]];
  for (let i = 0; i < rowCount; i++) {
    rows.push([String(i), `item ${i}`, "open", i === 3 ? "n".repeat(longCellLength) : "short note"]);
  }
  return table(rows);
}

// 120 rows, one cell of 3,000 characters: about 8 KB that prettier pads to about 370 KB.
const WIDE_TABLE_DOC = `# Register\n\n${tableWithOneLongCell(120, 3000)}\n`;
// The same shape at a size where the padding is real but modest: about 3 KB becomes about 27 KB,
// a ratio far over the limit with a growth under the byte floor.
const MEDIUM_TABLE_DOC = `# Register\n\n${tableWithOneLongCell(40, 600)}\n`;
const SMALL_TABLE_DOC = "# Notes\n\n| a | b |\n|---|---|\n| 1 | two words |\n| 333 | x |\n\nText.\n";
const SMALL_TABLE_ALIGNED_ROW = "| 1   | two words |";
const NO_TABLE_DOC = "# Notes\n\nA paragraph with a pipe | in it and a rule below.\n\n---\n\nMore text.\n";

function prettierFormattedBytes(dir: string, name: string): number {
  const r = Bun.spawnSync(["prettier", "--prose-wrap", "preserve", name], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`prettier ${name}: ${r.stderr.toString()}`);
  return r.stdout.length;
}

/** A scratch repository whose .md files are untracked, which is one of the sets the hook formats. */
function scratchRepo(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stop-markdown-lint-")));
  const init = Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (init.exitCode !== 0) throw new Error(`git init: ${init.stderr.toString()}`);
  // Ignore the machine's global excludes file, which may list names such as CLAUDE.local.md.
  Bun.spawnSync(["git", "config", "core.excludesFile", "/dev/null"], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

/** Run the hook the way the Stop orchestrator does (a bun subprocess in the repository) and return its report. */
function runHook(cwd: string): string {
  const r = Bun.spawnSync(["bun", HOOK_PATH], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (r.exitCode !== 0) throw new Error(`hook exited ${r.exitCode}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString()).additionalContext ?? "";
}

describe("isOversizedFormat", () => {
  it("is true for the measured case: 161,149 bytes that one run turned into 1,322,925", () => {
    expect(isOversizedFormat(161_149, 1_322_925)).toBe(true);
    expect(isOversizedFormat(318_000, 3_600_000)).toBe(true);
  });

  it("is false for a small file that multiplies but adds little", () => {
    expect(isOversizedFormat(62, 92)).toBe(false);
    expect(isOversizedFormat(1_000, 4_000)).toBe(false);
    expect(isOversizedFormat(10_322, 27_743)).toBe(false);
  });

  it("is false for a large file that adds many bytes but a modest fraction", () => {
    expect(isOversizedFormat(2_000_000, 2_100_000)).toBe(false);
    expect(isOversizedFormat(74_029, 101_537)).toBe(false);
  });

  it("needs both the ratio and the byte floor, each inclusive", () => {
    const original = OVERSIZE_MIN_GROWTH_BYTES;
    expect(isOversizedFormat(original, original * OVERSIZE_GROWTH_RATIO)).toBe(true);
    expect(isOversizedFormat(original, original * OVERSIZE_GROWTH_RATIO - 1)).toBe(false);
    expect(isOversizedFormat(original * 10, original * 10 + OVERSIZE_MIN_GROWTH_BYTES)).toBe(false);
  });
});

describe("tablePaddingGrowthUpperBound", () => {
  it("is zero without a table, even with pipes and a horizontal rule in the text", () => {
    expect(tablePaddingGrowthUpperBound(NO_TABLE_DOC)).toBe(0);
    expect(tablePaddingGrowthUpperBound("")).toBe(0);
  });

  it("keeps a small table under the byte floor, so it is never measured", () => {
    const bound = tablePaddingGrowthUpperBound(SMALL_TABLE_DOC);
    expect(bound).toBeGreaterThan(0);
    expect(bound).toBeLessThan(OVERSIZE_MIN_GROWTH_BYTES);
  });

  it("puts a table with one long cell over the byte floor, so it is measured", () => {
    expect(tablePaddingGrowthUpperBound(WIDE_TABLE_DOC)).toBeGreaterThanOrEqual(OVERSIZE_MIN_GROWTH_BYTES);
    expect(tablePaddingGrowthUpperBound(MEDIUM_TABLE_DOC)).toBeGreaterThanOrEqual(OVERSIZE_MIN_GROWTH_BYTES);
  });

  it("sees a table inside a blockquote, indented under a list item, and with CRLF line ends", () => {
    const quoted = "> | a | b |\n> |---|---|\n> | 1 | 2 |\n";
    const indented = "- item\n\n  | a | b |\n  | :-- | --: |\n  | 1 | 2 |\n";
    const crlf = "| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n";
    for (const text of [quoted, indented, crlf]) expect(tablePaddingGrowthUpperBound(text)).toBeGreaterThan(0);
  });

  it.skipIf(!PRETTIER_AVAILABLE)("is never below what prettier actually adds", () => {
    const wideChars = table([
      ["名前", "説明"],
      ["短い", "x"],
      ["y", "長い説明".repeat(40)],
    ]);
    const docs: Record<string, string> = {
      "wide.md": WIDE_TABLE_DOC,
      "medium.md": MEDIUM_TABLE_DOC,
      "small.md": SMALL_TABLE_DOC,
      "two.md": `${tableWithOneLongCell(30, 200)}\n\ntext\n\n${tableWithOneLongCell(10, 900)}\n`,
      "cjk.md": `${wideChars}\n`,
    };
    const dir = scratchRepo(docs);
    for (const [name, text] of Object.entries(docs)) {
      const growth = prettierFormattedBytes(dir, name) - Buffer.byteLength(text);
      expect(tablePaddingGrowthUpperBound(text)).toBeGreaterThanOrEqual(growth);
    }
  });
});

describe.skipIf(!PRETTIER_AVAILABLE)("hook process (spawned end-to-end)", () => {
  let dir = "";
  let report = "";

  beforeAll(() => {
    dir = scratchRepo({
      "wide.md": WIDE_TABLE_DOC,
      "medium.md": MEDIUM_TABLE_DOC,
      "small.md": SMALL_TABLE_DOC,
      "ignored.md": SMALL_TABLE_DOC,
      ".prettierignore": "ignored.md\n",
    });
    report = runHook(dir);
  }, 60_000);

  it("the fixture really would blow up: prettier alone grows it past both thresholds", () => {
    const original = Buffer.byteLength(WIDE_TABLE_DOC);
    const formatted = prettierFormattedBytes(dir, "wide.md");
    expect(formatted / original).toBeGreaterThan(OVERSIZE_GROWTH_RATIO * 5);
    expect(formatted - original).toBeGreaterThan(OVERSIZE_MIN_GROWTH_BYTES * 5);
  });

  it("leaves a wide-table file byte-identical", () => {
    expect(readFileSync(join(dir, "wide.md"), "utf8")).toBe(WIDE_TABLE_DOC);
  });

  it("reports the file, both sizes and .prettierignore as the permanent opt-out", () => {
    const line = report.split("\n").find((l) => l.startsWith("wide.md: SKIPPED auto-format")) ?? "";
    expect(line).toContain(`from ${Buffer.byteLength(WIDE_TABLE_DOC)} to `);
    expect(line).toContain("left unchanged");
    expect(line).toContain(".prettierignore");
  });

  it("still formats an ordinary file with a small table", () => {
    const formatted = readFileSync(join(dir, "small.md"), "utf8");
    expect(formatted).not.toBe(SMALL_TABLE_DOC);
    expect(formatted).toContain(SMALL_TABLE_ALIGNED_ROW);
    expect(report).not.toContain("small.md: SKIPPED");
  });

  it("still formats a measured file whose growth stays under the byte floor", () => {
    const formatted = readFileSync(join(dir, "medium.md"), "utf8");
    const growth = Buffer.byteLength(formatted) - Buffer.byteLength(MEDIUM_TABLE_DOC);
    expect(growth).toBeGreaterThan(0);
    expect(growth).toBeLessThan(OVERSIZE_MIN_GROWTH_BYTES);
    expect(report).not.toContain("medium.md: SKIPPED");
  });

  it("still skips a file listed in .prettierignore, and says so", () => {
    expect(readFileSync(join(dir, "ignored.md"), "utf8")).toBe(SMALL_TABLE_DOC);
    expect(report).toContain("skipped 1 file(s) per .prettierignore");
  });

  it("counts only the files it formatted", () => {
    expect(report).toContain("prettier: auto-formatted 2 file(s)");
  });
});

/**
 * A synthetic agent instruction file shaped like the damaged ones: about 33 KB of prose and six
 * unpadded tables, each with one long path and one long reason. Prettier pads it by about 8.8 KB,
 * which takes it past 40,000 characters yet stays far below the oversize guard's 32 KB floor.
 * markdownlint --fix leaves it unchanged, so any change in the hook's output is prettier's.
 */
function instructionDoc(): string {
  const parts = ["# Project instructions", ""];
  for (let s = 0; s < 6; s++) {
    parts.push(`## Section ${s}`, "");
    for (let p = 0; p < 9; p++) {
      parts.push(`Paragraph ${s}.${p}: ${"Keep each rule short and say why it exists. ".repeat(12).trim()}`, "");
    }
    const rows = [["Rule", "Where", "Why"], ["---", "---", "---"]];
    for (let r = 0; r < 14; r++) {
      const where = r === 0 ? `docs/${"deep/".repeat(6)}spoke.md` : `docs/r${r}.md`;
      const why = r === 1 ? "Because ".repeat(9).trim() : `reason ${r}`;
      rows.push([`rule-${s}-${r}`, where, why]);
    }
    parts.push(...rows.map((cells) => `| ${cells.join(" | ")} |`), "");
  }
  return `${parts.join("\n").trimEnd()}\n`;
}

const INSTRUCTION_DOC = instructionDoc();
const CLAUDE_CODE_INSTRUCTION_LIMIT_CHARS = 40_000;
const INSTRUCTION_NAMES = [
  "CLAUDE.md",
  "AGENTS.md",
  "CLAUDE.local.md",
  "decisions-topic-CLAUDE.md",
  "packages/app/CLAUDE.md",
  "packages/app/AGENTS.md",
];

/** Lines prettier's alignment produces: a run of two or more spaces before a pipe, or a delimiter cell longer than `---`. */
function paddedTableLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("|") && (/ {2,}\|/.test(line) || /-{4,}/.test(line)));
}

describe("isAgentInstructionFile", () => {
  it("matches CLAUDE.md, AGENTS.md, CLAUDE.local.md and *-CLAUDE.md spokes at any depth", () => {
    for (const name of [...INSTRUCTION_NAMES, "a/b/c/CLAUDE.local.md", "/abs/path/x-y-CLAUDE.md", "dir\\AGENTS.md"]) {
      expect(isAgentInstructionFile(name)).toBe(true);
    }
  });

  it("matches regardless of case, as macOS file systems do", () => {
    for (const name of ["claude.md", "Agents.md", "claude.local.md", "topic-claude.md"]) {
      expect(isAgentInstructionFile(name)).toBe(true);
    }
  });

  it("does not match other Markdown files", () => {
    for (const name of [
      "README.md",
      "notes.md",
      "CLAUDE.md.bak",
      "CLAUDE.txt",
      "MYCLAUDE.md",
      "-CLAUDE.md",
      "claude-notes.md",
      "AGENTS.override.md",
      "CLAUDE.md/notes.md",
    ]) {
      expect(isAgentInstructionFile(name)).toBe(false);
    }
  });
});

describe.skipIf(!PRETTIER_AVAILABLE)("hook process: agent instruction files are never padded", () => {
  let dir = "";
  let report = "";
  const trailing = "# Rules\n\nTrailing spaces here.   \n\n| a | b |\n| --- | --- |\n| 1 | two words |\n";
  const brokenTable = "# Rules\n\n| a | b |\n| --- | --- |\n| `x|y` | z |\n";

  beforeAll(() => {
    const files: Record<string, string> = {
      "notes.md": INSTRUCTION_DOC,
      "lint/CLAUDE.md": trailing,
      "ignored/CLAUDE.md": trailing,
      "broken/AGENTS.md": brokenTable,
      ".prettierignore": "ignored/\n",
    };
    for (const name of INSTRUCTION_NAMES) files[name] = INSTRUCTION_DOC;
    dir = scratchRepo(files);
    report = runHook(dir);
  }, 60_000);

  it("the fixture is the 8-9 KB re-pad case the oversize guard lets through", () => {
    const original = Buffer.byteLength(INSTRUCTION_DOC);
    const formatted = prettierFormattedBytes(dir, "notes.md");
    expect(paddedTableLines(INSTRUCTION_DOC)).toEqual([]);
    expect(original).toBeLessThan(CLAUDE_CODE_INSTRUCTION_LIMIT_CHARS);
    expect(formatted).toBeGreaterThan(CLAUDE_CODE_INSTRUCTION_LIMIT_CHARS);
    expect(formatted - original).toBeGreaterThan(8 * 1024);
    expect(formatted - original).toBeLessThan(10 * 1024);
    expect(isOversizedFormat(original, formatted)).toBe(false);
  });

  it("still pads the same content in an ordinary .md, so the guard alone would not have saved it", () => {
    const formatted = readFileSync(join(dir, "notes.md"), "utf8");
    expect(paddedTableLines(formatted).length).toBeGreaterThan(0);
    expect(report).not.toContain("notes.md: SKIPPED");
  });

  it("leaves every instruction file byte-identical, with its tables unpadded", () => {
    for (const name of INSTRUCTION_NAMES) {
      const after = readFileSync(join(dir, name), "utf8");
      expect(paddedTableLines(after)).toEqual([]);
      expect(after).toBe(INSTRUCTION_DOC);
    }
  });

  it("says prettier skipped them, and counts only the file it formatted", () => {
    expect(report).toContain(`prettier: skipped ${INSTRUCTION_NAMES.length + 1} agent instruction file(s)`);
    expect(report).toContain("prettier: auto-formatted 1 file(s)");
  });

  it.skipIf(!MARKDOWNLINT_AVAILABLE)("still runs markdownlint --fix on an instruction file without padding its table", () => {
    const after = readFileSync(join(dir, "lint/CLAUDE.md"), "utf8");
    expect(after).toBe(trailing.replace("here.   \n", "here.\n"));
    expect(paddedTableLines(after)).toEqual([]);
  });

  it("still honours .prettierignore for an instruction file, for both formatters", () => {
    expect(readFileSync(join(dir, "ignored/CLAUDE.md"), "utf8")).toBe(trailing);
    expect(report).toContain("skipped 1 file(s) per .prettierignore");
  });

  it("still reports a broken table in an instruction file and leaves it alone", () => {
    expect(readFileSync(join(dir, "broken/AGENTS.md"), "utf8")).toBe(brokenTable);
    expect(report).toContain("broken/AGENTS.md: SKIPPED auto-format — broken table");
  });
});
