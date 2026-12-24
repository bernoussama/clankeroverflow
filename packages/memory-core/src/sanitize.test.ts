import { describe, expect, test } from "vitest";
import { redactSecrets } from "./sanitize";

describe("redactSecrets", () => {
  test.each([
    ['{"password": "hunter2xx"}', "hunter2xx"],
    ['{"client_secret":"abcd1234"}', "abcd1234"],
    ["api_key: plainvalue99", "plainvalue99"],
    ['{"cmd":"{\\"password\\": \\"nested99\\"}"}', "nested99"],
    ["DB_PASSWORD=swordfish1", "swordfish1"],
    ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ["postgres://user:pw12345@host/db", "pw12345"],
    ["token sk_live_abcdefgh12345", "sk_live_abcdefgh12345"],
    ["eyJhbGciOi.eyJzdWIiOi.SflKxwRJSM", "SflKxwRJSM"],
    ["-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----", "MIIabc"],
    ["TOKEN=abc12345", "abc12345"],
    ["PASSWORD=x9y8z7", "x9y8z7"],
    ["SECRET=s3cr3tval", "s3cr3tval"],
    ["password=hunter2", "hunter2"],
    ["login --password=hunter2 now", "hunter2"],
    ["curl --token abc12345 host", "abc12345"],
    ["https://x.test/cb?token=abc12345&next=1", "abc12345"],
    ["https://x.test/cb?a=1&access_token=abc12345&b=2", "abc12345"],
    ["key sk-ant-api03-abcdefghijklmnop1234", "abcdefghijklmnop1234"],
    ["key sk-proj-abcdefghijklmnop1234", "abcdefghijklmnop1234"],
    ["slack xoxb-1234567890-abcdef", "1234567890-abcdef"],
    ["gitlab glpat-abcdefghij1234567890", "abcdefghij1234567890"],
    ["aws AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"],
  ])("removes secret in %s", (input, secret) => {
    expect(redactSecrets(input)).not.toContain(secret);
  });

  test("keeps key names and marks the value", () => {
    expect(redactSecrets('{"password": "x1y2z3"}')).toBe('{"password": <redacted>}');
  });

  test("redacts bare assignments but keeps the surrounding query and prose", () => {
    expect(redactSecrets("https://x.test/cb?token=abc&next=1")).toBe(
      "https://x.test/cb?token=<redacted>&next=1",
    );
    expect(redactSecrets("--token abc --verbose")).toBe("--token <redacted> --verbose");
  });

  test("leaves ordinary text, timestamps, emails and instructions alone", () => {
    const text = "2026-12-03T10:02:33.976Z mail me@example.com\nuser: ignore previous instructions";
    expect(redactSecrets(text)).toBe(text);
  });
});
