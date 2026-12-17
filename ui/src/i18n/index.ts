import esStrings from "../../../runtime/lang/es.json";

type Dict = Record<string, unknown>;

const activeDict: Dict = esStrings as Dict;

export function t(key: string, params?: Record<string, string | number>): string {
  const raw = activeDict[key];
  let text = typeof raw === "string" ? raw : key;
  if (params)
    for (const [k, v] of Object.entries(params))
      text = text.replaceAll(`{${k}}`, String(v));
  return text;
}
