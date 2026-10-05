import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertNoProjectSplitLeakage,
  evaluateDossierAgainstReference,
  evaluationManifestSchema,
  evaluationMarkdown,
  referenceSetSchema
} from "../application/evaluation/reference-benchmark";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const manifestPath = args.find((value) => !value.startsWith("--"));
  if (!manifestPath) throw new Error("Uso: npm run evaluate:references -- <manifest.json> [--output <base>]");
  const outputIndex = args.indexOf("--output");
  const outputBase = outputIndex >= 0 ? args[outputIndex + 1] : undefined;
  if (outputIndex >= 0 && (!outputBase || outputBase.startsWith("--"))) throw new Error("--output exige um caminho-base para os arquivos .json e .md.");
  const resolvedManifest = path.resolve(manifestPath);
  const manifest = evaluationManifestSchema.parse(JSON.parse(await readFile(resolvedManifest, "utf8")));
  const references: Array<{ projectGroup: string; inputSha256: string; split: "development" | "validation" | "independent_test" }> = [];
  const runs = await Promise.all(manifest.runs.map(async (run) => {
    const [reference, dossier] = await Promise.all([
      readFile(path.resolve(path.dirname(resolvedManifest), run.referenceFile), "utf8").then(JSON.parse),
      readFile(path.resolve(path.dirname(resolvedManifest), run.dossierFile), "utf8").then(JSON.parse)
    ]);
    const parsedReference = referenceSetSchema.parse(reference);
    references.push({
      projectGroup: parsedReference.projectGroup,
      inputSha256: parsedReference.inputSha256,
      split: parsedReference.split
    });
    return evaluateDossierAgainstReference({
      runId: run.runId,
      track: run.track,
      dossier,
      reference,
      iouThreshold: manifest.iouThreshold
    });
  }));
  assertNoProjectSplitLeakage(references);
  const result = { runs, manifestPath: resolvedManifest };
  const report = {
    schemaVersion: "planvision.evaluation-report.v1",
    generatedAt: new Date().toISOString(),
    manifest: path.basename(result.manifestPath),
    runs: result.runs
  };
  const markdown = evaluationMarkdown(result.runs);
  if (!outputBase) {
    process.stdout.write(`${markdown}\n${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const basePath = path.resolve(outputBase);
  await Promise.all([
    writeFile(`${basePath}.json`, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(`${basePath}.md`, markdown, "utf8")
  ]);
  process.stdout.write(`Relatórios gravados em ${basePath}.json e ${basePath}.md\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Falha desconhecida na avaliação de referência"}\n`);
  process.exitCode = 1;
});
