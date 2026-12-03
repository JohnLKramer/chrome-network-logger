import { describe, expect, it } from "vitest";
import {
  isSensitiveField,
  redactHeaders,
  redactPatterns,
  redactUrl,
} from "../src/redact";

describe("redactHeaders", () => {
  it("keeps keys and redacts Cookie, Set-Cookie, Proxy-Authorization, X-CSRF-Token, X-XSRF-Token, X-Api-Key, X-Custom-Secret", () => {
    const result = redactHeaders({
      cookie: "a=b",
      "Set-Cookie": "a=b",
      "PROXY-AUTHORIZATION": "Basic zzz",
      "X-CSRF-Token": "t",
      "x-xsrf-token": "t",
      "X-Api-Key": "k",
      "X-Custom-Secret": "s",
      "Content-Type": "application/json",
    });
    expect(result).toEqual({
      cookie: "[REDACTED]",
      "Set-Cookie": "[REDACTED]",
      "PROXY-AUTHORIZATION": "[REDACTED]",
      "X-CSRF-Token": "[REDACTED]",
      "x-xsrf-token": "[REDACTED]",
      "X-Api-Key": "[REDACTED]",
      "X-Custom-Secret": "[REDACTED]",
      "Content-Type": "application/json",
    });
  });

  it('turns "Bearer abc" into "[REDACTED:bearer]" and "Basic xyz" into "[REDACTED:basic]"', () => {
    expect(redactHeaders({ Authorization: "Bearer abc" })).toEqual({
      Authorization: "[REDACTED:bearer]",
    });
    expect(redactHeaders({ authorization: "BASIC xyz" })).toEqual({
      authorization: "[REDACTED:basic]",
    });
  });
});

describe("redactUrl", () => {
  it('redacts token param values: "https://a.com/x?token=abc&q=1" -> "https://a.com/x?token=[REDACTED]&q=1"', () => {
    expect(redactUrl("https://a.com/x?token=abc&q=1")).toBe(
      "https://a.com/x?token=[REDACTED]&q=1",
    );
  });

  it("leaves path segments and URLs without a query unchanged", () => {
    expect(redactUrl("https://a.com/token/abc")).toBe(
      "https://a.com/token/abc",
    );
    expect(redactUrl("https://a.com/x?q=1")).toBe("https://a.com/x?q=1");
  });

  it("returns non-URL strings through redactPatterns instead of throwing", () => {
    expect(redactUrl("not a url Bearer abc.def")).toBe("not a url [REDACTED]");
  });
});

describe("redactPatterns", () => {
  it('replaces JWT-shaped strings (three base64url segments starting "eyJ") and "Bearer <token>" anywhere in text', () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln-_x";
    expect(redactPatterns(`a ${jwt} b`)).toBe("a [REDACTED] b");
    expect(redactPatterns("x Bearer abc123 y")).toBe("x [REDACTED] y");
  });
});

describe("isSensitiveField", () => {
  it('matches "Password", "access_token", "ACCESS-TOKEN", "apiKey" and not "username"', () => {
    expect(isSensitiveField("Password")).toBe(true);
    expect(isSensitiveField("access_token")).toBe(true);
    expect(isSensitiveField("ACCESS-TOKEN")).toBe(true);
    expect(isSensitiveField("apiKey")).toBe(true);
    expect(isSensitiveField("username")).toBe(false);
  });
});
