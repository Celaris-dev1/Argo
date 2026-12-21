import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { peekPendingCheckout, returnToCheckout } from "../lib/pending-checkout";

/** Sends someone who signed in to pay back to their checkout before the app opens. */
export function CheckoutReturn({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
}) {
  const [checkout] = useState(peekPendingCheckout);
  useEffect(() => {
    if (checkout) returnToCheckout(checkout);
  }, [checkout]);
  return checkout ? fallback : children;
}
