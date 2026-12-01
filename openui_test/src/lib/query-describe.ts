/**
 * Plain-language description of a generated MongoDB query, for the query
 * inspector: which dataset, which columns, which filters, which steps. It
 * only reads the query; anything it does not recognise is named as-is
 * rather than guessed.
 */

type Query = {
  collection?: string;
  operation?: string;
  filters?: unknown;
  pipeline?: unknown[];
  fields?: string[];
  field?: string;
};

const OP_WORDS: Record<string, string> = {
  $eq: "is", $ne: "is not", $gt: ">", $gte: "≥", $lt: "<", $lte: "≤", $in: "is one of", $nin: "is not one of",
  $exists: "exists", $regex: "matches",
};
const ACC_WORDS: Record<string, string> = {
  $sum: "sum of", $avg: "average of", $min: "minimum of", $max: "maximum of", $first: "first", $last: "last",
  $push: "list of", $addToSet: "distinct", $count: "count", $median: "median of", $stdDevPop: "std. dev. of",
  $stdDevSamp: "std. dev. of", $percentile: "percentile of",
};

function value(v: unknown): string {
  if (Array.isArray(v)) return v.map(value).join(", ");
  if (typeof v === "string") return v.startsWith("$") ? v.slice(1) : `“${v}”`;
  if (v && typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function regexWords(pattern: string) {
  const plain = pattern.replace(/\\(.)/g, "$1");
  if (pattern.startsWith("^") && pattern.endsWith("$")) return `is “${plain.slice(1, -1)}”`;
  if (pattern.startsWith("^")) return `starts with “${plain.slice(1)}”`;
  if (pattern.endsWith("$")) return `ends with “${plain.slice(0, -1)}”`;
  return `contains “${plain}”`;
}

export function describeFilter(filter: unknown): string[] {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return [];
  const parts: string[] = [];
  for (const [key, v] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" && Array.isArray(v)) parts.push(...v.flatMap(describeFilter));
    else if ((key === "$or" || key === "$nor") && Array.isArray(v)) {
      const alts = v.map((item) => describeFilter(item).join(" and ")).filter(Boolean);
      parts.push(`${key === "$nor" ? "none of" : "either"} (${alts.join(" or ")})`);
    } else if (key.startsWith("$")) parts.push(`${key} condition`);
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      const ops = v as Record<string, unknown>;
      for (const [op, operand] of Object.entries(ops)) {
        if (op === "$options") continue;
        if (op === "$regex") parts.push(`${key} ${regexWords(String(operand))}`);
        else if (op === "$exists") parts.push(`${key} ${operand ? "is filled" : "is empty"}`);
        else parts.push(`${key} ${OP_WORDS[op] ?? op} ${value(operand)}`);
      }
    } else parts.push(`${key} is ${value(v)}`);
  }
  return parts;
}

function columnsIn(node: unknown, out: Set<string>, inFilter = false) {
  if (typeof node === "string") {
    if (node.startsWith("$") && !node.startsWith("$$")) out.add(node.slice(1).split(".")[0]);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item) => columnsIn(item, out, inFilter));
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
      if (inFilter && !key.startsWith("$")) out.add(key.split(".")[0]);
      columnsIn(v, out, inFilter || key === "$match");
    }
  }
}

function groupWords(group: Record<string, unknown>) {
  const id = group._id;
  const by = id == null ? "all rows together" : typeof id === "object" ? Object.values(id as object).map(value).join(" and ") : value(id);
  const metrics = Object.entries(group)
    .filter(([k]) => k !== "_id")
    .map(([name, expr]) => {
      if (expr && typeof expr === "object") {
        const [op, arg] = Object.entries(expr as Record<string, unknown>)[0] ?? [];
        if (op === "$sum" && arg === 1) return `${name} = number of rows`;
        return `${name} = ${ACC_WORDS[op as string] ?? op} ${value(arg)}`;
      }
      return name;
    });
  return `Group by ${by}${metrics.length ? `, computing ${metrics.join("; ")}` : ""}`;
}

function sortWords(sort: Record<string, unknown>) {
  return `Sort by ${Object.entries(sort).map(([k, d]) => `${k} ${d === -1 ? "high → low" : "low → high"}`).join(", ")}`;
}

export function describeQuery(query: Query): { steps: string[]; columns: string[] } {
  const steps: string[] = [];
  const columns = new Set<string>();
  const dataset = query.collection ?? "the dataset";
  const filters = describeFilter(query.filters);
  columnsIn(query.filters ?? {}, columns, true);

  switch (query.operation) {
    case "count":
      steps.push(`Count rows in ${dataset}${filters.length ? ` where ${filters.join(" and ")}` : ""}`);
      break;
    case "distinct":
      if (query.field) columns.add(query.field);
      steps.push(`List the distinct values of ${query.field ?? "a column"} in ${dataset}${filters.length ? ` where ${filters.join(" and ")}` : ""}`);
      break;
    case "find":
      (query.fields ?? []).forEach((f) => columns.add(f));
      steps.push(`Read rows from ${dataset}${filters.length ? ` where ${filters.join(" and ")}` : " (no filter)"}`);
      if (query.fields?.length) steps.push(`Show ${query.fields.join(", ")}`);
      break;
    case "aggregate":
      steps.push(`Start from ${dataset}`);
      for (const stage of query.pipeline ?? []) {
        if (!stage || typeof stage !== "object") continue;
        const [name, body] = Object.entries(stage as Record<string, unknown>)[0] ?? [];
        columnsIn(stage, columns);
        const b = body as Record<string, unknown>;
        switch (name) {
          case "$match": steps.push(`Keep rows where ${describeFilter(body).join(" and ") || "the condition holds"}`); break;
          case "$group": steps.push(groupWords(b)); break;
          case "$sort": steps.push(sortWords(b)); break;
          case "$limit": steps.push(`Keep the first ${body}`); break;
          case "$skip": steps.push(`Skip ${body} rows`); break;
          case "$count": steps.push(`Count the rows as “${body}”`); break;
          case "$project": steps.push(`Show ${Object.keys(b).filter((k) => k !== "_id" && b[k] !== 0).join(", ") || "selected columns"}`); break;
          case "$addFields":
          case "$set": steps.push(`Calculate ${Object.keys(b).join(", ")}`); break;
          case "$unwind": steps.push(`Split list values of ${value(typeof body === "object" ? b.path : body)} into rows`); break;
          case "$lookup": steps.push(`Join ${value(b.from)}${b.localField ? ` on ${b.localField} = ${b.foreignField}` : ""}`); break;
          case "$unionWith": steps.push(`Add the rows of ${typeof body === "string" ? body : value(b.coll)}`); break;
          case "$sortByCount": steps.push(`Count rows per ${value(body)} and sort by that count`); break;
          case "$bucket":
          case "$bucketAuto": steps.push(`Bucket rows by ${value(b.groupBy)}`); break;
          case "$facet": steps.push(`Run ${Object.keys(b).length} calculations side by side (${Object.keys(b).join(", ")})`); break;
          default: steps.push(`${name} step`);
        }
      }
      break;
    default:
      steps.push(`Run a ${query.operation ?? "query"} on ${dataset}`);
  }
  return { steps, columns: [...columns].filter((c) => c && c !== "_id").sort() };
}
