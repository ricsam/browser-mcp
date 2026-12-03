import { useCallback, useEffect, useState } from "react";
import { api, messageOf } from "./api";

export function useResource<T>(path: string, pollMs = 0) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    path: string;
    revision: number;
    data: T | null;
    error: string;
  }>({ path, revision: -1, data: null, error: "" });
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void api<T>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted)
          setState({ path, revision, data, error: "" });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setState((previous) => ({
            path,
            revision,
            data: previous.path === path ? previous.data : null,
            error: messageOf(error),
          }));
      });
    return () => controller.abort();
  }, [path, revision]);
  useEffect(() => {
    if (!pollMs) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [pollMs, reload]);
  return {
    data: state.path === path ? state.data : null,
    loading: state.path !== path || state.revision !== revision,
    error: state.path === path ? state.error : "",
    reload,
  };
}
