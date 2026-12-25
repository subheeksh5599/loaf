import { lazy } from "react";

export { GetPaid } from "./GetPaid.jsx";
export { History } from "./History.jsx";
export { Pay } from "./Pay.jsx";
export const Fake = lazy(() => import("./Fake.jsx"));
