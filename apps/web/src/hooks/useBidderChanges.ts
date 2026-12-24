// Copyright (c) 2026 Sub Rosa contributors
import { useEffect, useRef, useState } from "react";

import {
  diffBidderParticipation,
  type BidderParticipationChanges,
} from "../dashboard/bidder-changes";
import type { DashboardData } from "../dashboard/types";

/**
 * Track bidder milestone changes between consecutive dashboard snapshots.
 *
 * The previous snapshot is replaced after every refresh. A change of round
 * identity (network, contract or round id) makes the diff return `null`, which
 * clears the comparison instead of comparing across rounds.
 */
export function useBidderChanges(
  data: DashboardData | null,
): BidderParticipationChanges | null {
  const previous = useRef<DashboardData | null>(null);
  const [changes, setChanges] = useState<BidderParticipationChanges | null>(null);

  useEffect(() => {
    setChanges(diffBidderParticipation(previous.current, data));
    previous.current = data;
  }, [data]);

  return changes;
}
