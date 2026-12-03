export const REDACTED = "[REDACTED]";

export const config: {
  sensitiveHeaderNames: string[];
  sensitiveHeaderPatterns: RegExp[];
  sensitiveFieldNames: string[];
  sensitiveFieldSubstrings: string[];
  urlHeaderNames: string[];
  capturedResourceTypes: string[];
  maxBodyBytes: number;
} = {
  // Compared case-insensitively against the full header name.
  sensitiveHeaderNames: [
    "authorization",
    "cookie",
    "set-cookie",
    "proxy-authorization",
  ],
  sensitiveHeaderPatterns: [
    /^x-csrf-/i,
    /^x-xsrf-/i,
    /api-?key/i,
    /token/i,
    /secret/i,
    /session/i,
    /^x-auth/i,
  ],
  // Header values that hold URLs; these also get query/fragment redaction.
  urlHeaderNames: ["referer", "location", "origin", "content-location"],
  // Query-param and body-field names. Both lists are compared after
  // lowercasing and stripping "-" and "_", so use that normalized form.
  // A name is sensitive if it contains any substring below...
  sensitiveFieldSubstrings: [
    "password",
    "passwd",
    "token",
    "secret",
    "apikey",
    "jwt",
    "assertion",
    "credential",
    "passcode",
  ],
  // ...or equals any of these exactly.
  sensitiveFieldNames: [
    "password",
    "passwd",
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "clientsecret",
    "secret",
    "apikey",
    "jwt",
    "session",
    "sessionid",
    "sessiontoken",
    "sessionkey",
    "authorization",
    "refresh",
    "otp",
    "samlresponse",
    "samlart",
  ],
  capturedResourceTypes: ["XHR", "Fetch", "Document"],
  maxBodyBytes: 500_000,
};
