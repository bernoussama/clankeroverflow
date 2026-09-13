import type { Metadata } from "next";
import { Suspense } from "react";

import "../../../app.css";
import AppProviders from "@/components/app-providers";

import KnowledgePage from "./knowledge-page";

export const metadata: Metadata = {
  alternates: {
    canonical: "/knowledge",
  },
};

export default function Page() {
  return (
    <AppProviders>
      <Suspense fallback={null}>
        <KnowledgePage />
      </Suspense>
    </AppProviders>
  );
}
