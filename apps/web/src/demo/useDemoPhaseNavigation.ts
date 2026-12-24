// Copyright (c) 2026 Sub Rosa contributors
import { useCallback, useEffect, useState } from "react";
import {
  defaultLifecyclePhase,
  resolveLifecyclePhase,
  type LifecyclePhase,
} from "./trace";

interface DemoPhaseNavigation {
  phase: LifecyclePhase | null;
  fromUrl: boolean;
  selectPhase: (phase: LifecyclePhase) => void;
}

function currentPhaseState(
  trace: unknown,
  enabled: boolean,
  sanitizeUrl = false,
): Pick<DemoPhaseNavigation, "phase" | "fromUrl"> {
  if (typeof window === "undefined") {
    return {
      phase: enabled ? defaultLifecyclePhase(trace) : null,
      fromUrl: false,
    };
  }
  const search = new URLSearchParams(window.location.search);
  if (!enabled) {
    if (sanitizeUrl && search.has("phase")) {
      search.delete("phase");
      const url = `${window.location.pathname}${search.size ? `?${search}` : ""}${window.location.hash}`;
      window.history.replaceState(window.history.state, "", url);
    }
    return { phase: null, fromUrl: false };
  }
  const resolved = resolveLifecyclePhase(trace, search.get("phase"));
  if (resolved) return { phase: resolved, fromUrl: true };
  if (sanitizeUrl && search.has("phase")) {
    search.delete("phase");
    const url = `${window.location.pathname}${search.size ? `?${search}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", url);
  }
  return { phase: defaultLifecyclePhase(trace), fromUrl: false };
}

export function useDemoPhaseNavigation(
  trace: unknown,
  enabled: boolean,
): DemoPhaseNavigation {
  const [state, setState] = useState(() => currentPhaseState(trace, enabled));

  useEffect(() => {
    const syncFromLocation = () =>
      setState(currentPhaseState(trace, enabled, true));
    window.addEventListener("popstate", syncFromLocation);
    syncFromLocation();
    return () => window.removeEventListener("popstate", syncFromLocation);
  }, [trace, enabled]);

  const selectPhase = useCallback(
    (phase: LifecyclePhase) => {
      if (!enabled || resolveLifecyclePhase(trace, phase) === null) return;
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        url.searchParams.set("phase", phase);
        window.history.pushState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      }
      setState({ phase, fromUrl: true });
    },
    [trace, enabled],
  );

  return { ...state, selectPhase };
}
