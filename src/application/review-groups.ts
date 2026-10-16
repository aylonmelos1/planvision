import { AnalysisCandidate, BBox, Catalog, Finding, Sheet } from "../domain/types";

export type ReviewGroupMember = { candidateId: string; bbox: BBox; cropUrl: string; status: string };
export type ReviewGroup = {
  groupId: string; kind: "legend" | "code" | "cluster" | "single" | "removed"; title: string;
  confidence: "alta" | "baixa"; suggestions: Array<{ itemId: string; name: string; category: string }>;
  members: ReviewGroupMember[]; status: "pending" | "confirmed" | "not_item"; resolvedItemId?: string; duplicatesResolved?: number;
};
export type ReviewGroupsPage = { pageNumber: number; questionsTotal: number; questionsOpen: number; groups: ReviewGroup[] };
export type ReviewGroupDuplicate = { candidateId: string; mergedIntoCandidateId: string; groupId: string; sheetId: string };

const overlapRatio = (a: BBox, b: BBox): number => {
  const intersection = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? intersection / smaller : 0;
};
const priority = (kind: ReviewGroup["kind"]): number => ({ legend: 4, code: 3, cluster: 2, single: 1, removed: 0 })[kind];
const normalizeCode = (value: string): string => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function exactCatalogCode(value: string, catalog: Catalog): string | undefined {
  const code = normalizeCode(value);
  if (!code) return undefined;
  return catalog.items.find((item) => [item.id, item.name, ...item.aliases].some((candidate) => normalizeCode(candidate) === code))?.id;
}

/** Cada candidato físico é atribuído a um único grupo, resolvendo colisões pela prioridade contratada. */
export function buildReviewGroupsDetailed(input: {
  analysisId: string; sheets: Sheet[]; candidates: AnalysisCandidate[]; findings: Finding[]; catalog: Catalog;
}): { pages: ReviewGroupsPage[]; duplicates: ReviewGroupDuplicate[] } {
  const { analysisId, sheets, candidates, findings, catalog } = input;
  const itemById = new Map(catalog.items.map((item) => [item.id, item]));
  const findingByCandidate = new Map(findings.filter((f) => f.evidence.candidateId).map((f) => [f.evidence.candidateId!, f]));
  const classifiedGroupKeys = new Map<string, string>();
  const separated = candidates.filter((candidate) => candidate.evidence.reviewGroupState === "separated" && candidate.status !== "rejected");
  const provisional = candidates.filter((candidate) => candidate.status !== "rejected" && candidate.evidence.reviewGroupState !== "separated").map((candidate) => {
    const evidence = candidate.evidence;
    const legendId = evidence.legendId;
    const kind: ReviewGroup["kind"] = legendId ? (legendId.startsWith("code:") ? "code" : "legend")
      : evidence.clusterGroupId ? "cluster" : evidence.detectionMethod === "vector_legend_match" ? "single" : "single";
    const proposed = candidate.selectedItemId || candidate.alternatives[0]?.itemId || "sem-classe";
    const groupId = legendId ? `${candidate.sheetId}:${legendId}`
      : evidence.clusterGroupId ? `${candidate.sheetId}:cluster:${evidence.clusterGroupId}`
        : `${candidate.sheetId}:${kind === "single" && evidence.detectionMethod !== "vector_legend_match" ? `class:${proposed}` : `single:${candidate.candidateId}`}`;
    return { candidate, kind, groupId, proposed };
  });
  // Para fontes sem trilha vetorial, reunir pela classe proposta.
  const ranked = [...provisional].sort((a, b) => priority(b.kind) - priority(a.kind));
  const assignedGroupByCandidate = new Map<string, string>();
  const duplicates: ReviewGroupDuplicate[] = [];
  for (const entry of ranked) {
    const higherPriorityGroup = ranked.find((higher) => assignedGroupByCandidate.has(higher.candidate.candidateId)
      && higher.candidate.sheetId === entry.candidate.sheetId && higher.groupId !== entry.groupId
      && (priority(higher.kind) > priority(entry.kind)
        || (priority(higher.kind) === priority(entry.kind) && ranked.indexOf(higher) < ranked.indexOf(entry)))
      && overlapRatio(higher.candidate.bbox, entry.candidate.bbox) >= 0.5);
    if (higherPriorityGroup) {
      duplicates.push({
        candidateId: entry.candidate.candidateId,
        mergedIntoCandidateId: higherPriorityGroup.candidate.candidateId,
        groupId: assignedGroupByCandidate.get(higherPriorityGroup.candidate.candidateId)!,
        sheetId: entry.candidate.sheetId
      });
    } else assignedGroupByCandidate.set(entry.candidate.candidateId, entry.groupId);
  }
  const assigned = provisional.filter((entry) => assignedGroupByCandidate.has(entry.candidate.candidateId))
    .map((entry) => ({ ...entry, groupId: assignedGroupByCandidate.get(entry.candidate.candidateId)! }));
  for (const entry of assigned) if (entry.candidate.status === "classified" && entry.candidate.selectedItemId) classifiedGroupKeys.set(entry.groupId, entry.candidate.selectedItemId);

  const pages = sheets.map((sheet) => {
    const entries = assigned.filter((entry) => entry.candidate.sheetId === sheet.id)
      .sort((a, b) => priority(b.kind) - priority(a.kind));
    const grouped = new Map<string, typeof entries>();
    for (const entry of entries) grouped.set(entry.groupId, [...(grouped.get(entry.groupId) || []), entry]);
    const groups: ReviewGroup[] = [...grouped].map(([groupId, members]) => {
      const first = members[0];
      let suggestionIds = [...new Set(members.flatMap(({ candidate }) => [candidate.selectedItemId, ...candidate.alternatives.map((a) => a.itemId)].filter((id): id is string => Boolean(id))))].slice(0, 3);
      const resolvedItemId = classifiedGroupKeys.get(groupId) || members.find(({ candidate }) => findingByCandidate.has(candidate.candidateId))?.candidate.selectedItemId;
      const sharedCode = first.kind === "code" ? first.candidate.evidence.legendId?.replace(/^code:/, "")
        : first.kind === "single" ? first.candidate.evidence.anchorText : undefined;
      const exactCodeItem = sharedCode && members.every(({ candidate }) => {
        const memberCode = first.kind === "code" ? candidate.evidence.legendId?.replace(/^code:/, "") : candidate.evidence.anchorText;
        return normalizeCode(memberCode || "") === normalizeCode(sharedCode);
      }) ? exactCatalogCode(sharedCode, catalog) : undefined;
      if (exactCodeItem) suggestionIds = [exactCodeItem, ...suggestionIds.filter((id) => id !== exactCodeItem)].slice(0, 3);
      const kind: ReviewGroup["kind"] = first.kind === "single" && members.length > 1
        ? exactCodeItem ? "code" : "cluster" : first.kind;
      const isHigh = first.kind === "legend"
        ? members.some(({ candidate }) => candidate.evidence.jevAttempts?.some((attempt) => attempt.autoAccepted))
        : first.kind === "code" ? Boolean(exactCodeItem)
          : Boolean(exactCodeItem);
      const pending = members.some(({ candidate }) => ["ambiguous", "unclassified"].includes(candidate.status));
      const duplicatesResolved = candidates.filter((candidate) => candidate.sheetId === sheet.id && candidate.status === "rejected"
        && candidate.discardReasonCode === "duplicate"
        && members.some(({ candidate: member }) => candidate.discardReasonNote === `duplicata de ${member.candidateId}`)).length;
      const title = first.candidate.evidence.legendText || first.candidate.evidence.anchorText || (first.kind === "cluster" ? `Grupo ${first.candidate.evidence.clusterGroupId}` : first.kind === "code" ? first.candidate.evidence.legendId!.slice(5) : first.kind === "legend" ? `Legenda ${first.candidate.evidence.legendId}` : itemById.get(first.proposed)?.name || "Símbolo sem classificação");
      return {
        groupId, kind, title, confidence: isHigh ? "alta" : "baixa",
        suggestions: suggestionIds.map((itemId) => itemById.get(itemId)).filter((item): item is NonNullable<typeof item> => Boolean(item)).map((item) => ({ itemId: item.id, name: item.name, category: item.category })),
        members: members.map(({ candidate }) => ({ candidateId: candidate.candidateId, bbox: candidate.bbox, cropUrl: `/api/v1/analyses/${analysisId}/candidates/${encodeURIComponent(candidate.candidateId)}/crop`, status: candidate.status })),
        status: pending ? "pending" : "confirmed", ...(resolvedItemId ? { resolvedItemId } : {}),
        ...(duplicatesResolved ? { duplicatesResolved } : {})
      };
    });
    const cropUrl = (candidateId: string): string => `/api/v1/analyses/${analysisId}/candidates/${encodeURIComponent(candidateId)}/crop`;
    for (const candidate of separated.filter((item) => item.sheetId === sheet.id)) groups.push({
      groupId: `${sheet.id}:removed:${candidate.candidateId}`, kind: "removed", title: `Item separado ${candidate.candidateId}`,
      confidence: "baixa", suggestions: [...new Set([candidate.selectedItemId, ...candidate.alternatives.map((item) => item.itemId)].filter((id): id is string => Boolean(id)))]
        .slice(0, 3).map((itemId) => itemById.get(itemId)).filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({ itemId: item.id, name: item.name, category: item.category })),
      members: [{ candidateId: candidate.candidateId, bbox: candidate.bbox, cropUrl: cropUrl(candidate.candidateId), status: candidate.status }], status: "pending"
    });
    const removed = candidates.filter((candidate) => candidate.sheetId === sheet.id && candidate.status === "rejected"
      && candidate.discardReasonCode !== "duplicate");
    if (removed.length) groups.push({ groupId: `${sheet.id}:removed`, kind: "removed", title: "Itens descartados", confidence: "baixa", suggestions: [], members: removed.map((candidate) => ({ candidateId: candidate.candidateId, bbox: candidate.bbox, cropUrl: cropUrl(candidate.candidateId), status: candidate.status })), status: "not_item" });
    groups.sort((a, b) => Number(a.kind === "removed") - Number(b.kind === "removed") || Number(b.confidence === "alta") - Number(a.confidence === "alta") || b.members.length - a.members.length || priority(b.kind) - priority(a.kind));
    const questions = groups.filter((group) => group.status === "pending" || group.kind !== "removed");
    return { pageNumber: sheet.pageNumber, questionsTotal: questions.length, questionsOpen: groups.filter((group) => group.status === "pending").length, groups };
  });
  return { pages, duplicates };
}

export function buildReviewGroups(input: Parameters<typeof buildReviewGroupsDetailed>[0]): ReviewGroupsPage[] {
  return buildReviewGroupsDetailed(input).pages;
}
