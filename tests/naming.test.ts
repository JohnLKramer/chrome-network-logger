import { describe, expect, it } from "vitest";
import { kebabCase, logFileName, uniqueFolderName } from "../src/naming";

describe("kebabCase", () => {
  it("lowercases and joins words with single dashes", () => {
    expect(kebabCase("My Orders – Acme!")).toBe("my-orders-acme");
  });

  it.each(["", "   ", "🎉🎉", "заказы"])("returns untitled for %j", (title) => {
    expect(kebabCase(title)).toBe("untitled");
  });

  it("truncates to 60 characters without a trailing dash", () => {
    const result = kebabCase("word ".repeat(30));
    expect(result.length).toBeLessThanOrEqual(60);
    expect(result.endsWith("-")).toBe(false);
  });
});

describe("uniqueFolderName", () => {
  it("returns the base when free", () => {
    expect(uniqueFolderName("orders", new Set())).toBe("orders");
  });

  it("appends the first free numeric suffix starting at 2", () => {
    expect(uniqueFolderName("orders", new Set(["orders"]))).toBe("orders-2");
    expect(uniqueFolderName("orders", new Set(["orders", "orders-2"]))).toBe(
      "orders-3",
    );
  });
});

describe("logFileName", () => {
  it("uses local time to the minute and the dashed hostname", () => {
    expect(
      logFileName(
        new Date(2026, 11, 3, 14, 5, 30),
        "https://app.example.com/x",
      ),
    ).toBe("2026-12-03T14-05-session-app-example-com.jsonl");
  });
});
