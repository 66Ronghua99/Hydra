import { describe, expect, it } from "vitest";
import { katexRenderer } from "./katexLoader.js";
import { renderMathHtml } from "./MathExpression.js";
import {
  getMathDisplayMode,
  hasPotentialMath,
  preprocessMarkdownMath,
} from "./markdownMath.js";

describe("markdownMath helpers", () => {
  it("detects math class names without matching plain fenced math code blocks", () => {
    expect(getMathDisplayMode("language-math math-inline")).toBe("inline");
    expect(getMathDisplayMode("language-math math-display")).toBe("display");
    expect(getMathDisplayMode("language-math")).toBeNull();
    expect(getMathDisplayMode("language-ts")).toBeNull();
    expect(getMathDisplayMode(undefined)).toBeNull();
  });

  it("fast-paths plain markdown without math delimiters", () => {
    const plain = "Hello world! Nothing special here.";
    expect(hasPotentialMath(plain)).toBe(false);
    expect(preprocessMarkdownMath(plain)).toBe(plain);
  });

  it("preserves currency, shell variables, and unclosed dollars as escaped literals", () => {
    expect(preprocessMarkdownMath("Costs $5 and $10 today.")).toBe(
      "Costs \\$5 and \\$10 today."
    );
    expect(preprocessMarkdownMath("Range $50-$100 or $HOME/$USER.")).toBe(
      "Range \\$50-\\$100 or \\$HOME/\\$USER."
    );
    expect(preprocessMarkdownMath("Costs $5, and formula is $E=mc^2$")).toBe(
      "Costs \\$5, and formula is $E=mc^2$"
    );
    expect(preprocessMarkdownMath("Bash PID $$ stays literal")).toBe(
      "Bash PID \\$\\$ stays literal"
    );
  });

  it("supports inline $...$ alongside CJK characters, punctuation, and escaped dollars", () => {
    expect(preprocessMarkdownMath("时间复杂度$O(n \\log n)$最优")).toBe(
      "时间复杂度$O(n \\log n)$最优"
    );
    expect(preprocessMarkdownMath("Values ($x_1$, $x_2$).")).toBe(
      "Values ($x_1$, $x_2$)."
    );
    expect(preprocessMarkdownMath("Price $\\text{cost} = \\$5$ here")).toBe(
      "Price $$ \\text{cost} = \\$5 $$ here"
    );
  });

  it("converts \\(...\\) and \\[...\\] while ignoring escaped \\\\( and code blocks", () => {
    expect(preprocessMarkdownMath("Inline \\(a^2 + b^2 = c^2\\) done")).toBe(
      "Inline $a^2 + b^2 = c^2$ done"
    );
    expect(preprocessMarkdownMath("Escaped \\\\(not math\\\\)")).toBe(
      "Escaped \\\\(not math\\\\)"
    );
    expect(preprocessMarkdownMath("Block:\n\\[\\int_0^1 x^2\\,dx = \\frac{1}{3}\\]")).toBe(
      "Block:\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$"
    );
    expect(
      preprocessMarkdownMath("Before \\[x + y\\] after")
    ).toBe("Before \n$$\nx + y\n$$\nafter");
  });

  it("normalizes single-line $$...$$ to display block math and preserves blockquotes and tables", () => {
    expect(preprocessMarkdownMath("$$E = mc^2$$")).toBe("$$\nE = mc^2\n$$");
    expect(preprocessMarkdownMath("> $$a^2 + b^2 = c^2$$")).toBe(
      "> $$\n> a^2 + b^2 = c^2\n> $$"
    );
    expect(
      preprocessMarkdownMath("| Name | Formula |\n| --- | --- |\n| Area | $$A = \\pi r^2$$ |")
    ).toBe("| Name | Formula |\n| --- | --- |\n| Area | $A = \\pi r^2$ |");
  });

  it("leaves fenced code blocks and inline code spans untouched", () => {
    const md = [
      "Inline `$E=mc^2$` and ``\\(x+y\\)`` stay literal.",
      "",
      "```bash",
      "echo $HOME $USER $$",
      "\\[not math\\]",
      "```",
      "",
      "~~~tex",
      "$$a + b$$",
      "~~~",
    ].join("\n");
    expect(preprocessMarkdownMath(md)).toBe(md);
  });

  it("renders valid LaTeX with KaTeX, blocks untrusted commands, and handles streaming vs final errors", () => {
    const inlineRes = renderMathHtml(katexRenderer, "E = mc^2", false, false);
    expect(inlineRes.ok).toBe(true);
    if (inlineRes.ok) {
      expect(inlineRes.html).toContain("katex");
      expect(inlineRes.html).not.toContain("katex-display");
    }

    const displayRes = renderMathHtml(katexRenderer, "\\int_0^1 x^2\\,dx", true, false);
    expect(displayRes.ok).toBe(true);
    if (displayRes.ok) {
      expect(displayRes.html).toContain("katex-display");
    }

    // Incomplete formula while streaming returns ok=false so UI falls back cleanly without red error flash.
    const streamingErr = renderMathHtml(katexRenderer, "\\frac{1}{", true, true);
    expect(streamingErr.ok).toBe(false);

    // Finalized invalid formula uses throwOnError=false and still returns safe markup without throwing.
    const finalErr = renderMathHtml(katexRenderer, "\\frac{1}{", true, false);
    expect(finalErr.ok).toBe(true);

    // Security: trust=false must never emit executable links or href attributes.
    const untrusted = renderMathHtml(
      katexRenderer,
      "\\href{javascript:alert(1)}{click}",
      false,
      false
    );
    expect(untrusted.ok).toBe(true);
    if (untrusted.ok) {
      expect(untrusted.html).not.toContain("<a ");
      expect(untrusted.html).not.toMatch(/\bhref\s*=/i);
    }
  });
});
