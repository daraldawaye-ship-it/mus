import { createContext, useContext, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";

export function marketAgentSearchPhrase(manufacturer?: string | null) {
  const name = manufacturer?.trim();
  return name ? `وكيل ${name} في اليمن` : "";
}
export const marketMedicineAdminPath = "/medicine-market/admin/items";
export type MarketDockItem = { id: number; name: string; englishName: string | null; archived: boolean; manufacturer: string | null };
export type MarketDockAction = "edit" | "search" | "search-all" | "search-agent";
type Selection = {
  item: MarketDockItem;
  edit: boolean;
  search: false | "images" | "all" | "agent";
  request: number;
  lastAction?: MarketDockAction;
};
type Dock = {
  selection?: Selection;
  select?: (item: MarketDockItem, action?: MarketDockAction) => void;
};
const context = createContext<Dock>({});
export const useMarketDockSelection = () => useContext(context);

export function MarketDockSelectionProvider({scopeKey,children}:{scopeKey:string;children:ReactNode}) {
  const {pathname} = useLocation();
  // Keep the surrounding workspace mounted on navigation. Only the route's
  // private selection state resets; company-item selections stay independent.
  return <RouteMarketDock scopeKey={scopeKey} active={pathname.replace(/\/$/, "") === marketMedicineAdminPath}>
    {children}
  </RouteMarketDock>;
}

function RouteMarketDock({active,scopeKey,children}:{active:boolean;scopeKey:string;children:ReactNode}) {
  const [state, setState] = useState<{key:string;selection?:Selection}>({key:scopeKey});
  const selection=active&&state.key===scopeKey ? state.selection : undefined;
  if (state.key!==scopeKey || (!active&&state.selection)) setState({key:scopeKey});
  const select: NonNullable<Dock["select"]> = (item, action) => {
    if (!active) return;
    setState(state => {
      const previous=state.key===scopeKey ? state.selection : undefined;
      const same = previous?.item.id === item.id;
      if (same && !action) return state;
      return {key:scopeKey,selection:{
        item, edit: action === "edit" || (same && previous.edit),
        search: action === "search" ? "images" : action === "search-all" ? "all" : action === "search-agent" ? "agent" : (same && previous.search),
        request: (previous?.request ?? 0) + (action ? 1 : 0),
        lastAction: action ?? (same ? previous?.lastAction : undefined),
      }};
    });
  };
  return <context.Provider value={active ? {selection, select} : {}}>{children}</context.Provider>;
}
