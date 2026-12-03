import { describe, expect, it } from "vitest";
import { redactBody, redactJson } from "../src/redact";

describe("redactJson", () => {
  it("redacts sensitive keys at any depth, including inside arrays", () => {
    const input = {
      user: "a",
      password: "p",
      nested: { deep: [{ accessToken: "t", ok: 1 }, { client_secret: "s" }] },
    };
    expect(redactJson(input)).toEqual({
      user: "a",
      password: "[REDACTED]",
      nested: {
        deep: [
          { accessToken: "[REDACTED]", ok: 1 },
          { client_secret: "[REDACTED]" },
        ],
      },
    });
  });

  it("redacts a sensitive key inside a JSON string stored in another field", () => {
    const input = { payload: JSON.stringify({ password: "x", name: "n" }) };
    expect(redactJson(input)).toEqual({
      payload: JSON.stringify({ password: "[REDACTED]", name: "n" }),
    });
  });

  it("redacts JWT and Bearer strings anywhere", () => {
    const jwt = "eyJhbGci.eyJzdWIi.c2ln";
    expect(redactJson({ a: [`x ${jwt}`, "Bearer abc123"] })).toEqual({
      a: ["x [REDACTED]", "[REDACTED]"],
    });
  });

  it("leaves non-string primitives alone", () => {
    expect(redactJson([1, true, null])).toEqual([1, true, null]);
  });
});

describe("redactBody", () => {
  it("parses application/json and returns an object with password redacted", () => {
    expect(
      redactBody("application/json; charset=utf-8", '{"a":1,"password":"p"}'),
    ).toEqual({ a: 1, password: "[REDACTED]" });
  });

  it("treats +json suffix as JSON", () => {
    expect(redactBody("application/vnd.api+json", '{"token":"t"}')).toEqual({
      token: "[REDACTED]",
    });
  });

  it("form-encoded redacts sensitive fields by name", () => {
    expect(
      redactBody("application/x-www-form-urlencoded", "username=a&password=b"),
    ).toBe("username=a&password=[REDACTED]");
  });

  it("multipart redacts the part whose Content-Disposition name is password and keeps other parts", () => {
    const body = [
      "--XyZ",
      'Content-Disposition: form-data; name="username"',
      "",
      "alice",
      "--XyZ",
      'Content-Disposition: form-data; name="password"',
      "",
      "hunter2",
      "--XyZ--",
      "",
    ].join("\r\n");
    const result = redactBody(
      "multipart/form-data; boundary=XyZ",
      body,
    ) as string;
    expect(result).toContain("alice");
    expect(result).not.toContain("hunter2");
    expect(result).toContain('name="password"\r\n\r\n[REDACTED]\r\n--XyZ--');
  });

  it("returns a pattern-redacted string for invalid JSON without throwing", () => {
    const result = redactBody(
      "application/json",
      "oops not json Bearer abc123",
    );
    expect(result).toBe("oops not json [REDACTED]");
  });

  it("only applies pattern redaction to text/html", () => {
    expect(redactBody("text/html", "<p>password=x</p> Bearer abc123")).toBe(
      "<p>password=x</p> [REDACTED]",
    );
  });

  it("applies pattern redaction when content type is missing", () => {
    expect(redactBody(undefined, "Bearer abc123")).toBe("[REDACTED]");
  });

  it("redacts a whole multipart body when no boundary is given", () => {
    expect(redactBody("multipart/form-data", "secret stuff")).toBe(
      "[REDACTED]",
    );
  });
});
