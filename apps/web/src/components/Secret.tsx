import { createContext, useContext, type ReactNode } from "react";
import { amountsHidden, hideAmounts } from "../lib/privacy";
import { Icon } from "./Icon";

// Only the seller and lender workspaces can hide amounts. Checkout, receipts
// and anything a person is about to approve always show them.
const Hideable = createContext(false);
export const HideableAmounts = ({ children }: { children: ReactNode }) => (
  <Hideable.Provider value>{children}</Hideable.Provider>
);

export function useHidden() {
  const hidden = amountsHidden.use();
  return useContext(Hideable) && hidden;
}

/** For amounts inside a sentence or a label. */
export function useMask() {
  const hidden = useHidden();
  return (amount: string) => (hidden ? "••••" : amount);
}

/** An amount the person can hide with the eye button. */
export function Secret({ children }: { children: ReactNode }) {
  return useHidden() ? (
    <span role="img" aria-label="Hidden amount">
      ••••
    </span>
  ) : (
    children
  );
}

/** Sits beside the amounts it hides. Pages that always show amounts leave it out. */
export function HideAmounts() {
  const hidden = amountsHidden.use();
  if (!useContext(Hideable)) return null;
  const label = hidden ? "Show amounts" : "Hide amounts";
  return (
    <button type="button" className="plain eye" aria-label={label} title={label} onClick={() => hideAmounts(!hidden)}>
      <Icon name={hidden ? "hidden" : "visible"} />
    </button>
  );
}
