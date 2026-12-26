import { describe, expect, it } from "vitest";
import { assessResearchQuality } from "../src/intelligence/research-quality.js";
import type { ResearchFinding, ResearchSource } from "../src/intelligence/research-specialist.js";

const now = new Date("2026-12-26T12:00:00.000Z");
const sources: ResearchSource[] = [
  { id: "a", title: "A", url: "https://alpha.example/a", domain: "alpha.example", publishedAt: "2026-10-01T00:00:00.000Z", retrievedAt: "2026-12-26T11:00:00.000Z", excerpt: "Excerpt A" },
  { id: "b", title: "B", url: "https://beta.example/b", domain: "beta.example", publishedAt: "2026-11-01T00:00:00.000Z", retrievedAt: "2026-12-26T11:00:00.000Z", excerpt: "Excerpt B" },
  { id: "c", title: "C", url: "https://alpha.example/c", domain: "alpha.example", retrievedAt: "2026-12-26T11:00:00.000Z", excerpt: "Excerpt C" },
  { id: "d", title: "D", url: "https://old.example/d", domain: "old.example", publishedAt: "2023-01-01T00:00:00.000Z", retrievedAt: "2026-12-26T11:00:00.000Z", excerpt: "Excerpt D" },
];
const findings: ResearchFinding[] = [
  { question: "Question one", claim: "Claim one", supportingSourceIds: ["a", "b"] },
  { question: "Question two", claim: "Claim two", supportingSourceIds: ["c"] },
];

describe("Research quality assessment", () => {
  it("distinguishes cross-domain support from same-domain repetition", () => {
    const result = assessResearchQuality(findings, sources, [], { now });
    expect(result.findingAssessments[0]).toMatchObject({ corroboration: "cross_domain", distinctDomainCount: 2 });
    expect(result.findingAssessments[1]).toMatchObject({ corroboration: "single_domain", distinctDomainCount: 1 });
    expect(result.distinctDomainCount).toBe(3);
  });

  it("reports broad coverage only when cross-domain support is common and all questions are answered", () => {
    expect(assessResearchQuality(findings, sources, [], { now }).evidenceCoverage).toBe("partial");
    expect(assessResearchQuality([findings[0]!], sources, [], { now }).evidenceCoverage).toBe("broad");
    expect(assessResearchQuality([findings[0]!], sources, ["Question two"], { now }).evidenceCoverage).toBe("partial");
  });

  it("does not inflate coverage with retrieved sources that no finding cites", () => {
    const result = assessResearchQuality(
      [{ question: "Question one", claim: "Claim one", supportingSourceIds: ["a"] }],
      sources,
      [],
      { now },
    );

    expect(result.sourceCount).toBe(4);
    expect(result.findingAssessments[0]).toMatchObject({
      supportingSourceCount: 1,
      distinctDomainCount: 1,
      corroboration: "single_domain",
    });
    expect(result.evidenceCoverage).toBe("thin");
  });

  it("marks undated and stale sources without pretending to assess truth", () => {
    const result = assessResearchQuality(
      [{ question: "Question three", claim: "Claim three", supportingSourceIds: ["c", "d"] }],
      sources,
      [],
      { now, freshnessWindowDays: 365 },
    );
    expect(result.findingAssessments[0]?.freshness).toBe("dated");
    expect(result.undatedSourceCount).toBe(1);
    expect(result.staleSourceCount).toBe(1);
    expect(result.interpretation).toContain("not the truth or confidence");
    expect(result.caveats.join(" ")).toContain("do not verify source credibility");
  });

  it("uses mixed freshness when cited sources include recent and stale dates", () => {
    const result = assessResearchQuality(
      [{ question: "Question four", claim: "Claim four", supportingSourceIds: ["a", "d"] }],
      sources,
      [],
      { now },
    );
    expect(result.findingAssessments[0]?.freshness).toBe("mixed");
  });

  it("fails closed on unknown source references and invalid assessment options", () => {
    expect(() => assessResearchQuality(
      [{ question: "Question", claim: "Claim", supportingSourceIds: ["missing"] }],
      sources,
      [],
      { now },
    )).toThrow("unknown source reference");
    expect(() => assessResearchQuality(findings, sources, [], { now, freshnessWindowDays: 0 })).toThrow("freshnessWindowDays");
    expect(() => assessResearchQuality(findings, sources, [], { now: new Date("invalid") })).toThrow("valid Date");
  });

  it("handles an empty report as thin evidence coverage", () => {
    const result = assessResearchQuality([], [], ["Question one"], { now });
    expect(result.evidenceCoverage).toBe("thin");
    expect(result.caveats).toContain("No research questions have source-linked findings.");
  });
});
