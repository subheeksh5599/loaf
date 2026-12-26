import { AccountChip } from "./Account.jsx";
import { Build, Fake, GetPaid, History, Pay, Steal } from "./pages.js";
import { Link, usePath } from "./router.jsx";

const ICON = {
  pay: "M3 10h11M10 5l5 5-5 5", list: "M4 5h12M4 10h12M4 15h7", get: "M10 3v10M5 9l5 5 5-5M4 17h12", fake: "M4 16l1-4 8-8 3 3-8 8zM11 6l3 3",
  steal: "M5 9V6a5 5 0 0 1 9.6-2M4 9h12v8H4z", build: "M7 5l-5 5 5 5M13 5l5 5-5 5",
};
export const PAGES = [
  ["/app", "Pay", Pay, ICON.pay],
  ["/app/payments", "Payments", History, ICON.list],
  ["/app/get-paid", "Get paid", GetPaid, ICON.get],
  ["/app/steal", "Steal a shop", Steal, ICON.steal],
  ["/app/fake", "Fake a record", Fake, ICON.fake],
  ["/app/build", "Build", Build, ICON.build],
];

/** The app: a sidebar, and one page per item. */
export default function Shell() {
  const path = usePath();
  const [current, , Page] = PAGES.find(([to]) => to === path) ?? PAGES[0];
  return (
    <div className="shell">
      <aside>
        <Link to="/" className="brand">Loaf</Link>
        <AccountChip />
        <nav aria-label="App">
          {PAGES.map(([to, label, , d]) => (
            <Link key={to} to={to} aria-current={to === current ? "page" : undefined}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d={d} /></svg>{label}
            </Link>
          ))}
        </nav>
        <p className="net">Stellar testnet. Test money only.</p>
      </aside>
      <main><Page key={current} /></main>
    </div>
  );
}
