import { useCallback, useEffect, useRef, useState } from "react";
import { cleanDomain } from "../../lib/dns.mjs";
import { api } from "./api.js";

/** Looks a typed name up as the person types. `info` always belongs to the text on screen. */
export function useDomain(text) {
  const [result, setResult] = useState({ for: null });
  const [round, setRound] = useState(0);
  const latest = useRef(0);
  let name = null;
  try { name = cleanDomain(text); } catch { /* still typing */ }

  useEffect(() => {
    if (!name) return;
    const id = ++latest.current;
    const t = setTimeout(async () => {
      const next = await api(`/domains/${name}`).then((info) => ({ info }), (error) => ({ error }));
      if (id === latest.current) setResult({ for: name, ...next });
    }, round ? 0 : 450);
    return () => clearTimeout(t);
  }, [name, round]);

  const fresh = result.for === name && name;
  return { name, info: fresh ? result.info : null, error: fresh ? result.error : null, loading: !!name && !fresh, again: useCallback(() => setRound((n) => n + 1), []) };
}
