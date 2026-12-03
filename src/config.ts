export const REDACTED = "[REDACTED]";

export const config: {
  sensitiveHeaderNames: string[];
  sensitiveHeaderPatterns: RegExp[];
  sensitiveFieldNames: string[];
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
  ],
  // Query-param and body-field names. Compared after lowercasing and
  // stripping "-" and "_", so list them in that normalized form.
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
    "authorization",
  ],
  capturedResourceTypes: ["XHR", "Fetch", "Document"],
  maxBodyBytes: 1_000_000,
};
