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

export function compileMatchers(terms, { regexMode = false } = {}) {
  return normalizeTerms(terms).map((term) => {
    if (regexMode) {
      if (term.length > 200) {
        throw new Error(`Regex pattern is too long: ${term.slice(0, 40)}...`);
      }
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
