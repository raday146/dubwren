// Generate contracts/<name>.schema.json from src/<name>.ts.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenerator } from "ts-json-schema-generator";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Each shared document: its root type, and what the generator cannot say by itself. */
const documents = {
  "prep-preset": {
    type: "PrepPreset",
    // OpenAPI-style discriminator: lets the Pydantic generator emit a tagged union, so a bad op
    // reports errors against its own variant only (and an unknown `op` as a single error).
    tune: (schema) => {
      schema.definitions.Op.discriminator = { propertyName: "op" };
    },
  },
  project: { type: "ProjectDocument" },
};

export const schemaPath = (name) => resolve(root, `${name}.schema.json`);

/** The schema text exactly as it is committed. */
export function generate(name) {
  const { type, tune } = documents[name];
  const schema = createGenerator({
    path: resolve(root, `src/${name}.ts`),
    tsconfig: resolve(root, "tsconfig.json"),
    type,
    expose: "export",
    topRef: false,
    additionalProperties: false,
  }).createSchema(type);
  schema.title = type;
  tune?.(schema);
  return `${JSON.stringify(schema, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const name of Object.keys(documents)) {
    writeFileSync(schemaPath(name), generate(name));
  }
}
