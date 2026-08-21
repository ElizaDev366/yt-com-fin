import test from "node:test";
import assert from "node:assert/strict";

import {
  assertSafeRegexPattern,
  compileMatchers,
  findTermMatches,
  ftsQuery,
  normalizeTerms,
  parseSearchTokens,
} from "../src/query.js";
import { parseChannelInput } from "../src/youtube-api.js";

test("normalizes repeated terms", () => {
  assert.deepEqual(normalizeTerms([" csr ", "csr", "upload"]), ["csr", "upload"]);
});

test("matches plain terms case-insensitively", () => {
  const matchers = compileMatchers(["Upload CSR"]);
  assert.deepEqual(findTermMatches("How to upload csr files", matchers), ["Upload CSR"]);
});

test("matches regex terms", () => {
  const matchers = compileMatchers(["upload\\s+csr"], { regexMode: true });
  assert.deepEqual(findTermMatches("Upload   CSR now", matchers), ["upload\\s+csr"]);
});

test("rejects regex constructs that can cause explosive backtracking", () => {
  assert.throws(() => assertSafeRegexPattern("(a+)+$"), /Nested or quantified-alternation/);
  assert.throws(() => assertSafeRegexPattern("(a|aa)+$"), /Nested or quantified-alternation/);
  assert.throws(() => assertSafeRegexPattern("(a)\\1"), /backreferences/);
  assert.equal(assertSafeRegexPattern("upload\\s+csr|certificate.*request"), "upload\\s+csr|certificate.*request");
});

test("builds fts phrase query", () => {
  assert.deepEqual(parseSearchTokens('yubikey "certificate signing request"'), [
    "yubikey",
    "certificate signing request",
  ]);
  assert.equal(
    ftsQuery('yubikey "certificate signing request"'),
    '"yubikey" AND "certificate signing request"',
  );
});

test("parses supported channel inputs", () => {
  assert.deepEqual(parseChannelInput("@Yubico"), {
    kind: "handle",
    value: "Yubico",
    raw: "@Yubico",
  });
  assert.equal(
    parseChannelInput("https://www.youtube.com/@Yubico/videos").value,
    "Yubico",
  );
  assert.equal(
    parseChannelInput("https://www.youtube.com/channel/UCexample_channel_id_12345").kind,
    "id",
  );
});
