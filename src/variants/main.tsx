import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Variants } from "./Variants.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Variants />
  </StrictMode>,
);
