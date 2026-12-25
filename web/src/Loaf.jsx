const SLICE = "M20 82C-12 40 20 2 95 2s107 38 75 80v103a15 15 0 0 1-15 15H35a15 15 0 0 1-15-15z";

/** The loaf and its bag clip. The clip is tagged with whoever is being paid. */
export function Loaf({ domain, tone, status, cut }) {
  return (
    <div className="bread">
      <svg className={cut ? "loaf cut" : "loaf"} viewBox="-70 -62 500 290" role="img" aria-label="A sliced loaf of bread">
        <ellipse cx="185" cy="203" rx="215" ry="13" fill="#e9b92f" />
        {[7, 6, 5, 4, 3, 2, 1].map((i) => (
          <g key={i} transform={`translate(${i * 29} ${-i * 6})`}>
            <path d={SLICE} fill={i % 2 ? "#b5561c" : "#c4662a"} stroke="#22170f" strokeWidth="4" />
          </g>
        ))}
        <g className="front">
          <path d={SLICE} fill="#b5561c" stroke="#22170f" strokeWidth="4" />
          <path d={SLICE} fill="#fff3d6" transform="translate(11 13) scale(.885)" />
          <g fill="#efd9a8">
            <ellipse cx="62" cy="58" rx="9" ry="6" /><ellipse cx="118" cy="44" rx="6" ry="4" /><ellipse cx="136" cy="88" rx="8" ry="6" />
            <ellipse cx="84" cy="104" rx="6" ry="5" /><ellipse cx="56" cy="142" rx="7" ry="5" /><ellipse cx="116" cy="150" rx="10" ry="6" /><ellipse cx="94" cy="76" rx="4" ry="3" />
          </g>
        </g>
      </svg>
      <div className={`clip ${tone}`} aria-live="polite">
        <strong>{domain || "yourshop.com"}</strong>
        <span>{status}</span>
      </div>
    </div>
  );
}
