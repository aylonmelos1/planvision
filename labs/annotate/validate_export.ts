// Valida uma referência exportada contra o esquema real do avaliador.
// Uso: npx tsx labs/annotate/validate_export.ts <reference.json> [--session labs/annotate/sessions/<stem>/session.json]
// Com --session também confere inputSha256, catalogVersion, itemIds e páginas contra a sessão.
import { readFileSync } from "node:fs";
import { evaluationManifestSchema, referenceSetSchema } from "../../src/application/evaluation/reference-benchmark";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) { console.error("Uso: validate_export.ts <reference.json> [--session session.json]"); process.exit(2); }
const si = args.indexOf("--session");
const sessionPath = si >= 0 ? args[si + 1] : undefined;

const raw = JSON.parse(readFileSync(file, "utf8"));
if (raw?.schemaVersion === "planvision.evaluation-manifest.v1") {
  const m = evaluationManifestSchema.safeParse(raw);
  if (!m.success) { console.error("MANIFESTO INVÁLIDO:", m.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")); process.exit(1); }
  console.log(`OK: manifesto com ${m.data.runs.length} execução(ões)`); process.exit(0);
}
const parsed = referenceSetSchema.safeParse(raw);
if (!parsed.success) {
  console.error("INVÁLIDO (esquema planvision.reference-set.v1):");
  for (const i of parsed.error.issues) console.error(`  - ${i.path.join(".")}: ${i.message}`);
  process.exit(1);
}
const ref = parsed.data;
const problems: string[] = [];
if (sessionPath) {
  const s = JSON.parse(readFileSync(sessionPath, "utf8"));
  if (s.inputSha256 !== ref.inputSha256) problems.push("inputSha256 difere do PDF da sessão");
  if (s.catalog.version !== ref.catalogVersion) problems.push(`catalogVersion difere (${ref.catalogVersion} vs ${s.catalog.version})`);
  const ids = new Set<string>(s.catalog.items.map((i: { id: string }) => i.id));
  const pages = new Set<number>(s.pages.map((p: { pageNumber: number }) => p.pageNumber));
  for (const p of ref.pages) {
    if (!pages.has(p.pageNumber)) problems.push(`página ${p.pageNumber} inexistente na sessão`);
    for (const o of p.occurrences) if (!ids.has(o.itemId)) problems.push(`itemId fora do catálogo: ${o.itemId} (${o.id})`);
  }
  for (const n of pages) if (!ref.pages.some((p) => p.pageNumber === n)) problems.push(`página ${n} da sessão ausente na referência`);
}
if (problems.length) { console.error("INVÁLIDO (conferência com a sessão):\n  - " + problems.join("\n  - ")); process.exit(1); }
const n = ref.pages.reduce((t, p) => t + p.occurrences.length, 0);
console.log(`OK: ${file} - ${ref.pages.length} página(s), ${n} ocorrência(s), split=${ref.split}, catálogo=${ref.catalogVersion}${sessionPath ? " (conferido com a sessão)" : ""}`);
