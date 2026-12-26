import { lazy } from "react";

export { GetPaid } from "./GetPaid.jsx";
export { History } from "./History.jsx";
export { Pay } from "./Pay.jsx";
export const Build = lazy(() => import("./Build.jsx"));
export const Steal = lazy(() => import("./Steal.jsx"));
export const Fake = lazy(() => import("./Fake.jsx"));
