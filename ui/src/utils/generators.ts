import { ProjectTemplateKind } from "../api/tauri";

export interface ExternalGeneratorOption {
  value: string;
  label: string;
}

export interface ExternalGeneratorField {
  id: string;
  type: "text" | "select" | "toggle";
  label: string;
  defaultValue: string;
  options: ExternalGeneratorOption[];
}

export interface ExternalGeneratorDef {
  id: string;
  name: string;
  description: string;
  baseKind: ProjectTemplateKind;
  fields: ExternalGeneratorField[];
}

function normalizeBaseKind(raw: string | null): ProjectTemplateKind {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "maven")
    return "Maven";
  if (clean === "gradle")
    return "Gradle";
  if (clean === "empty")
    return "Empty";
  return "Plain";
}

function normalizeFieldType(raw: string | null): "text" | "select" | "toggle" {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "select")
    return "select";
  if (clean === "toggle" || clean === "boolean" || clean === "checkbox")
    return "toggle";
  return "text";
}

export function parseExternalGeneratorXml(xml: string): ExternalGeneratorDef | null {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror"))
      return null;

    const root = doc.querySelector("generator");
    if (!root)
      return null;

    const id = root.getAttribute("id")?.trim();
    const name = root.getAttribute("name")?.trim();
    if (!id || !name)
      return null;

    const description = root.getAttribute("description")?.trim() ?? "";
    const baseKind = normalizeBaseKind(root.getAttribute("baseKind"));

    const fields: ExternalGeneratorField[] = [];
    for (const node of Array.from(root.querySelectorAll(":scope > field"))) {
      const fId = node.getAttribute("id")?.trim();
      const fLabel = node.getAttribute("label")?.trim();
      if (!fId || !fLabel)
        continue;

      const fType = normalizeFieldType(node.getAttribute("type"));
      const fDefault = node.getAttribute("default")?.trim() ?? (fType === "toggle" ? "false" : "");
      const options: ExternalGeneratorOption[] = Array.from(node.querySelectorAll(":scope > option"))
        .map((opt) => ({
          value: opt.getAttribute("value")?.trim() ?? "",
          label: opt.getAttribute("label")?.trim() || opt.getAttribute("value")?.trim() || "",
        }))
        .filter((o) => o.value.length > 0);

      fields.push({
        id: fId,
        type: fType,
        label: fLabel,
        defaultValue: fDefault,
        options,
      });
    }

    return { id, name, description, baseKind, fields };
  } catch {
    return null;
  }
}

export function parseExternalGenerators(xmlList: string[]): ExternalGeneratorDef[] {
  const result: ExternalGeneratorDef[] = [];
  for (const xml of xmlList) {
    const parsed = parseExternalGeneratorXml(xml);
    if (parsed)
      result.push(parsed);
  }
  return result;
}
