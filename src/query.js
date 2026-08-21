export function normalizeTerms(input) {
  const terms = Array.isArray(input) ? input : String(input || "").split(/\r?\n/);
  return [
    ...new Set(
      terms
        .map((term) => String(term).trim())
        .filter(Boolean),
    ),
  ];
}

function regexValidationError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function assertSafeRegexPattern(value) {
  const pattern = String(value || "");
  if (!pattern) throw regexValidationError("Regex patterns cannot be empty.");
  if (pattern.length > 200) {
    throw regexValidationError(`Regex pattern is too long: ${pattern.slice(0, 40)}...`);
  }
  if (/\\(?:[1-9]|k<)/u.test(pattern)) {
    throw regexValidationError("Regex backreferences are not supported because they can be expensive.");
  }

  const groups = [{ hasQuantifier: false, hasAlternation: false }];
  let lastAtom = null;

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];

    if (character === "\\") {
      index += 1;
      if (index >= pattern.length) throw regexValidationError("Regex pattern ends with an incomplete escape.");
      lastAtom = { kind: "atom", hasQuantifier: false, hasAlternation: false };
      continue;
    }

    if (character === "[") {
      let closed = false;
      for (index += 1; index < pattern.length; index += 1) {
        if (pattern[index] === "\\") {
          index += 1;
        } else if (pattern[index] === "]") {
          closed = true;
          break;
        }
      }
      if (!closed) throw regexValidationError("Regex pattern contains an unterminated character class.");
      lastAtom = { kind: "atom", hasQuantifier: false, hasAlternation: false };
      continue;
    }

    if (character === "(") {
      if (pattern[index + 1] === "?") {
        if (pattern[index + 2] !== ":") {
          throw regexValidationError("Regex lookarounds, named groups, and inline flags are not supported.");
        }
        index += 2;
      }
      groups.push({ hasQuantifier: false, hasAlternation: false });
      lastAtom = null;
      continue;
    }

    if (character === ")") {
      if (groups.length === 1) throw regexValidationError("Regex pattern contains an unmatched closing parenthesis.");
      const group = groups.pop();
      const parent = groups.at(-1);
      parent.hasQuantifier ||= group.hasQuantifier;
      parent.hasAlternation ||= group.hasAlternation;
      lastAtom = { kind: "group", ...group };
      continue;
    }

    if (character === "|") {
      groups.at(-1).hasAlternation = true;
      lastAtom = null;
      continue;
    }

    let quantifier = ["*", "+", "?"].includes(character);
    if (character === "{") {
      const closingIndex = pattern.indexOf("}", index + 1);
      const candidate = closingIndex === -1 ? "" : pattern.slice(index, closingIndex + 1);
      if (/^\{\d+(?:,\d*)?\}$/u.test(candidate)) {
        quantifier = true;
        index = closingIndex;
      }
    }

    if (quantifier) {
      if (!lastAtom) throw regexValidationError("Regex pattern contains a quantifier without a preceding token.");
      if (
        lastAtom.kind === "quantified" ||
        (lastAtom.kind === "group" && (lastAtom.hasQuantifier || lastAtom.hasAlternation))
      ) {
        throw regexValidationError("Nested or quantified-alternation regex patterns are not supported.");
      }
      groups.at(-1).hasQuantifier = true;
      lastAtom = { kind: "quantified", hasQuantifier: true, hasAlternation: false };
      continue;
    }

    if (!["^", "$"].includes(character)) {
      lastAtom = { kind: "atom", hasQuantifier: false, hasAlternation: false };
    }
  }

  if (groups.length !== 1) throw regexValidationError("Regex pattern contains an unterminated group.");
  try {
    new RegExp(pattern, "iu");
  } catch (error) {
    throw regexValidationError(error.message);
  }
  return pattern;
}

export function compileMatchers(terms, { regexMode = false } = {}) {
  return normalizeTerms(terms).map((term) => {
    if (regexMode) {
      assertSafeRegexPattern(term);
      const pattern = new RegExp(term, "iu");
      return {
        term,
        test: (text) => pattern.test(text),
      };
    }

    const needle = term.toLocaleLowerCase();
    return {
      term,
      test: (text) => text.toLocaleLowerCase().includes(needle),
    };
  });
}

export function findTermMatches(text, matchers) {
  const source = String(text || "");
  return matchers.filter((matcher) => matcher.test(source)).map((matcher) => matcher.term);
}

export function parseSearchTokens(query) {
  const tokens = [];
  const pattern = /"([^"]+)"|(\S+)/g;
  let match;
  while ((match = pattern.exec(query))) {
    const token = (match[1] || match[2] || "").trim();
    if (token) tokens.push(token);
  }
  return tokens;
}

export function ftsQuery(query) {
  const tokens = parseSearchTokens(query);
  if (!tokens.length) throw new Error("Enter at least one search term.");
  return tokens
    .map((token) => `"${token.replace(/"/g, " ").trim().replace(/\s+/g, " ")}"`)
    .join(" AND ");
}
