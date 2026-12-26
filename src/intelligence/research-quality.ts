import type { ResearchFinding, ResearchSource } from "./research-specialist.js";

/**
 * Deterministic evidence-structure diagnostics. These describe citation coverage,
 * hostname diversity, and publication-date coverage; they do not judge truth,
 * source ownership independence, or semantic agreement between claims.
 */
export type FindingCorroboration = "cross_domain" | "single_domain";
export type FindingFreshness = "recent" | "mixed" | "dated" | "undated";

export interface ResearchFindingQuality {
  question: string;
  supportingSourceCount: number;
  distinctDomainCount: number;
  corroboration: FindingCorroboration;
  freshness: FindingFreshness;
}

export interface ResearchQualityAssessment {
  schemaVersion: 1;
  evidenceCoverage: "broad" | "partial" | "thin";
  findingAssessments: ResearchFindingQuality[];
  sourceCount: number;
  distinctDomainCount: number;
  crossDomainFindingCount: number;
  singleDomainFindingCount: number;
  unansweredQuestionCount: number;
  undatedSourceCount: number;
  staleSourceCount: number;
  caveats: string[];
  interpretation: string;
}

export interface ResearchQualityOptions {
  /** Reference time for freshness diagnostics. Injectable for deterministic tests. */
  now?: Date;
  /** Publication dates within this many days are labelled recent. Defaults to 365. */
  freshnessWindowDays?: number;
}

function assertValidOptions(options: ResearchQualityOptions): { now: Date; freshnessWindowDays: number } {
  const now = options.now ?? new Date();
  const freshnessWindowDays = options.freshnessWindowDays ?? 365;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Research quality now must be a valid Date.");
  if (!Number.isSafeInteger(freshnessWindowDays) || freshnessWindowDays < 1 || freshnessWindowDays > 3650) {
    throw new Error("Research freshnessWindowDays must be an integer between 1 and 3650.");
  }
  return { now, freshnessWindowDays };
}

function freshnessFor(
  sources: ResearchSource[],
  nowMs: number,
  freshnessWindowDays: number,
): FindingFreshness {
  const dates = sources.map((source) => source.publishedAt).filter((date): date is string => date !== undefined);
  if (dates.length === 0) return "undated";
  const cutoff = nowMs - freshnessWindowDays * 24 * 60 * 60 * 1000;
  const recent = dates.filter((date) => {
    const timestamp = Date.parse(date);
    return Number.isFinite(timestamp) && timestamp <= nowMs && timestamp >= cutoff;
  }).length;
  if (recent === dates.length) return "recent";
  if (recent > 0) return "mixed";
  return "dated";
}

export function assessResearchQuality(
  findings: readonly ResearchFinding[],
  sources: readonly ResearchSource[],
  unansweredQuestions: readonly string[],
  options: ResearchQualityOptions = {},
): ResearchQualityAssessment {
  const { now, freshnessWindowDays } = assertValidOptions(options);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const allDomains = new Set(sources.map((source) => source.domain.toLowerCase()));
  let crossDomainFindingCount = 0;
  let singleDomainFindingCount = 0;

  const findingAssessments = findings.map((finding): ResearchFindingQuality => {
    const cited = finding.supportingSourceIds.map((id) => sourceById.get(id));
    if (cited.some((source) => source === undefined)) {
      throw new Error("Research quality assessment received a finding with an unknown source reference.");
    }
    const resolved = cited as ResearchSource[];
    const domains = new Set(resolved.map((source) => source.domain.toLowerCase()));
    const corroboration: FindingCorroboration = domains.size >= 2 ? "cross_domain" : "single_domain";
    if (corroboration === "cross_domain") crossDomainFindingCount++;
    else singleDomainFindingCount++;
    return {
      question: finding.question,
      supportingSourceCount: resolved.length,
      distinctDomainCount: domains.size,
      corroboration,
      freshness: freshnessFor(resolved, now.getTime(), freshnessWindowDays),
    };
  });

  const totalFindings = findings.length;
  const citedSourceIds = new Set(findings.flatMap((finding) => finding.supportingSourceIds));
  const citedSourceCount = citedSourceIds.size;
  const crossDomainRatio = totalFindings === 0 ? 0 : crossDomainFindingCount / totalFindings;
  const evidenceCoverage: ResearchQualityAssessment["evidenceCoverage"] =
    totalFindings > 0 && crossDomainRatio >= 0.7 && unansweredQuestions.length === 0
      ? "broad"
      : totalFindings > 0 && (crossDomainRatio >= 0.3 || citedSourceCount >= 2)
        ? "partial"
        : "thin";

  const undatedSourceCount = sources.filter((source) => source.publishedAt === undefined).length;
  const staleSourceCount = sources.filter((source) => {
    if (!source.publishedAt) return false;
    const timestamp = Date.parse(source.publishedAt);
    return Number.isFinite(timestamp) && timestamp < now.getTime() - freshnessWindowDays * 24 * 60 * 60 * 1000;
  }).length;

  const caveats: string[] = [];
  if (findings.length === 0) caveats.push("No research questions have source-linked findings.");
  if (singleDomainFindingCount > 0) caveats.push("Some findings rely on sources from only one hostname; this is not cross-domain corroboration.");
  if (unansweredQuestions.length > 0) caveats.push(`${unansweredQuestions.length} requested research question(s) remain unanswered.`);
  if (undatedSourceCount > 0) caveats.push(`${undatedSourceCount} source(s) have no publication date, so freshness cannot be assessed.`);
  if (staleSourceCount > 0) caveats.push(`${staleSourceCount} source(s) are older than the configured freshness window.`);
  if (sources.length > 0 && allDomains.size === 1) caveats.push("All retrieved sources share one hostname; different URLs do not establish independent ownership.");
  caveats.push("Hostname diversity and publication dates are structural signals only; they do not verify source credibility, ownership independence, or whether sources agree.");
  caveats.push("Search-result excerpts may omit context. Contradictions require a separate source-content review and are not inferred by this assessment.");

  return {
    schemaVersion: 1,
    evidenceCoverage,
    findingAssessments,
    sourceCount: sources.length,
    distinctDomainCount: allDomains.size,
    crossDomainFindingCount,
    singleDomainFindingCount,
    unansweredQuestionCount: unansweredQuestions.length,
    undatedSourceCount,
    staleSourceCount,
    caveats,
    interpretation: "This assessment describes evidence coverage and source metadata, not the truth or confidence of the findings.",
  };
}
