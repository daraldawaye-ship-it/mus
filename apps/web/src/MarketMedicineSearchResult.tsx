import type { MarketCard } from "../../../packages/contracts/src/medicine-market";
import { MarketCardIcon } from "./MarketCardIcon";

/** Shared row content for prescription search and linking a pharmacy item. */
export function MarketMedicineSearchResult({ card, showAgent = false }: { card: MarketCard; showAgent?: boolean }) {
  const english = typeof card.data.englishName === "string" ? card.data.englishName.trim() : "";
  const distinctEnglish = !!english && english.toLowerCase() !== card.name.trim().toLowerCase();
  const composition = card.medicineListFacts?.composition?.trim();
  const agent = showAgent ? card.medicineListFacts?.agent?.trim() : undefined;
  return <>
    <MarketCardIcon card={card} />
    <span className="medicine-market-lookup-result-names">
      <strong dir="auto">{card.name}</strong>
      {distinctEnglish && <strong lang="en" dir="ltr">{english}</strong>}
      {(composition || agent) &&
        <small className={`medicine-market-lookup-prescription-meta${composition && agent ? " has-both" : ""}`}>
          {composition && <bdi dir="auto" title={composition}>{composition}</bdi>}
          {agent && <bdi dir="auto" title={agent}>{agent}</bdi>}
        </small>}
    </span>
  </>;
}
