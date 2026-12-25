import { useSyncExternalStore } from "react";

const MOVED = { "/get-paid": "/app/get-paid", "/fake": "/app/fake" };
const here = () => location.pathname.replace(/(.)\/+$/, "$1");
if (MOVED[here()]) history.replaceState(null, "", MOVED[here()] + location.search);

const subscribe = (f) => { addEventListener("popstate", f); return () => removeEventListener("popstate", f); };
export const usePath = () => useSyncExternalStore(subscribe, here);

export function go(to) {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

export function Link({ to, ...rest }) {
  return <a href={to} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(to); }} {...rest} />;
}
