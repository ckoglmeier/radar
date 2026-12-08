// Transport validation only: never imputes ratings or changes scoring arithmetic.
export function nullableRatingSchema(base, field) {
  const schema = structuredClone(base);
  const rating = schema.properties?.dimension_scores?.items?.properties?.[field];
  if (rating) rating.type = ['number', 'null'];
  return schema;
}

export function validateAvailableRatings(rows, rubric, field = 'likert') {
  const dimensions = rubric.sections.flatMap(section => section.dimensions || []);
  if (!Array.isArray(rows) || rows.length !== dimensions.length) throw Error(`Council output must contain exactly ${dimensions.length} dimension scores`);
  const names = new Set();
  const unavailable = [];
  for (const row of rows) {
    const dimension = dimensions.find(d => d.name === row.name);
    if (!dimension || names.has(row.name)) throw Error('Unknown or duplicate rubric dimension');
    names.add(row.name);
    const value = row[field];
    if (value === null) {
      if (!row.rationale?.trim()) throw Error('Unavailable rating requires a rationale');
      unavailable.push(row.name);
    } else {
      const [min, max] = dimension.scale || [1, 5];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw Error(`Invalid rating for ${row.name}`);
    }
  }
  return unavailable;
}
