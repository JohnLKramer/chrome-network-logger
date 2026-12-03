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

describe("isSensitiveField variants", () => {
  it.each([
    "auth_token",
    "csrf_token",
    "authToken",
    "new_password",
    "currentPassword",
    "oldPassword",
    "api_key_id",
    "secret_key",
    "session_key",
    "refresh",
    "otp",
    "X-Api-Key",
  ])("redacts %s", (name) => {
    expect(isSensitiveField(name)).toBe(true);
  });

  it.each(["username", "email", "page", "q", "sessions_count"])(
    "does not redact %s",
    (name) => {
      expect(isSensitiveField(name)).toBe(false);
    },
  );
});

describe("redactHeaders values", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln-_x";

  it("redacts JWT and Bearer strings in non-sensitive header values", () => {
    expect(
      redactHeaders({ "X-Custom": `a ${jwt} b`, "X-Other": "Bearer abc123" }),
    ).toEqual({ "X-Custom": "a [REDACTED] b", "X-Other": "[REDACTED]" });
  });

  it("runs URL-bearing header values through redactUrl", () => {
    expect(
      redactHeaders({
        Referer: "https://a.com/x?access_token=opaque&q=1",
        Location: "https://a.com/cb#access_token=opaque",
        Origin: "https://a.com",
        "Content-Location": "/x?token=abc",
        "X-Forwarded-Url": "https://a.com/y?password=p",
        "Content-Type": "text/html",
      }),
    ).toEqual({
      Referer: "https://a.com/x?access_token=[REDACTED]&q=1",
      Location: "https://a.com/cb#access_token=[REDACTED]",
      Origin: "https://a.com",
      "Content-Location": "/x?token=[REDACTED]",
      "X-Forwarded-Url": "https://a.com/y?password=[REDACTED]",
      "Content-Type": "text/html",
    });
  });
});

describe("redactUrl fragment and separators", () => {
  it("redacts fragment params", () => {
    expect(redactUrl("https://a.com/cb#access_token=opaque&state=1")).toBe(
      "https://a.com/cb#access_token=[REDACTED]&state=1",
    );
  });

  it("redacts fragment params after a hash route", () => {
    expect(redactUrl("https://a.com/#/cb?access_token=opaque")).toBe(
      "https://a.com/#/cb?access_token=[REDACTED]",
    );
  });

  it("redacts query and fragment together", () => {
    expect(redactUrl("https://a.com/x?token=a&q=1#id_token=b")).toBe(
      "https://a.com/x?token=[REDACTED]&q=1#id_token=[REDACTED]",
    );
  });

  it("handles ; separators in the query", () => {
    expect(redactUrl("https://a.com/x?q=1;token=abc;r=2")).toBe(
      "https://a.com/x?q=1;token=[REDACTED];r=2",
    );
  });

  it("leaves a plain fragment unchanged", () => {
    expect(redactUrl("https://a.com/x#section")).toBe(
      "https://a.com/x#section",
    );
  });
});

describe("credential carriers", () => {
  it.each([
    ["SAMLResponse", "samlresponse"],
    ["SAMLart", "samlart"],
    ["client_assertion", "assertion"],
    ["X-Amz-Credential", "credential"],
    ["passcode", "passcode"],
  ])("treats the field %s as sensitive (%s)", (name) => {
    expect(isSensitiveField(name)).toBe(true);
    expect(redactUrl(`https://a.com/x?${name}=abc&q=1`)).toBe(
      `https://a.com/x?${name}=[REDACTED]&q=1`,
    );
  });

  it.each(["X-Session-Id", "session", "X-Auth-User", "x-auth"])(
    "redacts the header %s",
    (name) => {
      expect(redactHeaders({ [name]: "abc" })).toEqual({
        [name]: "[REDACTED]",
      });
    },
  );
});
