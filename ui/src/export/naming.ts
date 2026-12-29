/** The naming template of Export Stems (SPEC §4.8.9). The engine is the authority. */
export const DEFAULT_TEMPLATE = "{project}_{stem}_{preset}.wav";

const TOKENS = new Set(["project", "stem", "preset"]);

/** Why the engine would refuse `template`, or null when it is fine. */
export function templateProblem(template: string): string | null {
  const names = [...template.matchAll(/\{(\w*)\}/g)].map((m) => m[1] ?? "");
  const literal = template.replace(/\{\w*\}/g, "");
  if (!names.includes("stem")) return "The file name needs {stem}.";
  if (names.some((n) => !TOKENS.has(n))) {
    return "Only {project}, {stem} and {preset} can be used.";
  }
  if (/[/\\:*?"<>|{}]/.test(literal)) {
    return "The file name cannot contain / \\ : or other path characters.";
  }
  return null;
}

/** What the first chosen file would be called (the wireframe's "→" line). */
export function previewName(
  template: string,
  values: { project: string; stem: string; preset: string },
): string {
  const name = template
    .replace("{project}", values.project)
    .replace("{stem}", values.stem)
    .replace("{preset}", values.preset);
  return /\.wav$/i.test(name) ? name : `${name}.wav`;
}
