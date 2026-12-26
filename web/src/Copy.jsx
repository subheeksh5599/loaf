import { useEffect, useState } from "react";

function useCopy(value) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [value]);
  return [copied ? "Copied" : "Copy", () => navigator.clipboard.writeText(value).then(() => setCopied(true))];
}

export function Copy({ label, value }) {
  const [text, copy] = useCopy(value);
  return <div className="copy"><span>{label}</span><code>{value}</code><button type="button" className="second" onClick={copy}>{text}</button></div>;
}

export function Code({ children }) {
  const [text, copy] = useCopy(children);
  return <div className="code"><pre tabIndex="0"><code>{children}</code></pre><button type="button" className="second" onClick={copy}>{text}</button></div>;
}
