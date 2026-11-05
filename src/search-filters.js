// Filter in SQL before applying result limits, including in the regex worker.
export function searchFilters(textColumns, dateColumn, { ignoredPhrases = [], publishedAfter = "" } = {}) {
  const conditions = [];
  const params = [];
  for (const phrase of ignoredPhrases) {
    const pattern = `%${phrase.toLowerCase().replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
    for (const column of textColumns) {
      conditions.push(`LOWER(COALESCE(${column}, '')) NOT LIKE ? ESCAPE '\\'`);
      params.push(pattern);
    }
  }
  if (publishedAfter) {
    conditions.push(`julianday(${dateColumn}) >= julianday(?)`);
    params.push(publishedAfter);
  }
  return { sql: conditions.join(" AND ") || "1=1", params };
}
