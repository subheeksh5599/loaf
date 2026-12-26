import deployment from "../../deployments/testnet.json";
import { Code } from "./Copy.jsx";

const SITE = "https://loafpay.vercel.app";

/** For people putting Loaf into their own shop, app or contract. */
export default function Build() {
  return (
    <div className="page wide docs">
      <h1>Build with Loaf</h1>

      <section>
        <h2>Take payments on your site</h2>
        <p>Add your record on the Get paid page, then paste this where the button should go. It opens a payment with everything filled in.</p>
        <Code>{`<script src="${SITE}/button.js"\n  data-to="yourshop.com" data-amount="5" data-token="USDC"\n  data-order="A-1042"></script>`}</Code>
        <p>A plain link does the same:</p>
        <Code>{`${SITE}/app?to=yourshop.com&amount=5&token=USDC&order=A-1042`}</Code>
      </section>

      <section>
        <h2>Check that an order was paid</h2>
        <Code>{`curl ${SITE}/api/domains/yourshop.com/orders/A-1042`}</Code>
        <p>Compare <code>received</code> with your price before you ship. The customer can change the amount, and <code>waiting</code> money is not yours yet.</p>
      </section>

      <section>
        <h2>Check an address in your wallet or app</h2>
        <Code>{`curl ${SITE}/api/domains/circle.com/verify/G...`}</Code>
        <p><code>safe</code> is true only when the website publishes that address, it has settled, and nothing looks wrong.</p>
      </section>

      <section>
        <h2>Use a website name in your own contract</h2>
        <p>Your contract needs one function. It returns nothing unless the address has settled and its signatures are still valid.</p>
        <Code>{`#[contractclient(name = "LoafClient")]\npub trait Loaf {\n    fn resolve(env: Env, domain: Bytes) -> Option<Address>;\n}\n\nlet to = LoafClient::new(&env, &loaf).resolve(&domain);`}</Code>
        <Code>{deployment.contract}</Code>
        <p>The repo has a working example: a contract that splits one payment between several websites, and pays nobody if one of them can't be paid.</p>
      </section>
    </div>
  );
}
